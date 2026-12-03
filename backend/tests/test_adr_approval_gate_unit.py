"""Unit/API tests for the ADR approval gate (TASK-318-3 / US-43 / SCRUM-578).

Verifies role gating (HTTP 403 for DEVELOPER), approval state transition +
vector embedding job trigger, rejection quarantine without vector embeddings,
and quarantined-ADR approval guards without requiring a live PostgreSQL server.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
import time
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest

from app.adr import service as adr_service
from app.auth.jwks import JWKSClient
from app.config import settings
from app.db.models.models import AnonymizedADR, AuditLog, Tenant
from app.main import app


class _MockJWKSServer:
    def __init__(self, jwk: dict[str, object]) -> None:
        self.jwk = jwk

    async def handle_request(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [self.jwk]}, request=request)


def _setup_mock_jwks() -> tuple[rsa.RSAPrivateKey, JWKSClient]:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "adr-gate-unit-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
    return (
        private_key,
        JWKSClient(
            jwks_url="http://mock-idp/certs",
            ttl_seconds=300.0,
            transport=httpx.MockTransport(_MockJWKSServer(jwk).handle_request),
        ),
    )


def _create_jwt(
    private_key: rsa.RSAPrivateKey,
    *,
    tenant_id: uuid.UUID,
    user_id: uuid.UUID,
    role: str,
) -> str:
    now = int(time.time())
    claims = {
        "sub": str(user_id),
        "tenant_id": str(tenant_id),
        "aud": settings.OIDC_AUDIENCE,
        "iss": f"{settings.KEYCLOAK_URL}/realms/{settings.KEYCLOAK_REALM}",
        "exp": now + 3600,
        "realm_access": {"roles": [role]},
    }
    return jwt.encode(
        claims,
        private_key,
        algorithm="RS256",
        headers={"kid": "adr-gate-unit-key", "alg": "RS256"},
    )


class _FakeSession:
    """Minimal async SQLAlchemy session stub for approve/reject service tests."""

    def __init__(self, scalar_results: list[object]) -> None:
        self._scalar_results = list(scalar_results)
        self.added: list[object] = []
        self.flushed = False

    async def scalar(self, _stmt) -> object:
        if not self._scalar_results:
            return None
        return self._scalar_results.pop(0)

    def add(self, obj: object) -> None:
        self.added.append(obj)

    async def flush(self) -> None:
        self.flushed = True


def _make_adr(
    *,
    adr_id: uuid.UUID,
    tenant_id: uuid.UUID,
    status: str = "pending_review",
    sanitization_verified: bool = False,
    embedding_1536: list[float] | None = None,
    embedding_384: list[float] | None = None,
) -> AnonymizedADR:
    now = datetime.now(timezone.utc)
    return AnonymizedADR(
        id=adr_id,
        tenant_id=tenant_id,
        project_id=uuid.uuid4(),
        title="Transactional Outbox Pattern",
        architecture_pattern="Event-Driven",
        decision_summary="Use transactional outbox for reliable event dispatch.",
        status=status,
        sanitization_verified=sanitization_verified,
        visibility="tenant_private",
        embedding_1536=embedding_1536,
        embedding_384=embedding_384,
        created_at=now,
        updated_at=now,
    )


@pytest.mark.asyncio
async def test_developer_receives_403_across_adr_governance_endpoints() -> None:
    tenant_id = uuid.uuid4()
    dev_id = uuid.uuid4()
    adr_id = uuid.uuid4()

    private_key, mock_jwks = _setup_mock_jwks()
    orig_jwks = app.state.jwks_client
    app.state.jwks_client = mock_jwks

    try:
        dev_token = _create_jwt(private_key, tenant_id=tenant_id, user_id=dev_id, role="DEVELOPER")
        scrum_token = _create_jwt(
            private_key, tenant_id=tenant_id, user_id=uuid.uuid4(), role="SCRUM_MASTER"
        )

        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            # Unauthenticated requests must be rejected with 401
            assert (await client.get("/api/v1/adrs")).status_code == 401
            assert (await client.post(f"/api/v1/adrs/{adr_id}/approve")).status_code == 401

            # DEVELOPER & SCRUM_MASTER must receive 403 Forbidden on every governance route
            for role_name, token in (("DEVELOPER", dev_token), ("SCRUM_MASTER", scrum_token)):
                for method, path, body in (
                    ("GET", "/api/v1/adrs", None),
                    ("GET", f"/api/v1/adrs/{adr_id}/diff", None),
                    (
                        "POST",
                        f"/api/v1/adrs/{adr_id}/approve",
                        {
                            "rationale": "Attempt unauthorized approval",
                            "sanitization_confirmed": True,
                        },
                    ),
                    (
                        "POST",
                        f"/api/v1/adrs/{adr_id}/reject",
                        {"rationale": "Attempt unauthorized rejection"},
                    ),
                ):
                    resp = await client.request(
                        method,
                        path,
                        headers={"Authorization": f"Bearer {token}"},
                        json=body,
                    )
                    assert resp.status_code == 403, (
                        f"Expected HTTP 403 for {role_name} on {method} {path}, got {resp.status_code}"
                    )
    finally:
        app.state.jwks_client = orig_jwks


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("ai_mode", "expected_dims"),
    [
        ("cloud_zdr", 1536),
        ("local_only", 384),
    ],
)
async def test_approve_adr_updates_state_writes_audit_and_triggers_embedding(
    monkeypatch: pytest.MonkeyPatch,
    ai_mode: str,
    expected_dims: int,
) -> None:
    tenant_id = uuid.uuid4()
    arch_id = uuid.uuid4()
    adr_id = uuid.uuid4()

    private_key, mock_jwks = _setup_mock_jwks()
    orig_jwks = app.state.jwks_client
    app.state.jwks_client = mock_jwks

    adr = _make_adr(adr_id=adr_id, tenant_id=tenant_id, status="pending_review")
    tenant = Tenant(id=tenant_id, name="Acme", slug="acme", ai_processing_mode=ai_mode)
    fake_db = _FakeSession([tenant, adr, arch_id])

    @asynccontextmanager
    async def _fake_tenant_ctx(_tid: uuid.UUID):
        yield fake_db

    enqueued_calls: list[dict[str, object]] = []

    async def _fake_enqueue(**kwargs) -> dict[str, object]:
        enqueued_calls.append(kwargs)
        return {
            "job_id": "job-embed-123",
            "target_dimensions": expected_dims,
        }

    monkeypatch.setattr(adr_service, "get_tenant_db_context", _fake_tenant_ctx)
    monkeypatch.setattr(adr_service, "enqueue_adr_embed_job", _fake_enqueue)

    try:
        arch_token = _create_jwt(
            private_key, tenant_id=tenant_id, user_id=arch_id, role="SOLUTION_ARCHITECT"
        )
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            resp = await client.post(
                f"/api/v1/adrs/{adr_id}/approve",
                headers={"Authorization": f"Bearer {arch_token}"},
                json={
                    "rationale": "Verified Presidio redacted all tenant secrets.",
                    "sanitization_confirmed": True,
                },
            )

        assert resp.status_code == 200, resp.text
        payload = resp.json()
        assert payload["status"] == "approved"
        assert payload["sanitization_verified"] is True
        assert payload["approved_by"] == str(arch_id)
        assert payload["embedding_queued"] is True
        assert payload["embedding_job_id"] == "job-embed-123"
        assert payload["target_embedding_dimensions"] == expected_dims

        assert adr.status == "approved"
        assert adr.sanitization_verified is True
        assert adr.approved_by == arch_id
        assert adr.approved_at is not None
        assert fake_db.flushed is True

        assert len(enqueued_calls) == 1
        assert enqueued_calls[0]["tenant_id"] == tenant_id
        assert enqueued_calls[0]["adr_id"] == adr_id
        assert enqueued_calls[0]["target_mode"] == ai_mode
        assert enqueued_calls[0]["priority"] == "high"

        audits = [obj for obj in fake_db.added if isinstance(obj, AuditLog)]
        assert len(audits) == 1
        assert audits[0].action == "adr.approved"
        assert audits[0].entity_id == str(adr_id)
        assert audits[0].payload_after["status"] == "approved"
        assert audits[0].payload_after["sanitization_verified"] is True
    finally:
        app.state.jwks_client = orig_jwks


@pytest.mark.asyncio
async def test_reject_adr_quarantines_without_vector_embedding(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_id = uuid.uuid4()
    arch_id = uuid.uuid4()
    adr_id = uuid.uuid4()

    private_key, mock_jwks = _setup_mock_jwks()
    orig_jwks = app.state.jwks_client
    app.state.jwks_client = mock_jwks

    # Pre-populate vectors to confirm rejection actively clears any embeddings.
    adr = _make_adr(
        adr_id=adr_id,
        tenant_id=tenant_id,
        status="pending_review",
        sanitization_verified=False,
        embedding_1536=[0.1] * 1536,
        embedding_384=[0.2] * 384,
    )
    fake_db = _FakeSession([adr, arch_id])

    @asynccontextmanager
    async def _fake_tenant_ctx(_tid: uuid.UUID):
        yield fake_db

    async def _fail_if_enqueued(**_kwargs):
        raise AssertionError("enqueue_adr_embed_job must NOT be called when rejecting an ADR")

    monkeypatch.setattr(adr_service, "get_tenant_db_context", _fake_tenant_ctx)
    monkeypatch.setattr(adr_service, "enqueue_adr_embed_job", _fail_if_enqueued)

    try:
        arch_token = _create_jwt(
            private_key, tenant_id=tenant_id, user_id=arch_id, role="SOLUTION_ARCHITECT"
        )
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            resp = await client.post(
                f"/api/v1/adrs/{adr_id}/reject",
                headers={"Authorization": f"Bearer {arch_token}"},
                json={"rationale": "Internal S3 bucket identifier remained unmasked."},
            )

        assert resp.status_code == 200, resp.text
        payload = resp.json()
        assert payload["status"] == "rejected"
        assert payload["sanitization_verified"] is False
        assert payload["embedding_queued"] is False
        assert payload["embedding_job_id"] is None

        assert adr.status == "rejected"
        assert adr.sanitization_verified is False
        assert adr.embedding_1536 is None
        assert adr.embedding_384 is None
        assert fake_db.flushed is True

        audits = [obj for obj in fake_db.added if isinstance(obj, AuditLog)]
        assert len(audits) == 1
        assert audits[0].action == "adr.rejected"
        assert audits[0].payload_after["status"] == "rejected"
        assert audits[0].payload_after["sanitization_verified"] is False
    finally:
        app.state.jwks_client = orig_jwks


@pytest.mark.asyncio
async def test_quarantined_adr_cannot_be_approved_and_blank_rationale_returns_422(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_id = uuid.uuid4()
    arch_id = uuid.uuid4()
    adr_id = uuid.uuid4()

    private_key, mock_jwks = _setup_mock_jwks()
    orig_jwks = app.state.jwks_client
    app.state.jwks_client = mock_jwks

    quarantined_adr = _make_adr(adr_id=adr_id, tenant_id=tenant_id, status="quarantined")
    tenant = Tenant(id=tenant_id, name="Acme", slug="acme", ai_processing_mode="cloud_zdr")
    fake_db = _FakeSession([tenant, quarantined_adr])

    @asynccontextmanager
    async def _fake_tenant_ctx(_tid: uuid.UUID):
        yield fake_db

    async def _fail_if_enqueued(**_kwargs):
        raise AssertionError("Quarantined ADR must never enqueue vector embedding")

    monkeypatch.setattr(adr_service, "get_tenant_db_context", _fake_tenant_ctx)
    monkeypatch.setattr(adr_service, "enqueue_adr_embed_job", _fail_if_enqueued)

    try:
        arch_token = _create_jwt(
            private_key, tenant_id=tenant_id, user_id=arch_id, role="SOLUTION_ARCHITECT"
        )
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            # Blank rationale -> 422 validation error
            r_blank = await client.post(
                f"/api/v1/adrs/{adr_id}/approve",
                headers={"Authorization": f"Bearer {arch_token}"},
                json={"rationale": "   "},
            )
            assert r_blank.status_code == 422

            # Approving a quarantined ADR -> 409 Conflict
            r_quar = await client.post(
                f"/api/v1/adrs/{adr_id}/approve",
                headers={"Authorization": f"Bearer {arch_token}"},
                json={"rationale": "Attempting to bypass quarantine"},
            )
            assert r_quar.status_code == 409
            assert quarantined_adr.status == "quarantined"
    finally:
        app.state.jwks_client = orig_jwks
