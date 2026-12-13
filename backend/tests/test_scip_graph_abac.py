"""
TASK-408-2 (SCRUM-624 / US-55): Backend ABAC & RBAC Tests for
SCIP Call Graph Slice and Caller/Callee Lookup Endpoints.

Unlike `test_scip_indexing_and_graph.py` (which enables `bypass_project_abac`),
this suite exercises the real `require_project_scip_view` and
`project_access.assert_project_access` ABAC project-membership gates.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
import json
from types import SimpleNamespace
from typing import Any, AsyncIterator
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest

from app.auth.jwks import JWKSClient
from app.main import app
from app.refactoring.scip_codec import ScipCallEdge, ScipSymbolRecord, encode_scip_index
from app.refactoring.symbol_graph import symbol_graph_registry


class _MockJWKSServer:
    def __init__(self, jwk: dict[str, Any]) -> None:
        self._jwk = jwk

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        if request.url.path == "/certs":
            return httpx.Response(200, json={"keys": [self._jwk]})
        return httpx.Response(404)


def _mint_jwt(
    private_key: rsa.RSAPrivateKey,
    *,
    tenant_id: uuid.UUID,
    user_id: uuid.UUID,
    role: str,
) -> str:
    now = datetime.now(timezone.utc)
    payload = {
        "sub": str(user_id),
        "email": f"{role.lower()}@manta.test",
        "tenant_id": str(tenant_id),
        "roles": [role],
        "iss": "http://localhost:8080/realms/manta",
        "aud": "manta-backend",
        "iat": int(now.timestamp()),
        "exp": int((now + timedelta(minutes=15)).timestamp()),
    }
    return jwt.encode(
        payload,
        private_key,
        algorithm="RS256",
        headers={"kid": "scip-abac-key"},
    )


@pytest.mark.asyncio
async def test_scip_graph_and_callers_enforce_abac_project_membership_and_rbac(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Any,
) -> None:
    """
    Verify:
    1. DEVELOPER with project membership gets 200 OK with exact SCIP callers/callees & edges.
    2. DEVELOPER without project membership gets 403 Forbidden (ABAC denial).
    3. SCRUM_MASTER gets 403 Forbidden (RBAC denial) even if a project member.
    4. TENANT_ADMIN retains tenant-wide 200 OK access.
    """
    symbol_graph_registry.clear()
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    member_user_id = uuid.uuid4()
    outsider_user_id = uuid.uuid4()
    admin_user_id = uuid.uuid4()
    sha = "d" * 40

    sym_webhook = "scip-py manta 1.0 routes/`handleCheckoutWebhook`()."
    sym_process = "scip-py manta 1.0 services/`processPayment`()."
    sym_lock = "scip-py manta 1.0 lib/`acquireRedisLock`()."

    raw_scip = encode_scip_index(
        [
            ScipSymbolRecord(
                symbol=sym_webhook,
                display_name="handleCheckoutWebhook()",
                file_path="src/routes/webhooks.py",
                line=42,
                kind="function",
            ),
            ScipSymbolRecord(
                symbol=sym_process,
                display_name="processPayment()",
                file_path="src/services/payment.py",
                line=84,
                kind="method",
            ),
            ScipSymbolRecord(
                symbol=sym_lock,
                display_name="acquireRedisLock()",
                file_path="src/lib/redis.py",
                line=19,
                kind="function",
            ),
        ],
        [
            ScipCallEdge(caller=sym_webhook, callee=sym_process),
            ScipCallEdge(caller=sym_process, callee=sym_lock),
        ],
    )
    scip_file = tmp_path / "scip.bin"
    scip_file.write_bytes(raw_scip)
    storage_uri = str(scip_file)

    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "scip-abac-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
    idp = _MockJWKSServer(jwk)
    orig_jwks = getattr(app.state, "jwks_client", None)
    app.state.jwks_client = JWKSClient(
        jwks_url="http://mock-idp/certs",
        ttl_seconds=300.0,
        transport=httpx.MockTransport(idp.handle_request),
    )

    class _FakeScalarResult:
        def __init__(self, obj: Any) -> None:
            self._obj = obj

        def first(self) -> Any:
            return self._obj

    class _FakeDbSession:
        async def scalars(self, _stmt: Any) -> _FakeScalarResult:
            return _FakeScalarResult(
                SimpleNamespace(
                    id=project_id,
                    tenant_id=tenant_id,
                    project_id=project_id,
                    name="Core Payments",
                )
            )

    @asynccontextmanager
    async def _fake_tenant_db(_tid: uuid.UUID) -> AsyncIterator[_FakeDbSession]:
        yield _FakeDbSession()

    async def _fake_list_statuses(_db: Any, *, tenant_id: uuid.UUID, project_id: uuid.UUID):
        return [
            {
                "repository_id": repo_id,
                "project_id": project_id,
                "tenant_id": tenant_id,
                "commit_sha": sha,
                "freshness": "FRESH",
                "symbols_count": 3,
                "scip_protobuf_storage_uri": storage_uri,
            }
        ]

    async def _fake_latest_index(_db: Any, *, tenant_id: uuid.UUID, repository_id: uuid.UUID):  # noqa: ARG001
        return SimpleNamespace(
            commit_sha=sha,
            scip_protobuf_storage_uri=storage_uri,
        )

    async def _fake_is_project_member(user: Any, pid: uuid.UUID) -> bool:
        return pid == project_id and user.sub == str(member_user_id)

    async def _fake_resolve_roles(user: Any) -> set[str]:
        return {str(r).upper() for r in (user.roles or [])}

    async def _noop_audit(**_kwargs: Any) -> None:
        return None

    monkeypatch.setattr("app.refactoring.router.get_tenant_db_context", _fake_tenant_db)
    monkeypatch.setattr("app.refactoring.router.list_repository_scip_statuses", _fake_list_statuses)
    monkeypatch.setattr("app.refactoring.router.get_latest_scip_index", _fake_latest_index)
    monkeypatch.setattr("app.projects.access.is_project_member", _fake_is_project_member)
    monkeypatch.setattr("app.projects.access.resolve_caller_roles", _fake_resolve_roles)
    monkeypatch.setattr("app.auth.permissions.resolve_caller_roles", _fake_resolve_roles)
    monkeypatch.setattr("app.audit.service.persist_denied_access_audit", _noop_audit)

    member_token = _mint_jwt(
        private_key, tenant_id=tenant_id, user_id=member_user_id, role="DEVELOPER"
    )
    outsider_token = _mint_jwt(
        private_key, tenant_id=tenant_id, user_id=outsider_user_id, role="DEVELOPER"
    )
    sm_token = _mint_jwt(
        private_key, tenant_id=tenant_id, user_id=member_user_id, role="SCRUM_MASTER"
    )
    admin_token = _mint_jwt(
        private_key, tenant_id=tenant_id, user_id=admin_user_id, role="TENANT_ADMIN"
    )

    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            # 1. Project-member DEVELOPER -> 200 OK with exact SCIP callers/callees & edges
            res_graph = await client.get(
                f"/api/v1/refactoring/projects/{project_id}/scip-graph",
                params={"repository_id": str(repo_id), "root_symbol": sym_process, "depth": 1},
                headers={"Authorization": f"Bearer {member_token}"},
            )
            assert res_graph.status_code == 200, res_graph.text
            g_body = res_graph.json()
            assert {n["id"] for n in g_body["nodes"]} == {sym_webhook, sym_process, sym_lock}
            assert {(e["source"], e["target"]) for e in g_body["edges"]} == {
                (sym_webhook, sym_process),
                (sym_process, sym_lock),
            }

            res_callers = await client.get(
                f"/api/v1/refactoring/repositories/{repo_id}/scip-index/callers",
                params={"symbol": sym_process, "depth": 1},
                headers={"Authorization": f"Bearer {member_token}"},
            )
            assert res_callers.status_code == 200, res_callers.text
            c_body = res_callers.json()
            assert [c["id"] for c in c_body["callers"]] == [sym_webhook]
            assert [c["id"] for c in c_body["callees"]] == [sym_lock]

            # 2. Non-member DEVELOPER -> 403 ABAC denial on both endpoints
            for url in (
                f"/api/v1/refactoring/projects/{project_id}/scip-graph",
                f"/api/v1/refactoring/repositories/{repo_id}/scip-index/callers?symbol={sym_process}",
            ):
                denied = await client.get(
                    url,
                    headers={"Authorization": f"Bearer {outsider_token}"},
                )
                assert denied.status_code == 403, f"Expected 403 for non-member on {url}"

            # 3. SCRUM_MASTER (even as project member) -> 403 RBAC denial
            for url in (
                f"/api/v1/refactoring/projects/{project_id}/scip-graph",
                f"/api/v1/refactoring/repositories/{repo_id}/scip-index/callers?symbol={sym_process}",
            ):
                denied_sm = await client.get(
                    url,
                    headers={"Authorization": f"Bearer {sm_token}"},
                )
                assert denied_sm.status_code == 403, f"Expected 403 for SCRUM_MASTER on {url}"

            # 4. TENANT_ADMIN -> 200 OK tenant-wide
            res_admin = await client.get(
                f"/api/v1/refactoring/projects/{project_id}/scip-graph",
                headers={"Authorization": f"Bearer {admin_token}"},
            )
            assert res_admin.status_code == 200
    finally:
        app.state.jwks_client = orig_jwks
        symbol_graph_registry.clear()
