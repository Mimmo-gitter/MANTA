"""TASK-424-2: Discord Ed25519 HTTP Interactions verification & discord_processor tests.

Covers:
1. `verify_discord_ed25519_signature` using `cryptography` `Ed25519PublicKey`:
   - Authentic signature + fresh timestamp passes.
   - Tampered body, forged signature, wrong public key, missing headers, missing public key -> 401.
   - 5-minute replay window boundaries (`±300s` passes, `±301s` rejected with HTTP 401).
2. Discord Interactions HTTP response contract on `POST /api/v1/webhooks/integrations/{id}`:
   - Missing `webhook_secret_hash` (Ed25519 public key) fails closed with HTTP 401 (never fail-open).
   - Valid `type=1` (`PING`) -> HTTP 200 `{"type": 1}` (not 202), zero DB staging.
   - Valid `type=2` (`APPLICATION_COMMAND` `/blocker`) -> durably stages into `webhook_events` +
     enqueues and returns HTTP 200 `{"type": 4, "data": {"content": "Blocker recorded in M.A.N.T.A.", "flags": 64}}`.
   - DB outage during `type=2` staging -> HTTP 503 with `Retry-After: 30` (never 200).
   - Prometheus `webhook_ack_latency_seconds` records `provider="discord"` (not `"unknown"`).
3. Delivery ID (`delivery.py`), Snowflake monotonic versioning (`versioning.py`),
   `discord_processor.py`, and `processor.py` dispatch (`provider == "discord"`):
   - Out-of-order lower Discord Snowflake IDs update 0 rows, complete cleanly without DLQ,
     and increment `dropped_stale_event_total{provider="discord"}` by exact `+1`.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
import time
from typing import Any, AsyncIterator
from unittest.mock import patch
import uuid

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from fastapi import HTTPException
from httpx import ASGITransport, AsyncClient
from prometheus_client import REGISTRY
import pytest

from app.db.models.models import WebhookEvent
from app.integrations.crypto import encryption_service
from app.main import app
from app.observability.metrics import normalize_webhook_provider
from app.webhooks import (
    discord_processor,
    processor as webhook_processor,
    router as webhooks_router,
)
from app.webhooks.delivery import extract_delivery_id
from app.webhooks.metrics import (
    SUPPORTED_STALE_EVENT_PROVIDERS,
    get_dropped_stale_event_count,
)
from app.webhooks.service import WebhookStagingResult
from app.webhooks.verification import (
    verify_discord_ed25519_signature,
    verify_signature_for_provider,
)
from app.webhooks.versioning import (
    DISCORD_EPOCH_MS,
    discord_snowflake_to_datetime,
    extract_entity_version,
)


def _generate_ed25519_pair() -> tuple[Ed25519PrivateKey, str]:
    priv = Ed25519PrivateKey.generate()
    pub_hex = (
        priv.public_key()
        .public_bytes(
            encoding=serialization.Encoding.Raw,
            format=serialization.PublicFormat.Raw,
        )
        .hex()
    )
    return priv, pub_hex


def _sign_discord_interaction(
    private_key: Ed25519PrivateKey,
    payload: dict[str, Any],
    *,
    timestamp: int | None = None,
) -> tuple[bytes, dict[str, str]]:
    raw_body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    ts = str(int(time.time()) if timestamp is None else timestamp)
    sig_hex = private_key.sign(ts.encode("utf-8") + raw_body).hex()
    headers = {
        "Content-Type": "application/json",
        "X-Signature-Ed25519": sig_hex,
        "X-Signature-Timestamp": ts,
    }
    return raw_body, headers


def _hist_count(provider: str, status: str) -> float:
    val = REGISTRY.get_sample_value(
        "webhook_ack_latency_seconds_count",
        {"provider": provider, "status": status},
    )
    return float(val) if val is not None else 0.0


def _stale_metric(provider: str) -> float:
    val = REGISTRY.get_sample_value("dropped_stale_event_total", {"provider": provider})
    assert val is not None
    return float(val)


# ---------------------------------------------------------------------------
# 1. Unit Tests: Ed25519 Verification & 5-Minute Replay Guard
# ---------------------------------------------------------------------------


def test_ed25519_signature_verification_valid_tampered_and_replay_window() -> None:
    priv, pub_hex = _generate_ed25519_pair()
    _, other_pub_hex = _generate_ed25519_pair()
    payload = {"id": "1320000000000000001", "type": 1}

    fixed_now = 1_760_000_000.0
    with patch("app.webhooks.verification.time.time", return_value=fixed_now):
        # 1. Valid signature within ±300s boundaries passes
        for valid_ts in (int(fixed_now - 300), int(fixed_now), int(fixed_now + 300)):
            raw_body, headers = _sign_discord_interaction(priv, payload, timestamp=valid_ts)
            verify_discord_ed25519_signature(pub_hex, raw_body, headers)
            verify_signature_for_provider("discord", pub_hex, raw_body, headers)

        # 2. Replay window violation (±301s) fails closed with 401
        for bad_ts in (int(fixed_now - 301), int(fixed_now + 301)):
            raw_body, headers = _sign_discord_interaction(priv, payload, timestamp=bad_ts)
            with pytest.raises(HTTPException) as exc_info:
                verify_discord_ed25519_signature(pub_hex, raw_body, headers)
            assert exc_info.value.status_code == 401
            assert "replay attack detected" in str(exc_info.value.detail)

        # 3. Tampered body -> 401
        raw_body, headers = _sign_discord_interaction(priv, payload, timestamp=int(fixed_now))
        with pytest.raises(HTTPException) as exc_tampered:
            verify_discord_ed25519_signature(pub_hex, raw_body + b" ", headers)
        assert exc_tampered.value.status_code == 401

        # 4. Wrong public key -> 401
        with pytest.raises(HTTPException) as exc_wrong_key:
            verify_discord_ed25519_signature(other_pub_hex, raw_body, headers)
        assert exc_wrong_key.value.status_code == 401

        # 5. Missing signature header -> 401
        with pytest.raises(HTTPException) as exc_missing_hdr:
            verify_discord_ed25519_signature(
                pub_hex, raw_body, {"X-Signature-Timestamp": headers["X-Signature-Timestamp"]}
            )
        assert exc_missing_hdr.value.status_code == 401

        # 6. Missing / empty public key -> 401 (never fail-open)
        with pytest.raises(HTTPException) as exc_missing_key:
            verify_discord_ed25519_signature("", raw_body, headers)
        assert exc_missing_key.value.status_code == 401


# ---------------------------------------------------------------------------
# 2. Discord Interactions HTTP Contract on /api/v1/webhooks/integrations/{id}
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_discord_interactions_http_200_contract_and_fail_closed_401(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    priv, pub_hex = _generate_ed25519_pair()
    tenant_id = uuid.uuid4()
    integ_valid = uuid.uuid4()
    integ_missing_key = uuid.uuid4()

    routes_map: dict[uuid.UUID, dict[str, Any]] = {
        integ_valid: {
            "id": integ_valid,
            "tenant_id": tenant_id,
            "provider": "discord",
            "webhook_secret_hash": encryption_service.encrypt(pub_hex),
            "is_active": True,
        },
        integ_missing_key: {
            "id": integ_missing_key,
            "tenant_id": tenant_id,
            "provider": "discord",
            "webhook_secret_hash": None,
            "is_active": True,
        },
    }

    staged_calls: list[dict[str, Any]] = []
    enqueued_calls: list[dict[str, Any]] = []

    class _FakeRouteResult:
        def __init__(self, row: dict[str, Any] | None) -> None:
            self._row = row

        def mappings(self) -> _FakeRouteResult:
            return self

        def first(self) -> dict[str, Any] | None:
            return self._row

    class _FakeLookupSession:
        @asynccontextmanager
        async def begin(self) -> AsyncIterator[None]:
            yield

        async def execute(
            self, _stmt: Any, params: dict[str, Any] | None = None
        ) -> _FakeRouteResult:
            if params and "id" in params:
                return _FakeRouteResult(routes_map.get(params["id"]))
            return _FakeRouteResult(None)

        async def commit(self) -> None:
            return None

    @asynccontextmanager
    async def _fake_async_session_local() -> AsyncIterator[_FakeLookupSession]:
        yield _FakeLookupSession()

    @asynccontextmanager
    async def _fake_tenant_ctx(_tid: uuid.UUID) -> AsyncIterator[object]:
        yield object()

    async def _fake_stage(**kwargs: Any) -> WebhookStagingResult:
        staged_calls.append(kwargs)
        return WebhookStagingResult(
            event_id=uuid.uuid4(),
            is_duplicate=False,
            provider=kwargs["provider"],
            delivery_id=kwargs["provider_delivery_id"],
        )

    async def _fake_enqueue(**kwargs: Any) -> bool:
        enqueued_calls.append(kwargs)
        return True

    monkeypatch.setattr(webhooks_router, "AsyncSessionLocal", _fake_async_session_local)
    monkeypatch.setattr(webhooks_router, "get_tenant_db_context", _fake_tenant_ctx)
    monkeypatch.setattr(webhooks_router, "stage_webhook_event_idempotent", _fake_stage)
    monkeypatch.setattr(webhooks_router, "enqueue_staged_event_best_effort", _fake_enqueue)

    before_200 = _hist_count("discord", "200")
    before_401 = _hist_count("discord", "401")
    before_503 = _hist_count("discord", "503")

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # 1. Missing Ed25519 public_key on integration -> strict fail-closed HTTP 401
        ping_body, ping_headers = _sign_discord_interaction(
            priv, {"id": "1320000000000000001", "type": 1}
        )
        r_missing_key = await client.post(
            f"/api/v1/webhooks/integrations/{integ_missing_key}",
            content=ping_body,
            headers=ping_headers,
        )
        assert r_missing_key.status_code == 401
        assert "Missing configured Discord Ed25519 public key" in r_missing_key.text

        # 2. Tampered signature -> HTTP 401 and zero staging
        r_bad_sig = await client.post(
            f"/api/v1/webhooks/integrations/{integ_valid}",
            content=ping_body,
            headers={**ping_headers, "X-Signature-Ed25519": "0" * 128},
        )
        assert r_bad_sig.status_code == 401
        assert staged_calls == []

        # 3. Valid type=1 PING -> HTTP 200 {"type": 1} without staging
        r_ping = await client.post(
            f"/api/v1/webhooks/integrations/{integ_valid}",
            content=ping_body,
            headers=ping_headers,
        )
        assert r_ping.status_code == 200, r_ping.text
        assert r_ping.json() == {"type": 1}
        assert staged_calls == []

        # 4. Valid type=2 APPLICATION_COMMAND /blocker -> durable staging + HTTP 200 {"type": 4, ...}
        cmd_payload = {
            "id": "1320000000000000099",
            "type": 2,
            "channel_id": "100000000000000003",
            "guild_id": "123456789012345678",
            "data": {
                "name": "blocker",
                "options": [{"name": "summary", "type": 3, "value": "Waiting on DBA review"}],
            },
        }
        cmd_body, cmd_headers = _sign_discord_interaction(priv, cmd_payload)
        r_cmd = await client.post(
            f"/api/v1/webhooks/integrations/{integ_valid}",
            content=cmd_body,
            headers=cmd_headers,
        )
        assert r_cmd.status_code == 200, r_cmd.text
        assert r_cmd.json() == {
            "type": 4,
            "data": {
                "content": "Blocker recorded in M.A.N.T.A.",
                "flags": 64,
            },
        }
        assert len(staged_calls) == 1
        assert staged_calls[0]["provider"] == "discord"
        assert staged_calls[0]["provider_delivery_id"] == "1320000000000000099"
        assert staged_calls[0]["event_type"] == "discord:command:blocker"
        assert len(enqueued_calls) == 1

        # 5. DB outage during type=2 staging -> HTTP 503 with Retry-After: 30 (never 200)
        async def _failing_stage(**_kwargs: Any) -> WebhookStagingResult:
            raise ConnectionError("postgres down")

        monkeypatch.setattr(webhooks_router, "stage_webhook_event_idempotent", _failing_stage)
        r_outage = await client.post(
            f"/api/v1/webhooks/integrations/{integ_valid}",
            content=cmd_body,
            headers=cmd_headers,
        )
        assert r_outage.status_code == 503
        assert r_outage.headers.get("Retry-After") == "30"

        # 6. Verify Prometheus exposition labels provider="discord"
        metrics_resp = await client.get("/metrics")
        assert metrics_resp.status_code == 200
        assert 'webhook_ack_latency_seconds_count{provider="discord",status="200"}' in (
            metrics_resp.text
        )
        assert 'dropped_stale_event_total{provider="discord"}' in metrics_resp.text

    assert normalize_webhook_provider("discord") == "discord"
    assert _hist_count("discord", "200") == before_200 + 2.0
    assert _hist_count("discord", "401") == before_401 + 2.0
    assert _hist_count("discord", "503") == before_503 + 1.0


# ---------------------------------------------------------------------------
# 3. Delivery ID, Snowflake Versioning & Stale Event Processor Dispatch
# ---------------------------------------------------------------------------


def test_discord_delivery_id_and_snowflake_version_extraction() -> None:
    sf_older = 1320000000000000100
    sf_newer = 1320000000000000200

    assert extract_delivery_id("discord", {}, {"id": str(sf_older), "type": 2}) == str(sf_older)
    assert extract_entity_version("discord", {"id": str(sf_older)}) == sf_older
    assert extract_entity_version("discord", {"id": sf_newer}) == sf_newer
    assert sf_newer > sf_older

    # Fallback order: id -> message.id -> data.id -> entity_version
    assert extract_entity_version("discord", {"message": {"id": str(sf_older)}}) == sf_older
    assert extract_entity_version("discord", {"data": {"id": str(sf_newer)}}) == sf_newer
    assert extract_entity_version("discord", {"entity_version": 42}) == 42

    # Invalid / non-positive / boolean inputs return None safely
    assert extract_entity_version("discord", {"id": "not-a-snowflake"}) is None
    assert extract_entity_version("discord", {"id": True}) is None
    assert extract_entity_version("discord", {"id": "0"}) is None

    # Exact Discord epoch decoding (Snowflakes must be positive integers; 0 -> None)
    assert discord_snowflake_to_datetime(0) is None
    epoch_plus_1ms = discord_snowflake_to_datetime(1 << 22)
    assert epoch_plus_1ms == datetime.fromtimestamp(
        (DISCORD_EPOCH_MS + 1) / 1000.0, tz=timezone.utc
    )
    decoded = discord_snowflake_to_datetime(sf_older)
    assert decoded is not None and decoded.year >= 2024
    assert "discord" in SUPPORTED_STALE_EVENT_PROVIDERS


@pytest.mark.asyncio
async def test_discord_processor_ingests_and_rejects_stale_snowflake_via_processor_dispatch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify processor.py routes provider='discord' to discord_processor, applies higher
    Snowflakes, rejects out-of-order lower Snowflakes with +1 dropped_stale_event_total{provider='discord'},
    and marks staged WebhookEvents completed without DLQ.
    """
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    comm_id = uuid.uuid4()
    completed_events: list[uuid.UUID] = []

    class _MockResult:
        def __init__(self, value: Any) -> None:
            self._value = value

        def scalar_one_or_none(self) -> Any:
            return self._value

        def fetchone(self) -> tuple[Any] | None:
            return (self._value,) if self._value is not None else None

    class _MockDiscordSession:
        def __init__(self) -> None:
            self.stored_version = 0
            self.events: dict[uuid.UUID, WebhookEvent] = {}

        async def execute(self, stmt: Any, params: Any = None) -> _MockResult:
            sql = str(stmt.compile()) if hasattr(stmt, "compile") else str(stmt)
            if "UPDATE webhook_events" in sql:
                # CAS transition to 'processing' returns claimed event_id
                eid = params.get("event_id") if isinstance(params, dict) else None
                return _MockResult(eid)
            if "FROM webhook_events" in sql:
                cparams = stmt.compile().params
                for v in cparams.values():
                    if isinstance(v, uuid.UUID) and v in self.events:
                        return _MockResult(self.events[v])
                return _MockResult(None)
            if "FROM projects" in sql:
                return _MockResult(project_id)
            if "INSERT INTO communication_events" in sql:
                incoming = stmt.compile().params["entity_version"]
                if self.stored_version == 0 or self.stored_version < incoming:
                    self.stored_version = incoming
                    return _MockResult(comm_id)
                return _MockResult(None)
            return _MockResult(None)

    async def _fake_complete_webhook_event(_db: Any, event_id: uuid.UUID, **_kwargs: Any) -> bool:
        completed_events.append(event_id)
        return True

    monkeypatch.setattr(discord_processor, "complete_webhook_event", _fake_complete_webhook_event)
    monkeypatch.setattr(webhook_processor, "complete_webhook_event", _fake_complete_webhook_event)

    db = _MockDiscordSession()
    sf_high = 1320000000000005000
    sf_stale = 1320000000000001000
    shared_thread = "1320000000000000500"

    ev_high_id = uuid.uuid4()
    ev_high = WebhookEvent(
        id=ev_high_id,
        tenant_id=tenant_id,
        provider="discord",
        provider_delivery_id=str(sf_high),
        event_type="application_command:blocker",
        received_at=datetime.now(timezone.utc),
        payload={
            "id": str(sf_high),
            "type": 2,
            "channel_id": "100000000000000003",
            "thread_id": shared_thread,
            "data": {"name": "blocker", "options": [{"name": "resolved", "value": True}]},
        },
        status="processing",
        attempts=1,
    )
    db.events[ev_high_id] = ev_high

    ev_stale_id = uuid.uuid4()
    ev_stale = WebhookEvent(
        id=ev_stale_id,
        tenant_id=tenant_id,
        provider="discord",
        provider_delivery_id=str(sf_stale),
        event_type="application_command:blocker",
        received_at=datetime.now(timezone.utc),
        payload={
            "id": str(sf_stale),
            "type": 2,
            "channel_id": "100000000000000003",
            "thread_id": shared_thread,
            "data": {"name": "blocker", "options": [{"name": "resolved", "value": False}]},
        },
        status="processing",
        attempts=1,
    )
    db.events[ev_stale_id] = ev_stale

    before_stale = _stale_metric("discord")
    assert get_dropped_stale_event_count("discord") == before_stale

    # 1. Newer Snowflake arrives first -> persisted cleanly, stale counter unchanged
    res_high = await webhook_processor.process_staged_deployment_event_in_session(
        db,  # type: ignore[arg-type]
        event_id=ev_high_id,
        tenant_id=tenant_id,
    )
    assert res_high == f"persisted_communication_event:{comm_id}"
    assert db.stored_version == sf_high
    assert _stale_metric("discord") == before_stale
    assert ev_high_id in completed_events

    # 2. Out-of-order lower Snowflake arrives later -> 0-row reject, +1 metric, completed (no DLQ)
    res_stale = await webhook_processor.process_staged_deployment_event_in_session(
        db,  # type: ignore[arg-type]
        event_id=ev_stale_id,
        tenant_id=tenant_id,
    )
    assert res_stale == f"noop:stale_discord_event:100000000000000003:{shared_thread}"
    assert db.stored_version == sf_high
    assert _stale_metric("discord") == before_stale + 1.0
    assert ev_stale_id in completed_events
