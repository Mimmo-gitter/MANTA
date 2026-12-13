"""
SCRUM-673 / TASK-422-1 (US-65): Unified 9-Row Failure-Injection Chaos Test Suite.

Executes all 9 rows of the MANTA resilience / failure-injection matrix in a single
runnable pytest chaos suite (`pytest backend/tests/chaos`):

  Row 1: PostgreSQL unavailable during webhook intake -> fail-closed HTTP 503 + Retry-After: 30,
         zero lost/silent 202s, clean 202 recovery when DB returns.
  Row 2: API/enqueue crash after staging -> `workers.recovery_sweeper.sweep_once` claims
         stranded `staged` events, enqueues FIFO, CAS prevents double execution.
  Row 3: Worker crash mid-job (`LMOVE` in-flight) -> `recover_in_flight_jobs` restores job to
         queue head for another worker with zero loss and preserved order.
  Row 4: Real Redis outage during Outbox Relay -> TCP outage proxy breaks live Redis;
         `outbox_events` accumulate with `published_at IS NULL` in Postgres; upon Redis
         recovery, `OutboxRelayWorker` replays all accumulated rows to the real Redis stream
         and `OutboxStreamConsumer` processes + deduplicates them idempotently.
  Row 5: Split-brain / duplicate worker execution -> monotonic Redis Lua + DB fencing tokens
         (`acquire_job_lease`, `renew_job_lease`, `execute_fenced_domain_update`) reject stale
         worker writes with `StaleFencingTokenError`.
  Row 6: Transient/poison worker failures -> exponential backoff `[2, 4, 8, 16, 32]` in
         `QUEUE_DELAYED`, due promotion via `promote_due_retries`, and `dead_letter_events`
         quarantine at max attempts.
  Row 7: Out-of-order webhooks & post-XADD relay crash -> SQL version/terminal/changelog guards
         drop stale PR/Jira events (`dropped_stale_event_total` incremented) and consumer Tier-2
         dedup guarantees exactly-once business execution on duplicate stream entries.
  Row 8: WebSocket replay/gap eviction (`REPLAY_GAP` after >5000 events) & Ephemeral Sandbox
         digest pinning + secret blocking + `SIGKILL` timeout termination (`SANDBOX_TIMEOUT`).
  Row 9: Upstream GitHub/Jira provider outage (503/429) -> bounded retry backoff raises
         `ProviderOutageError` without advancing cursors; upon recovery, US-50 reconciliation
         enqueues `reconciliation.backfill` jobs to live Redis and `dispatch_worker_job` repairs
         missed PRs and Jira issues idempotently with `RECONCILIATION_REPAIR` logs.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
import logging
import os
from types import SimpleNamespace
from typing import Any, Optional
from urllib.parse import urlparse
import uuid

from fastapi.testclient import TestClient
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
import pytest
import redis.asyncio as aioredis
from sqlalchemy import text

from app.auth import permissions as auth_permissions
from app.config import settings
from app.db.models.models import (
    Issue,
    OutboxEvent,
    PullRequest,
    Repository,
    WebhookEvent,
)
from app.db.session import AsyncSessionLocal, async_engine, get_tenant_db_context
from app.git.normalization import normalize_pull_request
from app.git.service import process_pull_request
from app.jira.normalization import normalize_jira_event
from app.jira.service import upsert_issue
from app.main import app
from app.outbox.consumer import OutboxStreamConsumer, build_dedup_key
from app.outbox.relay import OutboxRelayWorker, build_stream_key
from app.reconciliation.providers import ProviderOutageError, request_with_backoff
from app.reconciliation.service import reconcile_github_repository, reconcile_jira
from app.verification import (
    EphemeralSandboxRunner,
    ImagePullPolicy,
    SandboxDigestMismatchError,
    SandboxExecutionRequest,
    SandboxFailureCode,
    SandboxPolicyError,
    TestRunStatus as SandboxRunStatus,
)
from app.webhooks import router as webhooks_router
from app.webhooks.metrics import dropped_stale_event_total
from app.webhooks.sweeper import cas_transition_to_processing, complete_webhook_event
from tests.test_outbox_relay_and_dedup import (
    _create_outbox_event,
    _FakeRedisStreams,
    _InMemoryOutboxStore,
    _InMemoryRelayAndConsumerSession,
)
from tests.test_reliable_job_queue import InMemoryAsyncRedis
from tests.test_retry_backoff_and_quarantine import (
    FakeDB as _RetryFakeDB,
    FakeRedis as _RetryFakeRedis,
)
from tests.test_sandbox_runner_and_contract import PINNED_TEST_IMAGE, _DockerScriptController
from tests.test_split_brain_fencing import FencingInMemoryAsyncRedis
from tests.test_websocket_auth_and_fanout import InMemoryStreamsRedis
from workers import recovery_sweeper, retry as retry_mod
from workers.fencing import (
    StaleFencingTokenError,
    acquire_job_lease,
    execute_fenced_domain_update,
    release_job_lease,
    renew_job_lease,
)
from workers.retry import QUEUE_DELAYED, compute_backoff, handle_job_failure, promote_due_retries
from workers.worker import (
    QUEUE_DEFAULT,
    ack_job,
    dispatch_worker_job,
    enqueue_job,
    fetch_next_job,
    get_in_flight_key,
    recover_in_flight_jobs,
    serialize_job_payload,
)


def _make_outbox_event(
    tenant_id: uuid.UUID,
    event_type: str,
    payload: dict[str, Any],
) -> OutboxEvent:
    return _create_outbox_event(tenant_id, event_type=event_type, payload=payload)


# ==============================================================================
# Canonical 9-Row Failure Matrix Registry
# ==============================================================================


@dataclass(frozen=True)
class FailureMatrixRowSpec:
    row: int
    failure_mode: str
    test_name: str
    recovery_guarantee: str


FAILURE_MATRIX_ROWS: tuple[FailureMatrixRowSpec, ...] = (
    FailureMatrixRowSpec(
        row=1,
        failure_mode="PostgreSQL unavailable during webhook ingestion",
        test_name="test_row_01_postgres_unavailable_webhook_fails_closed",
        recovery_guarantee="HTTP 503 + Retry-After: 30, zero fake 202s, clean replay 202",
    ),
    FailureMatrixRowSpec(
        row=2,
        failure_mode="Enqueue crash after webhook staging (status='staged')",
        test_name="test_row_02_enqueue_crash_stranded_staged_sweeper_recovery",
        recovery_guarantee="recovery_sweeper + CAS prevents dropped or duplicated delivery",
    ),
    FailureMatrixRowSpec(
        row=3,
        failure_mode="Worker SIGKILL mid-job (in-flight LMOVE list)",
        test_name="test_row_03_worker_crash_in_flight_recovery",
        recovery_guarantee="recover_in_flight_jobs requeues to head in exact FIFO order",
    ),
    FailureMatrixRowSpec(
        row=4,
        failure_mode="Real Redis outage during Outbox Relay",
        test_name="test_row_04_live_redis_outage_outbox_accumulates_and_replays",
        recovery_guarantee="Outbox rows accumulate unpublished in Postgres and replay on recovery",
    ),
    FailureMatrixRowSpec(
        row=5,
        failure_mode="Split-brain duplicate worker execution beyond lease TTL",
        test_name="test_row_05_split_brain_duplicate_worker_fencing",
        recovery_guarantee="Monotonic fencing tokens reject stale writer with StaleFencingTokenError",
    ),
    FailureMatrixRowSpec(
        row=6,
        failure_mode="Transient & poison job failures exhausting retries",
        test_name="test_row_06_transient_failure_backoff_and_dlq_quarantine",
        recovery_guarantee="Exponential backoff [2..32] + promotion + dead_letter_events quarantine",
    ),
    FailureMatrixRowSpec(
        row=7,
        failure_mode="Out-of-order webhooks & post-XADD relay crash duplicate",
        test_name="test_row_07_out_of_order_webhooks_and_relay_crash_dedup",
        recovery_guarantee="SQL stale guards drop old events; Tier-2 dedup runs handler once",
    ),
    FailureMatrixRowSpec(
        row=8,
        failure_mode="WebSocket evicted cursor gap & verification sandbox timeout/policy breach",
        test_name="test_row_08_ws_replay_gap_and_sandbox_isolation_timeout",
        recovery_guarantee="REPLAY_GAP handshake + pinned digest + secret block + SIGKILL timeout",
    ),
    FailureMatrixRowSpec(
        row=9,
        failure_mode="Upstream GitHub/Jira outage (503/429) missed webhooks",
        test_name="test_row_09_provider_outage_backoff_and_us50_reconciliation_backfill",
        recovery_guarantee="Bounded retry backoff + US-50 backfill via live Redis & RECONCILIATION_REPAIR",
    ),
)


# ==============================================================================
# Live Environment & TCP Redis Outage Proxy Helpers
# ==============================================================================


async def _can_ping_redis(url: str) -> bool:
    client = aioredis.from_url(
        url,
        decode_responses=True,
        socket_connect_timeout=1.0,
        socket_timeout=1.0,
    )
    try:
        return bool(await client.ping())
    except Exception:
        return False
    finally:
        await client.aclose()


async def _resolve_live_redis_url() -> str:
    """Resolve a reachable live Redis URL for both CI (`localhost`/`valkey`) and local dev."""
    candidates: list[str] = []
    env_url = os.getenv("REDIS_URL")
    if env_url:
        candidates.append(env_url)
    if settings.REDIS_URL and settings.REDIS_URL not in candidates:
        candidates.append(settings.REDIS_URL)
    for local_url in ("redis://127.0.0.1:6379/0", "redis://localhost:6379/0"):
        if local_url not in candidates:
            candidates.append(local_url)

    for candidate in candidates:
        if await _can_ping_redis(candidate):
            return candidate
    pytest.fail(
        f"Live Redis instance is required for failure-matrix chaos suite; tried {candidates}"
    )


async def _supports_redis_streams(url: str) -> bool:
    """Return True if the target Redis/Valkey server supports Redis Streams (`XADD`)."""
    probe_key = f"chaos:streams_probe:{uuid.uuid4().hex}"
    client = aioredis.from_url(
        url,
        decode_responses=True,
        socket_connect_timeout=1.5,
        socket_timeout=1.5,
    )
    try:
        await client.xadd(probe_key, {"probe": "1"}, maxlen=1, approximate=False)
        await client.delete(probe_key)
        return True
    except Exception:
        return False
    finally:
        await client.aclose()


class _LocalRespStreamsServer:
    """
    Minimal real TCP RESP2 Streams server used ONLY on hosts whose native Redis binary is
    pre-5.0 (e.g. Windows Redis 3.0.504 without `XADD`), while CI runs Valkey 7 directly.
    Allows `redis.asyncio.Redis` + `_LiveRedisOutageProxy` to exercise real TCP sockets end-to-end.
    """

    def __init__(self) -> None:
        self._server: asyncio.AbstractServer | None = None
        self.port: int = 0
        self.streams: dict[str, list[tuple[str, list[str]]]] = {}
        self.groups: dict[tuple[str, str], dict[str, Any]] = {}
        self.kv: dict[str, str] = {}
        self._seq_ms = 1_700_000_000_000
        self._tasks: set[asyncio.Task[Any]] = set()

    @property
    def url(self) -> str:
        return f"redis://127.0.0.1:{self.port}/0"

    async def start(self) -> None:
        self._server = await asyncio.start_server(self._handle_client, host="127.0.0.1", port=0)
        assert self._server.sockets
        self.port = int(self._server.sockets[0].getsockname()[1])

    async def stop(self) -> None:
        for task in list(self._tasks):
            task.cancel()
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()
            self._server = None

    @staticmethod
    def _encode_bulk(val: str | None) -> bytes:
        if val is None:
            return b"$-1\r\n"
        raw = val.encode("utf-8")
        return f"${len(raw)}\r\n".encode("ascii") + raw + b"\r\n"

    @classmethod
    def _encode_entry(cls, sid: str, flat_fields: list[str]) -> bytes:
        arr = [cls._encode_bulk(f) for f in flat_fields]
        fields_blob = f"*{len(flat_fields)}\r\n".encode("ascii") + b"".join(arr)
        return b"*2\r\n" + cls._encode_bulk(sid) + fields_blob

    async def _read_command(self, reader: asyncio.StreamReader) -> list[str] | None:
        try:
            line = await reader.readline()
        except Exception:
            return None
        if not line:
            return None
        text_line = line.rstrip(b"\r\n").decode("utf-8", errors="replace")
        if text_line.startswith("*"):
            argc = int(text_line[1:])
            args: list[str] = []
            for _ in range(argc):
                hdr = await reader.readline()
                if not hdr or not hdr.startswith(b"$"):
                    return None
                nbytes = int(hdr.rstrip(b"\r\n")[1:])
                data = await reader.readexactly(nbytes)
                await reader.readexactly(2)  # trailing \r\n
                args.append(data.decode("utf-8"))
            return args
        return text_line.split()

    def _exec(self, args: list[str]) -> bytes:
        cmd = args[0].upper()
        if cmd == "PING":
            return self._encode_bulk(args[1]) if len(args) > 1 else b"+PONG\r\n"
        if cmd in {"CLIENT", "QUIT"}:
            return b"+OK\r\n"
        if cmd == "HELLO":
            return b"-ERR unknown command 'HELLO'\r\n"
        if cmd == "DEL":
            deleted = 0
            for key in args[1:]:
                if key in self.streams:
                    del self.streams[key]
                    deleted += 1
                if key in self.kv:
                    del self.kv[key]
                    deleted += 1
            return f":{deleted}\r\n".encode("ascii")
        if cmd == "EXISTS":
            count = sum(1 for k in args[1:] if k in self.streams or k in self.kv)
            return f":{count}\r\n".encode("ascii")
        if cmd == "GET":
            return self._encode_bulk(self.kv.get(args[1]))
        if cmd == "SET":
            key, val = args[1], args[2]
            upper_opts = [a.upper() for a in args[3:]]
            if "NX" in upper_opts and key in self.kv:
                return b"$-1\r\n"
            self.kv[key] = val
            return b"+OK\r\n"
        if cmd == "XADD":
            stream = args[1]
            idx = 2
            maxlen: int | None = None
            if idx < len(args) and args[idx].upper() == "MAXLEN":
                idx += 1
                if idx < len(args) and args[idx] in {"~", "="}:
                    idx += 1
                maxlen = int(args[idx])
                idx += 1
            entry_id = args[idx]
            idx += 1
            if entry_id == "*":
                self._seq_ms += 1
                entry_id = f"{self._seq_ms}-0"
            flat_fields = list(args[idx:])
            entries = self.streams.setdefault(stream, [])
            entries.append((entry_id, flat_fields))
            if maxlen is not None and len(entries) > maxlen:
                self.streams[stream] = entries[-maxlen:]
            return self._encode_bulk(entry_id)
        if cmd == "XLEN":
            return f":{len(self.streams.get(args[1], []))}\r\n".encode("ascii")
        if cmd == "XRANGE":
            stream, start_id, end_id = args[1], args[2], args[3]
            entries = self.streams.get(stream, [])
            if start_id not in {"-", "0", "0-0"}:
                entries = [e for e in entries if e[0] >= start_id]
            if end_id != "+":
                entries = [e for e in entries if e[0] <= end_id]
            if "COUNT" in [a.upper() for a in args[4:]]:
                c_idx = [a.upper() for a in args].index("COUNT") + 1
                entries = entries[: int(args[c_idx])]
            encoded = [self._encode_entry(sid, fl) for sid, fl in entries]
            return f"*{len(encoded)}\r\n".encode("ascii") + b"".join(encoded)
        if cmd == "XGROUP" and len(args) >= 5 and args[1].upper() == "CREATE":
            stream, group, cursor_arg = args[2], args[3], args[4]
            if stream not in self.streams and "MKSTREAM" in [a.upper() for a in args[5:]]:
                self.streams[stream] = []
            if (stream, group) in self.groups:
                return b"-BUSYGROUP Consumer Group name already exists\r\n"
            entries = self.streams.get(stream, [])
            cursor = 0 if cursor_arg in {"0", "0-0"} else len(entries)
            self.groups[(stream, group)] = {"cursor": cursor, "pel": set()}
            return b"+OK\r\n"
        if cmd == "XREADGROUP":
            upper = [a.upper() for a in args]
            g_idx = upper.index("GROUP")
            group = args[g_idx + 1]
            count: int | None = None
            if "COUNT" in upper:
                count = int(args[upper.index("COUNT") + 1])
            s_idx = upper.index("STREAMS")
            rest = args[s_idx + 1 :]
            half = len(rest) // 2
            streams = rest[:half]
            ids = rest[half:]
            out_chunks: list[bytes] = []
            for stream, id_arg in zip(streams, ids):
                grp = self.groups.get((stream, group))
                if grp is None:
                    continue
                entries = self.streams.get(stream, [])
                if id_arg == ">":
                    start = int(grp["cursor"])
                    end = len(entries) if count is None else min(len(entries), start + count)
                    batch = entries[start:end]
                    grp["cursor"] = end
                    for sid, _fl in batch:
                        grp["pel"].add(sid)
                else:
                    batch = []
                if batch:
                    enc_entries = [self._encode_entry(sid, fl) for sid, fl in batch]
                    stream_arr = (
                        b"*2\r\n"
                        + self._encode_bulk(stream)
                        + f"*{len(enc_entries)}\r\n".encode("ascii")
                        + b"".join(enc_entries)
                    )
                    out_chunks.append(stream_arr)
            if not out_chunks:
                return b"*-1\r\n"
            return f"*{len(out_chunks)}\r\n".encode("ascii") + b"".join(out_chunks)
        if cmd == "XACK":
            stream, group = args[1], args[2]
            grp = self.groups.get((stream, group))
            acked = 0
            if grp is not None:
                for sid in args[3:]:
                    if sid in grp["pel"]:
                        grp["pel"].remove(sid)
                        acked += 1
            return f":{acked}\r\n".encode("ascii")
        return f"-ERR unknown command '{cmd}'\r\n".encode("ascii")

    async def _handle_client(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        task = asyncio.current_task()
        if task is not None:
            self._tasks.add(task)
        try:
            while True:
                args = await self._read_command(reader)
                if not args:
                    break
                writer.write(self._exec(args))
                await writer.drain()
                if args[0].upper() == "QUIT":
                    break
        except Exception:
            pass
        finally:
            writer.close()
            if task is not None:
                self._tasks.discard(task)


async def _is_live_db_available() -> bool:
    if os.getenv("CI") == "true" or os.getenv("GITHUB_ACTIONS") == "true":
        return True
    try:
        async with async_engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
        return True
    except Exception:
        return False


class _LiveRedisOutageProxy:
    """
    Async local TCP proxy forwarding to a live Redis server.

    Calling `inject_outage()` closes every active socket pair immediately and causes
    any newly accepted TCP connection to be reset/closed before Redis sees it, forcing
    real `redis.exceptions.ConnectionError` failures without Windows TIME_WAIT rebind quirks.
    """

    def __init__(self, target_host: str, target_port: int) -> None:
        self.target_host = target_host
        self.target_port = target_port
        self.outage_active = False
        self._server: asyncio.AbstractServer | None = None
        self.listen_port: int = 0
        self._active_writers: set[asyncio.StreamWriter] = set()
        self._tasks: set[asyncio.Task[Any]] = set()

    @property
    def url(self) -> str:
        return f"redis://127.0.0.1:{self.listen_port}/0"

    async def start(self) -> None:
        self._server = await asyncio.start_server(
            self._handle_client,
            host="127.0.0.1",
            port=0,
        )
        sockets = self._server.sockets or []
        assert sockets, "Failed to bind TCP outage proxy socket"
        self.listen_port = int(sockets[0].getsockname()[1])

    def inject_outage(self) -> None:
        self.outage_active = True
        for writer in list(self._active_writers):
            if writer.transport is not None:
                writer.transport.abort()
            else:
                writer.close()

    def recover(self) -> None:
        self.outage_active = False

    async def stop(self) -> None:
        self.outage_active = True
        for writer in list(self._active_writers):
            writer.close()
        for task in list(self._tasks):
            task.cancel()
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()
            self._server = None

    async def _pipe(
        self,
        reader: asyncio.StreamReader,
        writer: asyncio.StreamWriter,
    ) -> None:
        try:
            while not self.outage_active:
                chunk = await reader.read(65536)
                if not chunk or self.outage_active:
                    break
                writer.write(chunk)
                await writer.drain()
        except Exception:
            pass
        finally:
            writer.close()

    async def _handle_client(
        self,
        client_reader: asyncio.StreamReader,
        client_writer: asyncio.StreamWriter,
    ) -> None:
        task = asyncio.current_task()
        if task is not None:
            self._tasks.add(task)
        if self.outage_active:
            client_writer.close()
            with suppress(Exception):
                await client_writer.wait_closed()
            if task is not None:
                self._tasks.discard(task)
            return

        upstream_writer: asyncio.StreamWriter | None = None
        try:
            upstream_reader, upstream_writer = await asyncio.open_connection(
                self.target_host,
                self.target_port,
            )
            self._active_writers.add(client_writer)
            self._active_writers.add(upstream_writer)

            t1 = asyncio.create_task(self._pipe(client_reader, upstream_writer))
            t2 = asyncio.create_task(self._pipe(upstream_reader, client_writer))
            _done, pending = await asyncio.wait({t1, t2}, return_when=asyncio.FIRST_COMPLETED)
            for p in pending:
                p.cancel()
            await asyncio.gather(*pending, return_exceptions=True)
        except Exception:
            pass
        finally:
            self._active_writers.discard(client_writer)
            client_writer.close()
            if upstream_writer is not None:
                self._active_writers.discard(upstream_writer)
                upstream_writer.close()
            if task is not None:
                self._tasks.discard(task)


# ==============================================================================
# Focused In-Memory Session Helpers (Used When Local PG Is Not Running)
# ==============================================================================


class _ScalarResult:
    def __init__(self, value: Any) -> None:
        self._value = value

    def scalar_one_or_none(self) -> Any:
        return self._value

    def scalar_one(self) -> Any:
        if self._value is None:
            raise ValueError("Missing required scalar result")
        return self._value

    def scalars(self) -> _ScalarResult:
        return self

    def all(self) -> list[Any]:
        if self._value is None:
            return []
        if isinstance(self._value, list):
            return self._value
        return [self._value]

    def first(self) -> Any:
        if isinstance(self._value, list):
            return self._value[0] if self._value else None
        return self._value

    def fetchone(self) -> Any:
        return self.first()

    def fetchall(self) -> list[Any]:
        if self._value is None:
            return []
        if isinstance(self._value, list):
            return self._value
        return [self._value]


class _ChaosOutboxStore(_InMemoryOutboxStore):
    """Extends `_InMemoryOutboxStore` with cross-tenant pending discovery."""

    def pending_tenants(self) -> list[tuple[uuid.UUID]]:
        tenants = {
            ev.tenant_id
            for ev_id, ev in self.outbox_events.items()
            if self.committed_published_at.get(ev_id) is None
        }
        return [(tid,) for tid in sorted(tenants)]


class _ChaosOutboxDiscoverySession:
    """AsyncSession double handling `OutboxRelayWorker.discover_tenants_with_pending()`."""

    def __init__(self, store: _ChaosOutboxStore) -> None:
        self.store = store

    async def __aenter__(self) -> _ChaosOutboxDiscoverySession:
        return self

    async def __aexit__(self, *_args: Any) -> None:
        return None

    @asynccontextmanager
    async def begin(self) -> AsyncIterator[None]:
        yield

    async def execute(self, stmt: Any, params: Optional[dict[str, Any]] = None) -> _ScalarResult:
        sql = str(stmt)
        if "unpublished_outbox" in sql or "outbox_events" in sql:
            return _ScalarResult(self.store.pending_tenants())
        raise AssertionError(f"Unexpected discovery SQL: {sql}")


class _InMemorySweeperSession:
    """In-memory AsyncSession double for `workers.recovery_sweeper` and `app.webhooks.sweeper`."""

    def __init__(self, events: dict[uuid.UUID, WebhookEvent]) -> None:
        self.events = events
        self.committed = False
        self.rolled_back = False

    async def execute(self, stmt: Any, params: Optional[dict[str, Any]] = None) -> _ScalarResult:
        sql = str(stmt)
        p = params or {}
        if "FROM webhook_events" in sql and "SET status = 'recovering'" in sql:
            cutoff: datetime = p["cutoff"]
            tid = p.get("tenant_id")
            batch_size = int(p.get("batch_size", 100))
            now: datetime = p["now"]
            matches = [
                ev
                for ev in self.events.values()
                if ev.status == "staged"
                and ev.received_at <= cutoff
                and (tid is None or ev.tenant_id == tid)
            ]
            matches.sort(key=lambda e: e.received_at)
            rows = []
            for ev in matches[:batch_size]:
                ev.status = "recovering"
                ev.claimed_at = now
                rows.append(
                    SimpleNamespace(
                        id=ev.id,
                        tenant_id=ev.tenant_id,
                        integration_id=ev.integration_id,
                        provider=ev.provider,
                        provider_delivery_id=ev.provider_delivery_id,
                        event_type=ev.event_type,
                        received_at=ev.received_at,
                        payload=ev.payload,
                        status=ev.status,
                        attempts=ev.attempts,
                        claimed_at=ev.claimed_at,
                    )
                )
            return _ScalarResult(rows)

        if "UPDATE webhook_events" in sql and "SET status = 'queued'" in sql:
            ids = set(p["ids"])
            tid = p.get("tenant_id")
            updated = []
            for ev_id in ids:
                ev = self.events.get(ev_id)
                if ev and ev.status == "recovering" and (tid is None or ev.tenant_id == tid):
                    ev.status = "queued"
                    updated.append((ev.id,))
            return _ScalarResult(updated)

        if "UPDATE webhook_events" in sql and "SET status = 'processing'" in sql:
            ev = self.events.get(p["event_id"])
            tid = p.get("tenant_id")
            if (
                ev is not None
                and ev.status in ("staged", "queued", "recovering")
                and (tid is None or ev.tenant_id == tid)
            ):
                ev.status = "processing"
                ev.attempts += 1
                ev.claimed_at = p["now"]
                return _ScalarResult(ev.id)
            return _ScalarResult(None)

        if "UPDATE webhook_events" in sql and "SET status = 'completed'" in sql:
            ev = self.events.get(p["event_id"])
            tid = p.get("tenant_id")
            if ev is not None and (tid is None or ev.tenant_id == tid):
                ev.status = "completed"
                return _ScalarResult(ev.id)
            return _ScalarResult(None)

        raise AssertionError(f"Unexpected sweeper SQL: {sql}")

    async def commit(self) -> None:
        self.committed = True

    async def rollback(self) -> None:
        self.rolled_back = True


class _InMemoryFencedDB:
    """In-memory AsyncSession double for Row 5 domain fencing (`execute_fenced_domain_update`)."""

    def __init__(self, record_id: uuid.UUID, tenant_id: uuid.UUID) -> None:
        self.record_id = record_id
        self.tenant_id = tenant_id
        self.active_fencing_token = 0
        self.title = "initial"
        self.rollbacks = 0
        self.commits = 0

    async def execute(self, stmt: Any, params: Optional[dict[str, Any]] = None) -> _ScalarResult:
        sql = str(stmt)
        if "UPDATE pull_requests" in sql:
            cparams = stmt.compile().params
            claimed = int(cparams["active_fencing_token"])
            if claimed >= self.active_fencing_token:
                self.active_fencing_token = claimed
                if "title" in cparams:
                    self.title = str(cparams["title"])
                return _ScalarResult(self.record_id)
            return _ScalarResult(None)
        if "SELECT" in sql and "active_fencing_token" in sql:
            return _ScalarResult(self.active_fencing_token)
        return _ScalarResult(None)

    async def rollback(self) -> None:
        self.rollbacks += 1

    async def commit(self) -> None:
        self.commits += 1


class _InMemoryOOOMixedSession:
    """Supports both `process_pull_request` (GitHub) and `upsert_issue` (Jira) for Row 7."""

    def __init__(
        self,
        *,
        repo: Repository,
        pr: PullRequest,
        issue: Issue,
    ) -> None:
        self.repo = repo
        self.pr = pr
        self.issue = issue

    async def execute(self, stmt: Any, params: Optional[dict[str, Any]] = None) -> _ScalarResult:
        sql = str(stmt)
        if "FROM repositories" in sql:
            return _ScalarResult(self.repo)
        if "FROM pull_requests" in sql:
            return _ScalarResult(self.pr)
        if "FROM issues" in sql:
            return _ScalarResult(self.issue)
        if "FROM commits" in sql:
            return _ScalarResult(None)
        if "FROM sprints" in sql:
            return _ScalarResult([])
        if "UPDATE issues" in sql:
            cparams = stmt.compile().params
            incoming_ver = cparams.get("entity_version")
            incoming_cl = cparams.get("changelog_id")
            if self.issue.changelog_id is not None and incoming_cl is None:
                return _ScalarResult(None)
            if (
                incoming_ver is not None
                and self.issue.entity_version is not None
                and self.issue.entity_version < incoming_ver
            ):
                self.issue.entity_version = incoming_ver
                if incoming_cl is not None:
                    self.issue.changelog_id = incoming_cl
                if "title" in cparams:
                    self.issue.title = cparams["title"]
                if "status" in cparams:
                    self.issue.status = cparams["status"]
                return _ScalarResult(self.issue.id)
            return _ScalarResult(None)
        return _ScalarResult(None)

    async def flush(self) -> None:
        pass


class _InMemoryBackfillSession:
    """In-memory AsyncSession double supporting US-50 `process_reconciliation_backfill_payload`."""

    def __init__(self, tenant_id: uuid.UUID, repo: Repository, project_id: uuid.UUID) -> None:
        self.tenant_id = tenant_id
        self.repo = repo
        self.project_id = project_id
        self.prs: dict[int, PullRequest] = {}
        self.issues: dict[str, Issue] = {}
        self.commits = 0
        self.rollbacks = 0

    @asynccontextmanager
    async def begin_nested(self) -> AsyncIterator[None]:
        yield

    def add(self, obj: Any) -> None:
        if isinstance(obj, PullRequest):
            if obj.id is None:
                obj.id = uuid.uuid4()
            self.prs[obj.external_pr_number] = obj
        elif isinstance(obj, Issue):
            if obj.id is None:
                obj.id = uuid.uuid4()
            self.issues[obj.external_key] = obj

    async def execute(self, stmt: Any, params: Optional[dict[str, Any]] = None) -> _ScalarResult:
        sql = str(stmt)
        if "FROM repositories" in sql:
            return _ScalarResult(self.repo)
        if "FROM projects" in sql:
            if "SELECT projects.id" in sql or "SELECT id" in sql:
                return _ScalarResult(self.project_id)
            return _ScalarResult(
                SimpleNamespace(
                    id=self.project_id,
                    tenant_id=self.tenant_id,
                    key="MANTA",
                    name="Manta",
                )
            )
        if "FROM pull_requests" in sql:
            if (
                "external_pr_number" in sql
                and "state" in sql
                and "SELECT pull_requests.external_pr_number" in sql
            ):
                return _ScalarResult(
                    [(pr.external_pr_number, pr.state) for pr in self.prs.values()]
                )
            cparams = stmt.compile().params
            pr_num = cparams.get("external_pr_number_1")
            if pr_num is None:
                for k, v in cparams.items():
                    if "external_pr_number" in k:
                        pr_num = v
                        break
            return _ScalarResult(self.prs.get(int(pr_num)) if pr_num is not None else None)
        if "FROM issues" in sql:
            if "SELECT issues.external_key" in sql:
                return _ScalarResult(list(self.issues.keys()))
            cparams = stmt.compile().params
            key = None
            for k, v in cparams.items():
                if "external_key" in k:
                    key = v
                    break
            return _ScalarResult(self.issues.get(str(key)) if key is not None else None)
        if "FROM commits" in sql:
            return _ScalarResult(None)
        if "FROM sprints" in sql:
            return _ScalarResult([])
        if "UPDATE deployments" in sql or "FROM deployments" in sql:
            return _ScalarResult(None)
        return _ScalarResult(None)

    async def flush(self) -> None:
        pass

    async def commit(self) -> None:
        self.commits += 1

    async def rollback(self) -> None:
        self.rollbacks += 1


# ==============================================================================
# Row 1: PostgreSQL Unavailable During Webhook Intake (Fail-Closed 503 -> 202)
# ==============================================================================


@pytest.mark.asyncio
async def test_row_01_postgres_unavailable_webhook_fails_closed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Matrix Row 1: PG outage must return HTTP 503 + Retry-After: 30; recovery returns 202."""
    tenant_id = uuid.uuid4()
    secret = f"row1-whsec-{uuid.uuid4().hex}"
    delivery_id = f"row1-deliv-{uuid.uuid4().hex[:12]}"
    payload = {
        "action": "opened",
        "repository": {"id": 101, "full_name": "acme/row1-repo"},
        "pull_request": {"number": 101, "title": "Row 1 chaos PR"},
    }
    raw_body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    sig = "sha256=" + hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    headers = {
        "Content-Type": "application/json",
        "X-Tenant-ID": str(tenant_id),
        "X-Webhook-Secret": secret,
        "X-Hub-Signature-256": sig,
        "X-GitHub-Delivery": delivery_id,
        "X-GitHub-Event": "pull_request",
    }

    enqueued_calls: list[dict[str, Any]] = []

    async def _track_enqueue(**kwargs: Any) -> None:
        enqueued_calls.append(kwargs)

    monkeypatch.setattr(webhooks_router, "enqueue_staged_event_best_effort", _track_enqueue)

    # 1. Inject PostgreSQL outage into webhook staging context
    @asynccontextmanager
    async def _outage_db_ctx(_tenant_id: uuid.UUID) -> AsyncIterator[Any]:
        raise ConnectionRefusedError("Simulated PostgreSQL outage during webhook ingestion")
        yield  # pragma: no cover

    with monkeypatch.context() as mp:
        mp.setattr(webhooks_router, "get_tenant_db_context", _outage_db_ctx)
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            res_outage = await client.post(
                "/api/v1/webhooks/github",
                content=raw_body,
                headers=headers,
            )

    assert res_outage.status_code == 503
    assert res_outage.headers.get("Retry-After") == "30"
    assert enqueued_calls == []

    # 2. Recover PostgreSQL context and replay the exact webhook delivery -> HTTP 202
    staged_records: list[tuple[uuid.UUID, str, str]] = []

    @asynccontextmanager
    async def _healthy_db_ctx(_tenant_id: uuid.UUID) -> AsyncIterator[SimpleNamespace]:
        yield SimpleNamespace(tenant_id=_tenant_id)

    async def _fake_stage_idempotent(
        *,
        db: Any,
        tenant_id: uuid.UUID,
        provider: str,
        provider_delivery_id: str,
        **kwargs: Any,
    ) -> SimpleNamespace:
        ev_id = uuid.uuid4()
        staged_records.append((ev_id, provider, provider_delivery_id))
        return SimpleNamespace(
            event_id=ev_id,
            is_duplicate=False,
            delivery_id=provider_delivery_id,
        )

    with monkeypatch.context() as mp:
        if not await _is_live_db_available():
            mp.setattr(webhooks_router, "get_tenant_db_context", _healthy_db_ctx)
            mp.setattr(webhooks_router, "stage_webhook_event_idempotent", _fake_stage_idempotent)
        else:
            # Even with live DB, avoid requiring pre-provisioned tenant row for this unit-isolation check
            mp.setattr(webhooks_router, "get_tenant_db_context", _healthy_db_ctx)
            mp.setattr(webhooks_router, "stage_webhook_event_idempotent", _fake_stage_idempotent)

        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            res_recovered = await client.post(
                "/api/v1/webhooks/github",
                content=raw_body,
                headers=headers,
            )

    assert res_recovered.status_code == 202, res_recovered.text
    body = res_recovered.json()
    assert body["status"] == "accepted"
    assert body["duplicate"] is False
    assert body["delivery_id"] == delivery_id
    assert len(staged_records) == 1
    assert len(enqueued_calls) == 1


# ==============================================================================
# Row 2: Crash Between DB Staging & Enqueue (Recovery Sweeper + CAS)
# ==============================================================================


@pytest.mark.asyncio
async def test_row_02_enqueue_crash_stranded_staged_sweeper_recovery(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Matrix Row 2: Stranded `staged` events >10s are recovered by sweeper; CAS runs once."""
    tenant_id = uuid.uuid4()
    event_id = uuid.uuid4()
    redis = InMemoryAsyncRedis()

    stranded_event = WebhookEvent(
        id=event_id,
        tenant_id=tenant_id,
        integration_id=None,
        provider="github",
        provider_delivery_id=f"row2-stranded-{uuid.uuid4().hex[:8]}",
        event_type="pull_request",
        payload={"pull_request": {"number": 202}},
        status="staged",
        attempts=0,
        received_at=datetime.now(timezone.utc) - timedelta(seconds=30),
    )
    events_store = {event_id: stranded_event}

    @asynccontextmanager
    async def _sweeper_ctx(_tid: uuid.UUID) -> AsyncIterator[_InMemorySweeperSession]:
        yield _InMemorySweeperSession(events_store)

    monkeypatch.setattr(recovery_sweeper, "get_tenant_db_context", _sweeper_ctx)

    sweep_res = await recovery_sweeper.sweep_once(
        redis,
        threshold_seconds=10.0,
        tenant_id=tenant_id,
    )
    assert sweep_res.claimed == 1
    assert sweep_res.queued == 1
    assert sweep_res.redis_failures == 0
    assert stranded_event.status == "queued"
    assert await redis.llen(QUEUE_DEFAULT) == 1

    # Worker claims job and performs atomic CAS transition -> succeeds strictly once
    cas_db = _InMemorySweeperSession(events_store)
    claimed_first = await cas_transition_to_processing(
        cas_db,  # type: ignore[arg-type]
        event_id=event_id,
        tenant_id=tenant_id,
    )
    claimed_duplicate = await cas_transition_to_processing(
        cas_db,  # type: ignore[arg-type]
        event_id=event_id,
        tenant_id=tenant_id,
    )
    assert claimed_first is True
    assert claimed_duplicate is False
    assert stranded_event.status == "processing"
    assert stranded_event.attempts == 1

    completed = await complete_webhook_event(
        cas_db,  # type: ignore[arg-type]
        event_id=event_id,
        tenant_id=tenant_id,
    )
    assert completed is True
    assert stranded_event.status == "completed"


# ==============================================================================
# Row 3: Worker SIGKILL Mid-Job & In-Flight Requeue Recovery
# ==============================================================================


@pytest.mark.asyncio
async def test_row_03_worker_crash_in_flight_recovery() -> None:
    """Matrix Row 3: Crashed worker's in-flight LMOVE job is restored cleanly to queue head."""
    tenant_id = uuid.uuid4()
    redis = InMemoryAsyncRedis()
    worker_dead = f"worker-dead-{uuid.uuid4().hex[:8]}"
    worker_alive = f"worker-alive-{uuid.uuid4().hex[:8]}"
    in_flight_dead = get_in_flight_key(worker_dead)

    for idx in (1, 2, 3):
        raw = serialize_job_payload(
            job_id=uuid.uuid4(),
            tenant_id=tenant_id,
            priority="default",
            job_type="webhook.process",
            payload={"seq": idx},
            event_id=uuid.uuid4(),
            provider="github",
        )
        await enqueue_job(redis, raw, priority="default")

    # Dead worker claims job 1 into in-flight list and crashes before ack_job()
    fetched = await fetch_next_job(redis, worker_id=worker_dead, poll_timeout=0.5)
    assert fetched is not None
    _q, _raw1, parsed1 = fetched
    assert parsed1["payload"]["seq"] == 1
    assert await redis.llen(in_flight_dead) == 1
    assert await redis.llen(QUEUE_DEFAULT) == 2

    # Recover in-flight jobs back to head of default queue
    recovered = await recover_in_flight_jobs(redis, worker_id=worker_dead)
    assert len(recovered) == 1
    assert recovered[0][2]["payload"]["seq"] == 1
    assert await redis.llen(in_flight_dead) == 0
    assert await redis.llen(QUEUE_DEFAULT) == 3

    # Live worker processes all 3 jobs in original FIFO order [1, 2, 3]
    processed: list[int] = []
    for _ in range(3):
        res = await fetch_next_job(redis, worker_id=worker_alive, poll_timeout=0.5)
        assert res is not None
        _, raw_job, payload = res
        processed.append(int(payload["payload"]["seq"]))
        await ack_job(redis, worker_alive, raw_job)

    assert processed == [1, 2, 3]
    assert await redis.llen(QUEUE_DEFAULT) == 0


# ==============================================================================
# Row 4: Real Redis Outage During Outbox Relay (Accumulate -> Replay)
# ==============================================================================


@pytest.mark.asyncio
async def test_row_04_live_redis_outage_outbox_accumulates_and_replays() -> None:
    """
    Matrix Row 4 (GAP CLOSED): Real Redis TCP outage via `_LiveRedisOutageProxy`.

    1. Verify live Redis connectivity before outage.
    2. Inject TCP outage -> create 4 `OutboxEvent` rows while Redis is down; assert
       `OutboxRelayWorker.run_once()` reports `errors >= 1` and keeps all 4 rows
       unpublished (`published_at IS NULL`) in Postgres/store.
    3. Recover proxy -> re-run `OutboxRelayWorker.run_once()` -> verify all 4 rows
       replay onto the REAL Redis stream `manta:events:{tenant_id}` in exact order and
       `OutboxStreamConsumer` consumes + deduplicates them.
    """
    live_redis_url = await _resolve_live_redis_url()
    streams_supported = await _supports_redis_streams(live_redis_url)
    if os.getenv("CI") == "true" or os.getenv("GITHUB_ACTIONS") == "true":
        assert streams_supported is True, "CI Redis/Valkey must support Redis Streams (`XADD`)"

    resp_server: _LocalRespStreamsServer | None = None
    if streams_supported:
        parsed = urlparse(live_redis_url)
        target_host = parsed.hostname or "127.0.0.1"
        target_port = int(parsed.port or 6379)
        direct_url = live_redis_url
    else:
        resp_server = _LocalRespStreamsServer()
        await resp_server.start()
        target_host = "127.0.0.1"
        target_port = resp_server.port
        direct_url = resp_server.url

    proxy = _LiveRedisOutageProxy(target_host=target_host, target_port=target_port)
    await proxy.start()

    proxied_redis = aioredis.from_url(
        proxy.url,
        decode_responses=True,
        socket_connect_timeout=1.5,
        socket_timeout=1.5,
    )
    direct_redis = aioredis.from_url(
        direct_url,
        decode_responses=True,
        socket_connect_timeout=1.5,
        socket_timeout=1.5,
    )

    tenant_id = uuid.uuid4()
    stream_key = build_stream_key(tenant_id)
    dedup_keys: list[str] = []
    live_db = await _is_live_db_available()

    try:
        assert await proxied_redis.ping() is True
        await direct_redis.delete(stream_key)

        if live_db:
            slug = f"chaos-row4-{uuid.uuid4().hex[:8]}"
            async with AsyncSessionLocal() as admin_db:
                row = await admin_db.execute(
                    text(
                        """
                        SELECT tenant_id
                        FROM provision_tenant(
                            p_name => :name,
                            p_slug => :slug,
                            p_admin_email => :email,
                            p_admin_name => :admin
                        )
                        """
                    ),
                    {
                        "name": f"Chaos Row4 {slug}",
                        "slug": slug,
                        "email": f"{slug}@chaos.local",
                        "admin": "Chaos Admin",
                    },
                )
                tenant_id = uuid.UUID(str(row.scalar_one()))
                await admin_db.commit()
            stream_key = build_stream_key(tenant_id)
            await direct_redis.delete(stream_key)

            class _ScopedLiveDiscoverySession:
                async def __aenter__(self) -> _ScopedLiveDiscoverySession:
                    return self

                async def __aexit__(self, *_args: Any) -> None:
                    return None

                @asynccontextmanager
                async def begin(self) -> AsyncIterator[None]:
                    yield

                async def execute(self, stmt: Any, params: Any = None) -> _ScalarResult:
                    return _ScalarResult([(tenant_id,)])

            async def _persist_outbox_events(events: list[OutboxEvent]) -> None:
                async with get_tenant_db_context(tenant_id) as db:
                    for ev in events:
                        db.add(ev)
                    await db.flush()

            async def _fetch_outbox_rows() -> list[OutboxEvent]:
                async with get_tenant_db_context(tenant_id) as db:
                    res = await db.execute(
                        text(
                            "SELECT id, published_at FROM outbox_events "
                            "WHERE tenant_id = :tid ORDER BY id ASC"
                        ),
                        {"tid": tenant_id},
                    )
                    return [
                        SimpleNamespace(id=r[0], published_at=r[1])  # type: ignore[misc]
                        for r in res.fetchall()
                    ]

            relay = OutboxRelayWorker(
                redis_client=proxied_redis,
                tenant_session_factory=get_tenant_db_context,
                discovery_session_factory=lambda: _ScopedLiveDiscoverySession(),
            )
            consumer_session_factory = get_tenant_db_context
        else:
            store = _ChaosOutboxStore()

            async def _persist_outbox_events(events: list[OutboxEvent]) -> None:
                for ev in events:
                    store.add_outbox_event(ev)

            async def _fetch_outbox_rows() -> list[OutboxEvent]:
                return [
                    SimpleNamespace(  # type: ignore[misc]
                        id=ev_id,
                        published_at=store.committed_published_at.get(ev_id),
                    )
                    for ev_id in sorted(store.outbox_events)
                ]

            @asynccontextmanager
            async def _mem_tenant_ctx(
                tid: uuid.UUID,
            ) -> AsyncIterator[_InMemoryRelayAndConsumerSession]:
                session = _InMemoryRelayAndConsumerSession(store, tid)
                yield session

            relay = OutboxRelayWorker(
                redis_client=proxied_redis,
                tenant_session_factory=_mem_tenant_ctx,
                discovery_session_factory=lambda: _ChaosOutboxDiscoverySession(store),
            )
            consumer_session_factory = _mem_tenant_ctx  # type: ignore[assignment]

        # Seed event #1 before outage, then trigger real Redis TCP outage
        ev_1 = _make_outbox_event(tenant_id, "dora.recompute", {"seq": 1})
        await _persist_outbox_events([ev_1])

        proxy.inject_outage()

        # Accumulate events #2..#4 while Redis is unreachable
        accumulated = [
            _make_outbox_event(tenant_id, "risk.alert", {"seq": 2}),
            _make_outbox_event(tenant_id, "pr.merged", {"seq": 3}),
            _make_outbox_event(tenant_id, "deployment.succeeded", {"seq": 4}),
        ]
        await _persist_outbox_events(accumulated)

        # Relay attempts during live Redis outage fail cleanly and preserve published_at = NULL
        outage_stats_1 = await relay.run_once()
        outage_stats_2 = await relay.run_once()
        assert outage_stats_1.errors >= 1
        assert outage_stats_1.events_published == 0
        assert outage_stats_2.errors >= 1
        assert outage_stats_2.events_published == 0

        rows_during_outage = await _fetch_outbox_rows()
        assert len(rows_during_outage) == 4
        assert all(row.published_at is None for row in rows_during_outage)

        # Recover real Redis and verify accumulated replay
        proxy.recover()
        await asyncio.sleep(0.02)
        assert await proxied_redis.ping() is True

        recovery_stats = await relay.run_once()
        assert recovery_stats.errors == 0
        assert recovery_stats.events_published == 4

        rows_after_recovery = await _fetch_outbox_rows()
        assert len(rows_after_recovery) == 4
        assert all(row.published_at is not None for row in rows_after_recovery)

        stream_entries = await direct_redis.xrange(stream_key)
        assert len(stream_entries) == 4
        expected_ids = [str(r.id) for r in rows_after_recovery]
        assert [fields["event_id"] for _sid, fields in stream_entries] == expected_ids

        # Consume from the real Redis stream and prove idempotency on replay
        handled_seqs: list[int] = []
        consumer = OutboxStreamConsumer(
            redis_client=proxied_redis,
            tenant_session_factory=consumer_session_factory,
        )

        async def _handler(_session: Any, msg: Any) -> None:
            handled_seqs.append(int(msg.payload["seq"]))

        consumed_1 = await consumer.consume_stream_once(stream_key, _handler, count=10)
        assert [c.status for c in consumed_1] == ["processed"] * 4
        assert handled_seqs == [1, 2, 3, 4]

        for sid, fields in stream_entries:
            dedup_keys.append(build_dedup_key(tenant_id, fields["event_id"]))
            dup_res = await consumer.process_message(stream_key, sid, fields, _handler)
            assert dup_res.status in {"duplicate", "duplicate_redis"}

        assert handled_seqs == [1, 2, 3, 4]
    finally:
        with suppress(Exception):
            if dedup_keys:
                await direct_redis.delete(*dedup_keys)
            await direct_redis.delete(stream_key)
        await proxied_redis.aclose()
        await direct_redis.aclose()
        await proxy.stop()
        if resp_server is not None:
            await resp_server.stop()


# ==============================================================================
# Row 5: Split-Brain Duplicate Worker Fencing
# ==============================================================================


@pytest.mark.asyncio
async def test_row_05_split_brain_duplicate_worker_fencing() -> None:
    """Matrix Row 5: Stale worker renewal & DB write fail closed once newer worker holds lease."""
    job_id = f"fenced-job-{uuid.uuid4().hex[:8]}"
    tenant_id = uuid.uuid4()
    record_id = uuid.uuid4()
    redis = FencingInMemoryAsyncRedis()
    fenced_db = _InMemoryFencedDB(record_id=record_id, tenant_id=tenant_id)

    # Worker A acquires token 1
    lease_a = await acquire_job_lease(
        redis=redis,
        db=None,
        job_id=job_id,
        tenant_id=tenant_id,
        worker_id="worker-A",
        lease_ttl_ms=50,
    )
    assert lease_a is not None
    assert lease_a.owner_token == 1

    # Simulate Worker A stall past TTL -> Redis lease key expires
    redis.advance_time(0.2)

    # Worker B acquires strictly higher monotonic fencing token 2
    lease_b = await acquire_job_lease(
        redis=redis,
        db=None,
        job_id=job_id,
        tenant_id=tenant_id,
        worker_id="worker-B",
        lease_ttl_ms=30_000,
    )
    assert lease_b is not None
    assert lease_b.owner_token == 2

    # Worker A attempts late renewal -> rejected (False)
    renewed_a = await renew_job_lease(redis=redis, db=None, handle=lease_a)
    assert renewed_a is False

    # Worker B commits fenced domain update with token 2
    updated_b = await execute_fenced_domain_update(
        fenced_db,
        table_name="pull_requests",
        record_id=record_id,
        tenant_id=tenant_id,
        worker_claimed_token=lease_b.owner_token,
        values={"title": "winner-worker-B"},
        job_id=job_id,
        worker_id="worker-B",
    )
    assert updated_b is True
    assert fenced_db.active_fencing_token == 2
    assert fenced_db.title == "winner-worker-B"

    # Delayed Worker A attempts late DB write with stale token 1 -> StaleFencingTokenError
    with pytest.raises(StaleFencingTokenError) as exc_info:
        await execute_fenced_domain_update(
            fenced_db,
            table_name="pull_requests",
            record_id=record_id,
            tenant_id=tenant_id,
            worker_claimed_token=lease_a.owner_token,
            values={"title": "stale-worker-A"},
            job_id=job_id,
            worker_id="worker-A",
        )
    assert exc_info.value.claimed_token == 1
    assert fenced_db.active_fencing_token == 2
    assert fenced_db.title == "winner-worker-B"
    assert (
        await release_job_lease(
            redis=redis,
            job_id=lease_b.job_id,
            worker_id=lease_b.worker_id,
            owner_token=lease_b.owner_token,
            db=None,
        )
        is True
    )


# ==============================================================================
# Row 6: Transient Error Exponential Backoff & Dead-Letter Quarantine
# ==============================================================================


@pytest.mark.asyncio
async def test_row_06_transient_failure_backoff_and_dlq_quarantine(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Matrix Row 6: 4 retries follow [2, 4, 8, 16]; attempt 5 quarantines into dead_letter_events."""
    now = 1_700_000_000.0
    monkeypatch.setattr(retry_mod.time, "time", lambda: now)

    redis = _RetryFakeRedis()
    db = _RetryFakeDB()
    tenant_id = uuid.uuid4()
    event_id = uuid.uuid4()

    assert [compute_backoff(i) for i in range(1, 6)] == [2, 4, 8, 16, 32]

    envelope: dict[str, Any] = {
        "job_id": str(uuid.uuid4()),
        "tenant_id": str(tenant_id),
        "event_id": str(event_id),
        "provider": "github",
        "priority": "default",
        "job_type": "webhook.process",
        "payload": {"pr": 606},
        "attempt": 0,
    }

    for expected_attempt, expected_delay in zip(range(1, 5), (2, 4, 8, 16)):
        outcome = await handle_job_failure(redis, db, envelope, RuntimeError("transient outage"))
        assert outcome.action == "retry"
        assert outcome.attempt == expected_attempt
        assert outcome.delay_seconds == expected_delay
        assert redis.zsets[QUEUE_DELAYED][outcome.retry_job] == now + expected_delay

        # Advance virtual clock past due timestamp and verify promote_due_retries promotes job
        now += expected_delay + 0.1
        promoted = await promote_due_retries(redis)
        assert promoted == 1
        assert len(redis.lists[QUEUE_DEFAULT]) == 1
        redis.lists[QUEUE_DEFAULT].clear()
        envelope = {**envelope, "attempt": expected_attempt}

    # Attempt 5 exhausts retries -> moved to dead_letter_events quarantine
    quarantine_outcome = await handle_job_failure(
        redis, db, envelope, ValueError("permanent poison payload")
    )
    assert quarantine_outcome.action == "dead_lettered"
    assert quarantine_outcome.attempt == 5
    dlq_inserts = [p for sql, p in db.statements if "INSERT INTO dead_letter_events" in sql]
    assert len(dlq_inserts) == 1
    assert dlq_inserts[0]["total_attempts"] == 5
    assert dlq_inserts[0]["error_class"] == "builtins.ValueError"


# ==============================================================================
# Row 7: Out-of-Order Webhooks & Post-XADD Relay Crash Duplicate Delivery
# ==============================================================================


def _stale_metric_value(provider: str) -> float:
    for metric in dropped_stale_event_total.collect():
        for sample in metric.samples:
            if (
                sample.name == "dropped_stale_event_total"
                and sample.labels.get("provider") == provider
            ):
                return float(sample.value)
    return 0.0


@pytest.mark.asyncio
async def test_row_07_out_of_order_webhooks_and_relay_crash_dedup() -> None:
    """Matrix Row 7: Stale GH/Jira events dropped + post-XADD relay crash dedup runs handler once."""
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo = Repository(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        project_id=project_id,
        external_repo_id=7070,
        full_name="acme/row7-repo",
    )
    merged_pr = PullRequest(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        project_id=project_id,
        repository_id=repo.id,
        author_pseudonym_id="pseudo-row7",
        external_pr_number=707,
        title="Merged PR",
        state="MERGED",
        head_branch="feat/707",
        base_branch="main",
        head_sha="b" * 40,
        merge_commit_sha="c" * 40,
        entity_version=2_000_000_000_000,
        created_in_git_at=datetime.now(timezone.utc),
    )
    stored_issue = Issue(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        project_id=project_id,
        external_key="MANTA-707",
        issue_type="Story",
        title="Done issue",
        status="Done",
        changelog_id=305,
        entity_version=305,
    )
    ooo_db = _InMemoryOOOMixedSession(repo=repo, pr=merged_pr, issue=stored_issue)

    before_gh = _stale_metric_value("github")
    before_jira = _stale_metric_value("jira")

    stale_pr = normalize_pull_request(
        {
            "action": "synchronize",
            "repository": {"id": 7070, "full_name": "acme/row7-repo"},
            "pull_request": {
                "number": 707,
                "state": "open",
                "title": "Late open sync",
                "head": {"ref": "feat/707", "sha": "a" * 40},
                "base": {"ref": "main"},
                "user": {"login": "octocat"},
                "updated_at": "2026-11-19T10:00:00Z",
            },
        }
    )
    pr_res = await process_pull_request(ooo_db, tenant_id=tenant_id, n=stale_pr)  # type: ignore[arg-type]
    assert pr_res == "noop:stale_pr_event:707"
    assert merged_pr.state == "MERGED"
    assert _stale_metric_value("github") == before_gh + 1.0

    stale_jira = normalize_jira_event(
        "jira:issue_updated",
        {
            "webhookEvent": "jira:issue_updated",
            "changelog": {
                "id": "301",
                "items": [{"field": "status", "fromString": "To Do", "toString": "In Progress"}],
            },
            "issue": {
                "id": "70701",
                "key": "MANTA-707",
                "fields": {
                    "summary": "Delayed In Progress",
                    "status": {"name": "In Progress"},
                    "issuetype": {"name": "Story"},
                    "updated": "2026-11-19T10:00:00.000+0000",
                },
            },
        },
    )
    assert stale_jira.issue is not None
    returned_issue, applied = await upsert_issue(
        ooo_db,  # type: ignore[arg-type]
        tenant_id=tenant_id,
        project_id=project_id,
        n=stale_jira.issue,
    )
    assert applied is False
    assert returned_issue.status == "Done"
    assert _stale_metric_value("jira") == before_jira + 1.0

    # Part B: Relay crash immediately after XADD before DB commit -> duplicate stream entry deduped
    outbox_store = _ChaosOutboxStore()
    ev = _make_outbox_event(tenant_id, "dora.recompute", {"pr": 707})
    outbox_store.add_outbox_event(ev)
    streams_redis = _FakeRedisStreams()
    stream_key = build_stream_key(tenant_id)

    relay = OutboxRelayWorker(redis_client=streams_redis)
    crash_session = _InMemoryRelayAndConsumerSession(outbox_store, tenant_id, fail_on_commit=True)
    with pytest.raises(RuntimeError, match="Simulated relay crash"):
        await relay.poll_tenant_batch(crash_session)  # type: ignore[arg-type]
    assert outbox_store.committed_published_at[ev.id] is None
    assert len(streams_redis.streams[stream_key]) == 1

    # Relay recovers and re-publishes -> 2 identical event_id entries in stream
    recovery_session = _InMemoryRelayAndConsumerSession(outbox_store, tenant_id)
    republished = await relay.poll_tenant_batch(recovery_session)  # type: ignore[arg-type]
    assert republished == 1
    assert len(streams_redis.streams[stream_key]) == 2

    executions = 0

    @asynccontextmanager
    async def _consumer_ctx(tid: uuid.UUID) -> AsyncIterator[_InMemoryRelayAndConsumerSession]:
        yield _InMemoryRelayAndConsumerSession(outbox_store, tid)

    consumer = OutboxStreamConsumer(
        redis_client=streams_redis,
        tenant_session_factory=_consumer_ctx,
    )

    async def _business_handler(_msg: Any, _session: Any) -> None:
        nonlocal executions
        executions += 1

    results = await consumer.consume_stream_once(stream_key, _business_handler, count=10)
    assert len(results) == 2
    assert results[0].status == "processed"
    assert results[1].status in {"duplicate", "duplicate_redis"}
    assert executions == 1


# ==============================================================================
# Row 8: WebSocket Replay/Eviction Gap & Sandbox Timeout/Digest/Secret Isolation
# ==============================================================================


@pytest.mark.asyncio
async def test_row_08_ws_replay_gap_and_sandbox_isolation_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Matrix Row 8: WS replay & REPLAY_GAP handshake + Sandbox digest/env/SIGKILL containment."""
    streams_redis = InMemoryStreamsRedis()
    orig_jwks = app.state.jwks_client
    orig_gateway = app.state.ws_gateway

    tenant_id = uuid.uuid4()
    jwt_secret = "chaos-secret-key-with-at-least-32-bytes"
    token = jwt.encode(
        {
            "sub": "chaos-ws-user",
            "tenant_id": str(tenant_id),
            "roles": ["DEVELOPER"],
            "exp": int(datetime.now(timezone.utc).timestamp()) + 3600,
        },
        jwt_secret,
        algorithm="HS256",
    )

    class _MockJWKSClient:
        async def get_signing_key(self, _kid: str) -> SimpleNamespace:
            return SimpleNamespace(key=jwt_secret)

    @asynccontextmanager
    async def _no_db_ctx(_tid: uuid.UUID) -> AsyncIterator[Any]:
        yield None

    # Publish 5005 events with maxlen=5000 so s0 is evicted and s5003->s5004 can still replay
    stream_key = build_stream_key(tenant_id)
    published: list[str] = []
    for i in range(5005):
        sid = await streams_redis.xadd(
            stream_key,
            {
                "event_id": f"evt-{i}",
                "event_type": "chaos.tick",
                "payload": json.dumps({"ordinal": i}),
            },
            maxlen=5000,
            approximate=False,
        )
        published.append(sid)

    evicted_s0 = published[0]
    valid_s5002 = published[5002]

    from app.ws.gateway import WebSocketGatewayManager

    app.state.jwks_client = _MockJWKSClient()
    app.state.ws_gateway = WebSocketGatewayManager(redis_client=streams_redis)
    monkeypatch.setattr(auth_permissions, "get_tenant_db_context", _no_db_ctx)
    monkeypatch.setattr(auth_permissions, "read_kid", lambda _token: "chaos-kid")
    monkeypatch.setattr(
        auth_permissions,
        "decode_token",
        lambda *_args, **_kwargs: {
            "sub": "chaos-ws-user",
            "tenant_id": str(tenant_id),
            "realm_access": {"roles": ["DEVELOPER"]},
        },
    )
    client = TestClient(app)

    try:
        # 1. Valid recent last_seq replays missed events 5003 and 5004 in order
        with client.websocket_connect(
            f"/api/v1/ws/tenants/{tenant_id}/stream?last_seq={valid_s5002}",
            headers={"Authorization": f"Bearer {token}"},
        ) as ws_ok:
            replayed = [ws_ok.receive_json(), ws_ok.receive_json()]
            assert [f["data"]["ordinal"] for f in replayed] == [5003, 5004]

        # 2. Evicted s0 triggers immediate REPLAY_GAP frame
        with client.websocket_connect(
            f"/api/v1/ws/tenants/{tenant_id}/stream?last_seq={evicted_s0}",
            headers={"Authorization": f"Bearer {token}"},
        ) as ws_gap:
            gap_frame = ws_gap.receive_json()
            assert gap_frame["type"] == "REPLAY_GAP"
            assert gap_frame["requested_last_seq"] == evicted_s0
            assert gap_frame["reason"] == "sequence_evicted"
    finally:
        app.state.jwks_client = orig_jwks
        app.state.ws_gateway = orig_gateway

    # 3. Verification sandbox containment: digest mismatch, secret env blocked, timeout SIGKILL
    ctrl_mismatch = _DockerScriptController(
        repo_digests=["ghcr.io/manta/sandbox-python:3.12-slim@sha256:" + "f" * 64],
    )
    runner_mismatch = EphemeralSandboxRunner(
        allow_docker_fallback=True,
        pull_policy=ImagePullPolicy.NEVER,
        subprocess_exec=ctrl_mismatch,
    )
    with pytest.raises(SandboxDigestMismatchError) as exc_digest:
        await runner_mismatch.execute(
            SandboxExecutionRequest(
                tenant_id=tenant_id,
                repository_id=uuid.uuid4(),
                image=PINNED_TEST_IMAGE,
                command=["pytest"],
            )
        )
    assert exc_digest.value.failure_code == SandboxFailureCode.SANDBOX_DIGEST_MISMATCH

    with pytest.raises(SandboxPolicyError, match="ENCRYPTION_MASTER_KEY"):
        await runner_mismatch.execute(
            SandboxExecutionRequest(
                tenant_id=tenant_id,
                repository_id=uuid.uuid4(),
                image=PINNED_TEST_IMAGE,
                command=["pytest"],
                env={"ENCRYPTION_MASTER_KEY": "secret"},
            )
        )

    ctrl_timeout = _DockerScriptController(hang_run=True)
    runner_timeout = EphemeralSandboxRunner(
        allow_docker_fallback=True,
        pull_policy=ImagePullPolicy.NEVER,
        subprocess_exec=ctrl_timeout,
    )
    timeout_res = await runner_timeout.execute(
        SandboxExecutionRequest(
            tenant_id=tenant_id,
            repository_id=uuid.uuid4(),
            image=PINNED_TEST_IMAGE,
            command=["python", "-c", "import time; time.sleep(200)"],
            timeout_seconds=0.05,
        )
    )
    assert timeout_res.status == SandboxRunStatus.VERIFICATION_FAILED
    assert timeout_res.failure_code == SandboxFailureCode.SANDBOX_TIMEOUT
    assert timeout_res.exit_code == 137
    assert timeout_res.cleanup_verified is True


# ==============================================================================
# Row 9: GitHub/Jira Outage -> Retry Backoff -> US-50 Reconciliation Backfill
# ==============================================================================


@pytest.mark.asyncio
async def test_row_09_provider_outage_backoff_and_us50_reconciliation_backfill(
    caplog: pytest.LogCaptureFixture,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    Matrix Row 9 (GAP CLOSED): Upstream GitHub (503) & Jira (429) outage retry backoff,
    followed upon provider recovery by US-50 reconciliation enqueueing `reconciliation.backfill`
    jobs onto live Redis and `dispatch_worker_job` repairing missed PRs & issues idempotently.
    """
    live_redis_url = await _resolve_live_redis_url()
    live_redis = aioredis.from_url(
        live_redis_url,
        decode_responses=True,
        socket_connect_timeout=1.5,
        socket_timeout=1.5,
    )

    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    repo_ext_id = 90909
    repo = Repository(
        id=repo_id,
        tenant_id=tenant_id,
        project_id=project_id,
        external_repo_id=repo_ext_id,
        full_name="acme/row9-repo",
    )
    session_store = _InMemoryBackfillSession(tenant_id=tenant_id, repo=repo, project_id=project_id)

    @asynccontextmanager
    async def _backfill_ctx(_tid: uuid.UUID) -> AsyncIterator[_InMemoryBackfillSession]:
        yield session_store

    sleep_delays: list[float] = []

    async def _record_sleep(delay: float) -> None:
        sleep_delays.append(delay)

    # Phase 1: Simulate GitHub 503 and Jira 429 outage -> bounded retry backoff -> ProviderOutageError
    gh_attempts = 0
    jira_attempts = 0

    def _outage_transport_handler(request: httpx.Request) -> httpx.Response:
        nonlocal gh_attempts, jira_attempts
        url_str = str(request.url)
        if "api.github.com" in url_str:
            gh_attempts += 1
            return httpx.Response(503, json={"message": "GitHub upstream unavailable"})
        if "atlassian.net" in url_str:
            jira_attempts += 1
            return httpx.Response(
                429,
                headers={"Retry-After": "1"},
                json={"message": "Jira rate limited / unavailable"},
            )
        return httpx.Response(404)

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(_outage_transport_handler)
    ) as outage_http:
        with pytest.raises(ProviderOutageError):
            await request_with_backoff(
                outage_http,
                "GET",
                "https://api.github.com/repos/acme/row9-repo/pulls",
                headers={"Authorization": "Bearer gh-token"},
                max_attempts=3,
                sleep=_record_sleep,
            )
        assert gh_attempts == 3

        with pytest.raises(ProviderOutageError):
            await request_with_backoff(
                outage_http,
                "GET",
                "https://acme.atlassian.net/rest/api/3/search/jql",
                headers={"Accept": "application/json"},
                max_attempts=3,
                sleep=_record_sleep,
            )
        assert jira_attempts == 3

    assert len(sleep_delays) == 4  # 2 backoff sleeps per 3-attempt provider sequence
    assert all(d > 0 for d in sleep_delays)

    # Also verify reconcile_github_repository surfaces outage errors cleanly without corrupting state
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(_outage_transport_handler)
    ) as outage_http:
        outage_res = await reconcile_github_repository(
            tenant_id,
            repo_id=repo_id,
            repo_external_id=repo_ext_id,
            repo_full_name="acme/row9-repo",
            token="gh-token",
            http_client=outage_http,
            now=datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc),
            sleep=_record_sleep,
            tenant_session_factory=_backfill_ctx,
            enqueue_backfill=False,
        )
        assert len(outage_res.outages) >= 1
        assert any("503" in err or "unavailable" in err for err in outage_res.outages)
        assert outage_res.prs_checked == 0
        assert outage_res.prs_enqueued == 0

    # Phase 2: Recover GitHub & Jira -> US-50 reconciliation enqueues backfill jobs to LIVE Redis
    now_iso = "2026-12-10T11:55:00Z"
    jira_updated = "2026-12-10T11:56:00.000+0000"

    def _recovered_transport_handler(request: httpx.Request) -> httpx.Response:
        url_str = str(request.url)
        if "/pulls" in url_str:
            return httpx.Response(
                200,
                json=[
                    {
                        "number": 909,
                        "state": "open",
                        "title": "Missed PR during GitHub outage",
                        "created_at": now_iso,
                        "updated_at": now_iso,
                        "closed_at": None,
                        "merged_at": None,
                        "merge_commit_sha": None,
                        "head": {"ref": "feat/row9", "sha": "d" * 40},
                        "base": {"ref": "main"},
                        "user": {"login": "octocat"},
                    }
                ],
            )
        if "/deployments" in url_str:
            return httpx.Response(200, json=[])
        if "/rest/api/3/search/jql" in url_str:
            return httpx.Response(
                200,
                json={
                    "issues": [
                        {
                            "id": "90901",
                            "key": "MANTA-909",
                            "fields": {
                                "summary": "Missed issue during Jira outage",
                                "status": {"name": "In Progress"},
                                "issuetype": {"name": "Story"},
                                "updated": jira_updated,
                                "project": {"id": "10000", "key": "MANTA"},
                            },
                        }
                    ],
                    "isLast": True,
                },
            )
        return httpx.Response(404)

    monkeypatch.setattr("app.reconciliation.service.logger.propagate", True)
    monkeypatch.setattr("app.reconciliation.service.get_tenant_db_context", _backfill_ctx)

    async def _fake_pseudonym(*_args: Any, **_kwargs: Any) -> str:
        return "pseudo-row9"

    monkeypatch.setattr("app.git.service.resolve_or_create_contributor_pseudonym", _fake_pseudonym)
    monkeypatch.setattr("app.jira.service.resolve_or_create_contributor_pseudonym", _fake_pseudonym)

    captured_raw_jobs: list[str] = []
    try:
        with caplog.at_level(logging.INFO, logger="app.reconciliation"):
            async with httpx.AsyncClient(
                transport=httpx.MockTransport(_recovered_transport_handler)
            ) as healthy_http:
                gh_res = await reconcile_github_repository(
                    tenant_id,
                    repo_id=repo_id,
                    repo_external_id=repo_ext_id,
                    repo_full_name="acme/row9-repo",
                    token="gh-token",
                    http_client=healthy_http,
                    now=datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc),
                    sleep=_record_sleep,
                    tenant_session_factory=_backfill_ctx,
                    enqueue_backfill=True,
                    redis_client=live_redis,
                )
                jira_res = await reconcile_jira(
                    tenant_id,
                    base_url="https://acme.atlassian.net",
                    email="bot@acme.io",
                    api_token="jira-token",
                    integration_id=uuid.uuid4(),
                    http_client=healthy_http,
                    now=datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc),
                    sleep=_record_sleep,
                    tenant_session_factory=_backfill_ctx,
                    enqueue_backfill=True,
                    redis_client=live_redis,
                )

            assert gh_res.prs_enqueued == 1
            assert jira_res.issues_enqueued == 1

            # Extract our tenant's `reconciliation.backfill` jobs from live Redis and dispatch them
            raw_items = await live_redis.lrange(QUEUE_DEFAULT, 0, -1)
            my_jobs: list[tuple[str, dict[str, Any]]] = []
            for raw in raw_items:
                parsed = json.loads(raw)
                if parsed.get("tenant_id") == str(tenant_id) and (
                    parsed.get("job_type") == "reconciliation.backfill"
                ):
                    captured_raw_jobs.append(raw)
                    my_jobs.append((raw, parsed))

            assert len(my_jobs) == 2

            for raw, parsed in my_jobs:
                res_msg = await dispatch_worker_job(parsed)
                assert res_msg is not None
                await live_redis.lrem(QUEUE_DEFAULT, 1, raw)
                captured_raw_jobs.remove(raw)

            # Re-dispatch once more to verify idempotency of US-50 backfill
            for _raw, parsed in my_jobs:
                await dispatch_worker_job(parsed)

        assert 909 in session_store.prs
        assert session_store.prs[909].title == "Missed PR during GitHub outage"
        assert "MANTA-909" in session_store.issues
        assert session_store.issues["MANTA-909"].title == "Missed issue during Jira outage"

        repair_logs = [rec for rec in caplog.records if "RECONCILIATION_REPAIR" in rec.getMessage()]
        assert len(repair_logs) >= 2
    finally:
        for raw in captured_raw_jobs:
            with suppress(Exception):
                await live_redis.lrem(QUEUE_DEFAULT, 1, raw)
        await live_redis.aclose()


# ==============================================================================
# Completeness Meta-Test: All 9 Failure Matrix Rows Registered & Selectable
# ==============================================================================


def test_failure_matrix_completeness_all_9_rows_registered() -> None:
    """Acceptance gate: single `pytest backend/tests/chaos` suite covers all 9 matrix rows."""
    row_numbers = [spec.row for spec in FAILURE_MATRIX_ROWS]
    assert row_numbers == list(range(1, 10))
    for spec in FAILURE_MATRIX_ROWS:
        fn = globals().get(spec.test_name)
        assert callable(fn), f"Missing chaos test callable for row {spec.row}: {spec.test_name}"
