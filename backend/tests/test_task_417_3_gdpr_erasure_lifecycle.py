"""TASK-417-3 (SCRUM-657 / US-63): GDPR Full-Lifecycle Erasure Verification & RBAC/RLS.

Verifies end-to-end:
1. Full GDPR Article 17 erasure lifecycle & preview breakdown:
   - Cryptographic salt destruction in `contributor_pseudonym_salts` + KMS vault destroyer
   - Overwrite of `contributors` PII columns (`raw_name`, `raw_email`, `raw_handle`, `salt_secret`)
     with strict `"[DELETED]"` sentinel (never NULL)
   - Cascading deletion of case-insensitive matching `github_discord_mappings` and
     `github_slack_mappings` (preserving unrelated contributor mappings)
   - Unlinking contributor-scoped `metric_snapshots` (preserving DORA snapshots)
   - Vector purge (`embedding_384`/`embedding_1536` nullified, `anonymized_adrs` &
     `adr_sources` scrubbed, `adr.reembed` queued on `QUEUE_HIGH` for approved ADRs)
   - Redis stream trim (`XDEL` removing only contributor-referencing entries)
   - Immutable `audit_log` creation with zero raw PII leaked
   - Idempotent repeat call returning `ALREADY_ERASED` without re-invoking KMS
2. Non-reversibility of PR, Commit, and Deployment pseudonyms:
   - Historical `PullRequest`, `Commit`, and `Deployment` rows retain intact pseudonyms
     with zero raw PII after erasure while original HMAC salt destruction makes
     re-identification and pseudonym recomputation impossible.
3. KMS unavailability -> guaranteed `compliance.destroy_salt` retry job on `QUEUE_HIGH`
   and full recovery via `workers.worker.dispatch_worker_job` (`process_salt_destruction_job`).
4. Full 9-role RBAC enforcement (explicitly verifying HTTP 403 for `DEVELOPER` and all
   other non-`TENANT_ADMIN` roles across compliance & contributor erasure endpoints).
5. Cross-tenant RLS isolation preventing Tenant B from previewing or erasing Tenant A.
6. Identifier lookup variants (`github_handle`, `email`, `user_id`, missing/422, not found/404).
7. Optional live PostgreSQL RLS & foreign-key integrity check (`pytest.skip` when local DB
   is unavailable).
"""

from __future__ import annotations

from collections import defaultdict
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
import json
import os
import re
import time
from typing import Any, AsyncIterator
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest
from sqlalchemy import delete, pool, select, text
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.sql.dml import Delete
from sqlalchemy.sql.elements import BinaryExpression, BooleanClauseList, ColumnElement
from sqlalchemy.sql.functions import Function as SQLFunction
from sqlalchemy.sql.selectable import Select

from app.ai.reindex_service import ADR_REEMBED_JOB_TYPE
import app.audit.service as audit_service
from app.auth.jwks import JWKSClient
import app.auth.permissions as auth_permissions
from app.auth.permissions import Permission, get_permission_matrix
import app.compliance.router as compliance_router
import app.compliance.service as compliance_service
from app.compliance.service import (
    COMPLIANCE_DESTROY_SALT_JOB_TYPE,
    DELETED_SENTINEL,
    KMSUnavailableError,
)
from app.config import settings
import app.contributors.router as contributors_router
from app.contributors.service import (
    canonicalize_contributor_identity,
    compute_contributor_pseudonym,
    erase_contributor_pii,
    get_decrypted_contributor,
    resolve_or_create_contributor_pseudonym,
)
from app.db.models.models import (
    ADRSource,
    AnonymizedADR,
    AuditLog,
    Commit,
    Contributor,
    ContributorPseudonymSalt,
    Deployment,
    GithubDiscordMapping,
    GithubSlackMapping,
    MetricSnapshot,
    Project,
    PullRequest,
    Repository,
    Tenant,
    User,
    UserRole,
)
from app.db.session import get_tenant_db_context
from app.integrations.crypto import encryption_service
from app.main import app
from app.outbox.relay import build_stream_key
from workers.worker import QUEUE_HIGH, WorkerSettings, dispatch_worker_job

ALL_CANONICAL_ROLES: tuple[str, ...] = (
    "DEVELOPER",
    "SCRUM_MASTER",
    "PROJECT_MANAGER",
    "SOLUTION_ARCHITECT",
    "DELIVERY_DIRECTOR",
    "TOP_MANAGEMENT",
    "TENANT_ADMIN",
    "QA_ENGINEER",
    "DEVOPS_ENGINEER",
)
NON_ADMIN_ROLES: tuple[str, ...] = tuple(r for r in ALL_CANONICAL_ROLES if r != "TENANT_ADMIN")


class _FakeComplianceRedis:
    """In-memory Redis double implementing list queues and stream XRANGE/XDEL."""

    def __init__(self) -> None:
        self.lists: dict[str, list[str]] = defaultdict(list)
        self.streams: dict[str, list[tuple[str, dict[str, str]]]] = defaultdict(list)

    async def rpush(self, key: str, value: str) -> int:
        self.lists[key].append(value)
        return len(self.lists[key])

    async def scan_iter(self, match: str = "*"):
        prefix = match.rstrip("*")
        for k in list(self.streams.keys()):
            if k.startswith(prefix):
                yield k

    async def xrange(self, key: str, _min: str, _max: str) -> list[tuple[str, dict[str, str]]]:
        return list(self.streams.get(key, []))

    async def xdel(self, key: str, *entry_ids: str) -> int:
        before = len(self.streams.get(key, []))
        id_set = set(entry_ids)
        self.streams[key] = [e for e in self.streams.get(key, []) if e[0] not in id_set]
        return before - len(self.streams[key])

    async def aclose(self) -> None:
        return None


class _ScalarCollection:
    def __init__(self, items: list[Any]) -> None:
        self._items = items

    def all(self) -> list[Any]:
        return list(self._items)


class _ExecuteResult:
    def __init__(self, rows: list[Any], *, rowcount: int = 0) -> None:
        self._rows = rows
        self.rowcount = rowcount

    def all(self) -> list[Any]:
        return list(self._rows)

    def first(self) -> Any | None:
        return self._rows[0] if self._rows else None

    def scalar_one_or_none(self) -> Any | None:
        first = self.first()
        if isinstance(first, tuple):
            return first[0]
        return first

    def scalars(self) -> _ScalarCollection:
        return _ScalarCollection([r[0] if isinstance(r, tuple) else r for r in self._rows])


def _unwrap_literal(node: Any) -> Any:
    type_name = type(node).__name__
    if type_name == "False_":
        return False
    if type_name == "True_":
        return True
    if type_name == "Null":
        return None
    if hasattr(node, "value") and not isinstance(node, ColumnElement):
        return node.value
    if type_name == "BindParameter":
        return node.value
    if hasattr(node, "element") and type_name in {"Grouping", "Cast"}:
        return _unwrap_literal(node.element)
    return getattr(node, "value", node)


def _eval_operand(row: Any, node: Any) -> Any:
    if isinstance(node, SQLFunction):
        fn_name = (node.name or "").lower()
        args = list(node.clauses)
        val = _eval_operand(row, args[0]) if args else None
        if fn_name == "lower":
            return val.lower() if isinstance(val, str) else val
        return val
    if hasattr(node, "table") and hasattr(node, "key") and isinstance(node, ColumnElement):
        return getattr(row, node.key, None)
    return _unwrap_literal(node)


def _eval_clause(row: Any, clause: Any) -> bool:
    if isinstance(clause, BooleanClauseList):
        op_name = getattr(clause.operator, "__name__", "").lower()
        if "or" in op_name:
            return any(_eval_clause(row, sub) for sub in clause.clauses)
        return all(_eval_clause(row, sub) for sub in clause.clauses)

    if isinstance(clause, BinaryExpression):
        lhs = _eval_operand(row, clause.left)
        rhs = _eval_operand(row, clause.right)
        op_name = getattr(clause.operator, "__name__", str(clause.operator)).lower()

        if op_name == "eq":
            return lhs == rhs
        if op_name == "ne":
            return lhs != rhs
        if op_name == "is_":
            return lhs is rhs
        if op_name == "is_not":
            return lhs is not rhs
        if op_name == "in_op":
            return lhs in rhs if rhs is not None else False
        if "ilike" in op_name or "like" in op_name:
            if lhs is None or rhs is None:
                return False
            escape_char = (
                (clause.modifiers or {}).get("escape") if hasattr(clause, "modifiers") else None
            )
            parts: list[str] = []
            raw_pat = str(rhs)
            idx = 0
            while idx < len(raw_pat):
                ch = raw_pat[idx]
                if escape_char and ch == escape_char and idx + 1 < len(raw_pat):
                    parts.append(re.escape(raw_pat[idx + 1]))
                    idx += 2
                    continue
                if ch == "%":
                    parts.append(".*")
                elif ch == "_":
                    parts.append(".")
                else:
                    parts.append(re.escape(ch))
                idx += 1
            flags = (re.IGNORECASE | re.DOTALL) if "ilike" in op_name else re.DOTALL
            return re.match("^" + "".join(parts) + "$", str(lhs), flags) is not None

    raise NotImplementedError(f"Unsupported WHERE expression: {type(clause)} ({clause!r})")


class _InMemoryComplianceStore:
    """Tenant-RLS-isolated in-memory store for GDPR compliance verification."""

    def __init__(self) -> None:
        self.tenants: dict[uuid.UUID, Tenant] = {}
        self.users: dict[uuid.UUID, User] = {}
        self.user_roles: list[UserRole] = []
        self.projects: dict[uuid.UUID, Project] = {}
        self.repositories: dict[uuid.UUID, Repository] = {}
        self.contributors: dict[tuple[uuid.UUID, str], Contributor] = {}
        self.salts: dict[tuple[uuid.UUID, uuid.UUID], ContributorPseudonymSalt] = {}
        self.discord_mappings: list[GithubDiscordMapping] = []
        self.slack_mappings: list[GithubSlackMapping] = []
        self.metric_snapshots: list[MetricSnapshot] = []
        self.anonymized_adrs: list[AnonymizedADR] = []
        self.adr_sources: list[ADRSource] = []
        self.pull_requests: list[PullRequest] = []
        self.commits: list[Commit] = []
        self.deployments: list[Deployment] = []
        self.audit_logs: list[AuditLog] = []
        self.denied_audits: list[dict[str, Any]] = []

    def table_for_model(self, model: Any) -> list[Any]:
        mapping: dict[Any, list[Any]] = {
            Tenant: list(self.tenants.values()),
            User: list(self.users.values()),
            UserRole: self.user_roles,
            Project: list(self.projects.values()),
            Repository: list(self.repositories.values()),
            Contributor: list(self.contributors.values()),
            ContributorPseudonymSalt: list(self.salts.values()),
            GithubDiscordMapping: self.discord_mappings,
            GithubSlackMapping: self.slack_mappings,
            MetricSnapshot: self.metric_snapshots,
            AnonymizedADR: self.anonymized_adrs,
            ADRSource: self.adr_sources,
            PullRequest: self.pull_requests,
            Commit: self.commits,
            Deployment: self.deployments,
            AuditLog: self.audit_logs,
        }
        return mapping[model]

    def session_factory(self):
        store = self

        @asynccontextmanager
        async def _ctx(tenant_id: uuid.UUID) -> AsyncIterator[_InMemoryTenantSession]:
            yield _InMemoryTenantSession(store, tenant_id)

        return _ctx


class _NestedTx:
    async def __aenter__(self) -> "_NestedTx":
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> bool:
        return False


class _InMemoryTenantSession:
    """AsyncSession double enforcing `tenant_id` isolation on every read/write/delete."""

    def __init__(self, store: _InMemoryComplianceStore, tenant_id: uuid.UUID) -> None:
        self.store = store
        self.tenant_id = tenant_id

    def begin_nested(self) -> _NestedTx:
        return _NestedTx()

    def add(self, obj: Any) -> None:
        now = datetime.now(timezone.utc)
        if hasattr(obj, "created_at") and getattr(obj, "created_at", None) is None:
            obj.created_at = now
        if hasattr(obj, "updated_at") and getattr(obj, "updated_at", None) is None:
            obj.updated_at = now
        if hasattr(obj, "id") and getattr(obj, "id", None) is None:
            obj.id = uuid.uuid4()

        if isinstance(obj, Tenant):
            self.store.tenants[obj.id] = obj
        elif isinstance(obj, User):
            self.store.users[obj.id] = obj
        elif isinstance(obj, UserRole):
            self.store.user_roles.append(obj)
        elif isinstance(obj, Project):
            self.store.projects[obj.id] = obj
        elif isinstance(obj, Repository):
            self.store.repositories[obj.id] = obj
        elif isinstance(obj, Contributor):
            self.store.contributors[(obj.tenant_id, obj.pseudonym_id)] = obj
        elif isinstance(obj, ContributorPseudonymSalt):
            self.store.salts[(obj.tenant_id, obj.user_id)] = obj
        elif isinstance(obj, GithubDiscordMapping):
            self.store.discord_mappings.append(obj)
        elif isinstance(obj, GithubSlackMapping):
            self.store.slack_mappings.append(obj)
        elif isinstance(obj, MetricSnapshot):
            self.store.metric_snapshots.append(obj)
        elif isinstance(obj, AnonymizedADR):
            self.store.anonymized_adrs.append(obj)
        elif isinstance(obj, ADRSource):
            self.store.adr_sources.append(obj)
        elif isinstance(obj, PullRequest):
            self.store.pull_requests.append(obj)
        elif isinstance(obj, Commit):
            self.store.commits.append(obj)
        elif isinstance(obj, Deployment):
            self.store.deployments.append(obj)
        elif isinstance(obj, AuditLog):
            self.store.audit_logs.append(obj)
        else:
            raise NotImplementedError(f"Unsupported model added to session: {type(obj)}")

    async def flush(self) -> None:
        return None

    async def commit(self) -> None:
        return None

    async def rollback(self) -> None:
        return None

    async def scalar(self, stmt: Select[Any]) -> Any:
        res = await self.execute(stmt)
        return res.scalar_one_or_none()

    async def scalars(self, stmt: Select[Any]) -> _ScalarCollection:
        res = await self.execute(stmt)
        return res.scalars()

    async def execute(self, stmt: Any) -> _ExecuteResult:
        if isinstance(stmt, Delete):
            return self._exec_delete(stmt)
        if isinstance(stmt, Select):
            return self._exec_select(stmt)
        raise NotImplementedError(f"Unsupported statement: {type(stmt)}")

    def _row_belongs_to_tenant(self, row: Any) -> bool:
        if isinstance(row, Tenant):
            return row.id == self.tenant_id
        return getattr(row, "tenant_id", None) == self.tenant_id

    def _exec_delete(self, stmt: Delete) -> _ExecuteResult:
        table_name = stmt.table.name
        criteria = tuple(stmt._where_criteria)
        target_lists: dict[str, list[Any]] = {
            "github_discord_mappings": self.store.discord_mappings,
            "github_slack_mappings": self.store.slack_mappings,
            "metric_snapshots": self.store.metric_snapshots,
        }
        if table_name not in target_lists:
            raise NotImplementedError(f"Unsupported DELETE table: {table_name}")

        rows = target_lists[table_name]
        kept: list[Any] = []
        deleted_count = 0
        for row in rows:
            if self._row_belongs_to_tenant(row) and all(_eval_clause(row, c) for c in criteria):
                deleted_count += 1
            else:
                kept.append(row)
        rows[:] = kept
        return _ExecuteResult([], rowcount=deleted_count)

    def _exec_select(self, stmt: Select[Any]) -> _ExecuteResult:
        criteria = tuple(stmt._where_criteria)
        descs = stmt.column_descriptions
        entities = [d.get("entity") for d in descs]
        names = [d.get("name") for d in descs]

        # Special-case resolve_caller_roles join query: select(User.role, User.is_active, UserRole.role_id)
        if (
            len(descs) == 3
            and entities == [User, User, UserRole]
            and names == ["role", "is_active", "role_id"]
        ):
            matched_rows: list[tuple[Any, Any, Any]] = []
            for user in self.store.users.values():
                if not self._row_belongs_to_tenant(user):
                    continue
                if criteria and not all(_eval_clause(user, c) for c in criteria):
                    continue
                role_rows = [
                    ur.role_id
                    for ur in self.store.user_roles
                    if ur.tenant_id == self.tenant_id and ur.user_id == user.id
                ]
                if role_rows:
                    for rid in role_rows:
                        matched_rows.append((user.role, user.is_active, rid))
                else:
                    matched_rows.append((user.role, user.is_active, None))
            return _ExecuteResult(matched_rows)

        # COUNT(*) queries from preview_erasure_scope
        if any(d.get("name") == "count" for d in descs):
            from_table = stmt._raw_columns[0]
            model_map: dict[str, Any] = {
                "contributor_pseudonym_salts": ContributorPseudonymSalt,
                "github_discord_mappings": GithubDiscordMapping,
                "github_slack_mappings": GithubSlackMapping,
                "metric_snapshots": MetricSnapshot,
            }
            # Resolve model via stmt.get_final_froms()
            froms = stmt.get_final_froms()
            if not froms:
                raise NotImplementedError(f"COUNT query missing froms: {from_table}")
            tname = froms[0].name
            model = model_map[tname]
            count = sum(
                1
                for row in self.store.table_for_model(model)
                if self._row_belongs_to_tenant(row) and all(_eval_clause(row, c) for c in criteria)
            )
            return _ExecuteResult([(count,)])

        # Single-column projections (e.g., User.id, Contributor.pseudonym_id, ContributorPseudonymSalt.user_id)
        if (
            len(descs) == 1
            and entities[0] is not None
            and names[0] is not None
            and names[0] != entities[0].__name__
            and hasattr(entities[0], names[0])
        ):
            model = entities[0]
            col_name = names[0]
            matched = [
                row
                for row in self.store.table_for_model(model)
                if self._row_belongs_to_tenant(row) and all(_eval_clause(row, c) for c in criteria)
            ]
            if col_name == "pseudonym_id" and model is Contributor:
                matched.sort(key=lambda r: r.created_at, reverse=True)
            projected = [(getattr(r, col_name),) for r in matched]
            if stmt._limit_clause is not None:
                lim = _unwrap_literal(stmt._limit_clause)
                if isinstance(lim, int):
                    projected = projected[:lim]
            return _ExecuteResult(projected)

        # Full ORM entity queries
        if len(entities) == 1 and entities[0] is not None:
            model = entities[0]
            matched = [
                row
                for row in self.store.table_for_model(model)
                if self._row_belongs_to_tenant(row) and all(_eval_clause(row, c) for c in criteria)
            ]
            if stmt._limit_clause is not None:
                lim = _unwrap_literal(stmt._limit_clause)
                if isinstance(lim, int):
                    matched = matched[:lim]
            return _ExecuteResult(matched)

        raise NotImplementedError(f"Unsupported SELECT descs={descs}")


@dataclass
class _KMSCallRecorder:
    calls: list[dict[str, Any]] = field(default_factory=list)
    should_fail: bool = False

    async def __call__(
        self,
        *,
        tenant_id: uuid.UUID,
        user_id: uuid.UUID | None,
        salt_vault_ref: str,
    ) -> bool:
        self.calls.append(
            {
                "tenant_id": tenant_id,
                "user_id": user_id,
                "salt_vault_ref": salt_vault_ref,
            }
        )
        if self.should_fail:
            raise KMSUnavailableError("Vault KMS sealed")
        return True


def _setup_mock_jwks() -> tuple[rsa.RSAPrivateKey, JWKSClient]:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "t417-3-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
    return (
        private_key,
        JWKSClient(
            jwks_url="http://mock-idp/certs",
            ttl_seconds=300.0,
            transport=httpx.MockTransport(
                lambda req: httpx.Response(200, json={"keys": [jwk]}, request=req)
            ),
        ),
    )


def _mint_jwt(
    private_key: rsa.RSAPrivateKey,
    *,
    tenant_id: uuid.UUID,
    user_id: uuid.UUID,
    role: str,
    email: str | None = None,
) -> str:
    now = int(time.time())
    return jwt.encode(
        {
            "sub": f"sub-{user_id.hex}",
            "email": email or f"u-{user_id.hex[:8]}@manta.local",
            "tenant_id": str(tenant_id),
            "aud": settings.OIDC_AUDIENCE,
            "iss": f"{settings.KEYCLOAK_URL}/realms/{settings.KEYCLOAK_REALM}",
            "exp": now + 3600,
            "realm_access": {"roles": [role]},
        },
        private_key,
        algorithm="RS256",
        headers={"kid": "t417-3-key", "alg": "RS256"},
    )


def _patch_runtime(
    monkeypatch: pytest.MonkeyPatch,
    store: _InMemoryComplianceStore,
    fake_redis: _FakeComplianceRedis,
    kms_recorder: _KMSCallRecorder,
    jwks_client: JWKSClient,
) -> None:
    factory = store.session_factory()
    monkeypatch.setattr(compliance_router, "get_tenant_db_context", factory)
    monkeypatch.setattr(compliance_service, "get_tenant_db_context", factory)
    monkeypatch.setattr(contributors_router, "get_tenant_db_context", factory)
    monkeypatch.setattr(auth_permissions, "get_tenant_db_context", factory)
    monkeypatch.setattr(audit_service, "get_tenant_db_context", factory)
    monkeypatch.setattr(compliance_service, "get_outbox_redis", lambda: fake_redis)

    async def _record_denied(**kwargs: Any) -> None:
        store.denied_audits.append(kwargs)

    monkeypatch.setattr(audit_service, "persist_denied_access_audit", _record_denied)
    monkeypatch.setattr(app.state, "jwks_client", jwks_client, raising=False)
    monkeypatch.setattr(app.state, "kms_destroyer", kms_recorder, raising=False)
    monkeypatch.setattr(app.state, "compliance_redis", fake_redis, raising=False)


def _seed_tenant_environment(
    store: _InMemoryComplianceStore,
    fake_redis: _FakeComplianceRedis,
    *,
    tenant_id: uuid.UUID,
    admin_id: uuid.UUID,
    contrib_user_id: uuid.UUID,
    handle: str = "alicedev",
    email: str = "alice.vance@acme.io",
    full_name: str = "Alice Vance",
    external_actor_id: str = "884422",
) -> dict[str, Any]:
    now = datetime.now(timezone.utc)
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    approved_adr_id = uuid.uuid4()
    unrelated_adr_id = uuid.uuid4()

    tenant = Tenant(
        id=tenant_id,
        name=f"Acme {tenant_id.hex[:6]}",
        slug=f"acme-{tenant_id.hex[:6]}",
        ai_processing_mode="local_only",
    )
    admin_user = User(
        id=admin_id,
        tenant_id=tenant_id,
        email=f"admin-{tenant_id.hex[:6]}@acme.io",
        full_name="Tenant Admin",
        google_sub=f"sub-{admin_id.hex}",
        github_handle="tenant-admin",
        role="TENANT_ADMIN",
        is_active=True,
    )
    contrib_user = User(
        id=contrib_user_id,
        tenant_id=tenant_id,
        email=email,
        full_name=full_name,
        google_sub=f"sub-{contrib_user_id.hex}",
        github_handle=handle,
        role="DEVELOPER",
        is_active=True,
    )
    project = Project(
        id=project_id,
        tenant_id=tenant_id,
        name="Core Platform",
        slug=f"core-{tenant_id.hex[:6]}",
    )
    repo = Repository(
        id=repo_id,
        tenant_id=tenant_id,
        project_id=project_id,
        external_repo_id=int(tenant_id.int % 1_000_000_000),
        full_name="acme/core-platform",
    )

    canonical = canonicalize_contributor_identity("github", external_actor_id, email)
    raw_salt = os.urandom(32)
    pseudonym_id = compute_contributor_pseudonym(raw_salt, canonical)

    contributor = Contributor(
        pseudonym_id=pseudonym_id,
        tenant_id=tenant_id,
        provider="github",
        external_actor_id=external_actor_id,
        raw_name=encryption_service.encrypt(full_name),
        raw_email=encryption_service.encrypt(email),
        raw_handle=handle,
        salt_secret=encryption_service.encrypt(raw_salt.hex()),
        is_erased=False,
        created_at=now,
        updated_at=now,
    )
    salt_vault_ref = f"vault://kms/manta/salts/{tenant_id.hex[:8]}/{contrib_user_id.hex[:8]}"
    salt_row = ContributorPseudonymSalt(
        tenant_id=tenant_id,
        user_id=contrib_user_id,
        salt_vault_ref=salt_vault_ref,
        pseudonym_hash=pseudonym_id,
        is_erased=False,
    )

    # Mappings: target (mixed-case) + unrelated teammate
    discord_target = GithubDiscordMapping(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        github_login="AliceDev",
        discord_user_id="100200300400",
    )
    discord_other = GithubDiscordMapping(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        github_login="bobdev",
        discord_user_id="500600700800",
    )
    slack_target = GithubSlackMapping(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        github_login="ALICEDEV",
        slack_user_id="U01ALICE",
    )
    slack_other = GithubSlackMapping(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        github_login="bobdev",
        slack_user_id="U02BOB",
    )

    # Metric snapshots: 2 referencing contributor, 1 aggregate DORA metric
    snap_pseudo = MetricSnapshot(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        project_id=project_id,
        metric=f"contributor:{pseudonym_id}:pr_throughput",
        granularity="daily",
        period_start=now,
        value=4.0,
    )
    snap_handle = MetricSnapshot(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        project_id=project_id,
        metric=f"review_turnaround:{handle}",
        granularity="weekly",
        period_start=now,
        value=12.5,
    )
    snap_dora = MetricSnapshot(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        project_id=project_id,
        metric="dora.deployment_frequency",
        granularity="daily",
        period_start=now,
        value=7.0,
    )

    # ADRs & ADR sources: 1 containing contributor PII, 1 clean
    adr_with_pii = AnonymizedADR(
        id=approved_adr_id,
        tenant_id=tenant_id,
        project_id=project_id,
        title=f"Event-Driven Payment Retry designed by {full_name}",
        decision_summary=f"Coordinated with @{handle} ({email}) for rollout.",
        architecture_pattern="Outbox Pattern",
        visibility="TENANT_PRIVATE",
        status="approved",
        sanitization_verified=True,
        embedding_384=[0.11] * 384,
        embedding_1536=[0.22] * 1536,
    )
    adr_clean = AnonymizedADR(
        id=unrelated_adr_id,
        tenant_id=tenant_id,
        project_id=project_id,
        title="Stateless JWT Edge Validation",
        decision_summary="Standardize JWKS caching across gateways.",
        architecture_pattern="Zero Trust Edge",
        visibility="TENANT_PRIVATE",
        status="approved",
        sanitization_verified=True,
        embedding_384=[0.33] * 384,
        embedding_1536=[0.44] * 1536,
    )
    src_with_pii = ADRSource(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        project_id=project_id,
        repository_id=repo_id,
        adr_id=approved_adr_id,
        file_path="docs/adr/0014-payment-retry.md",
        commit_sha="a" * 40,
        raw_markdown=f"# Payment Retry\nAuthor: {full_name} <{email}> (@{handle})\n",
        content_hash="1" * 64,
    )
    src_clean = ADRSource(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        project_id=project_id,
        repository_id=repo_id,
        adr_id=unrelated_adr_id,
        file_path="docs/adr/0015-jwt-edge.md",
        commit_sha="b" * 40,
        raw_markdown="# JWT Edge Validation\nApproved by Architecture Board.\n",
        content_hash="2" * 64,
    )

    # Historical PR, Commit, Deployment tied via pseudonym_id (zero raw PII)
    pr_row = PullRequest(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        project_id=project_id,
        repository_id=repo_id,
        author_pseudonym_id=pseudonym_id,
        external_pr_number=417,
        title="feat: partition compliance events",
        state="merged",
        head_branch="feat/compliance-events",
        base_branch="main",
        head_sha="d" * 40,
        created_in_git_at=now,
    )
    commit_row = Commit(
        sha="e" * 40,
        tenant_id=tenant_id,
        repository_id=repo_id,
        author_pseudonym_id=pseudonym_id,
        committer_pseudonym_id=pseudonym_id,
        lines_added=120,
        lines_deleted=14,
        authored_at=now,
        committed_at=now,
        parent_shas=["c" * 40],
        pull_request_id=pr_row.id,
    )
    deployment_row = Deployment(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        project_id=project_id,
        repository_id=repo_id,
        actor_pseudonym_id=pseudonym_id,
        external_deployment_id="dep-9910",
        environment="production",
        commit_sha="e" * 40,
        status="SUCCESS",
        deployed_at=now,
    )

    store.tenants[tenant_id] = tenant
    store.users[admin_id] = admin_user
    store.users[contrib_user_id] = contrib_user
    store.projects[project_id] = project
    store.repositories[repo_id] = repo
    store.contributors[(tenant_id, pseudonym_id)] = contributor
    store.salts[(tenant_id, contrib_user_id)] = salt_row
    store.discord_mappings.extend([discord_target, discord_other])
    store.slack_mappings.extend([slack_target, slack_other])
    store.metric_snapshots.extend([snap_pseudo, snap_handle, snap_dora])
    store.anonymized_adrs.extend([adr_with_pii, adr_clean])
    store.adr_sources.extend([src_with_pii, src_clean])
    store.pull_requests.append(pr_row)
    store.commits.append(commit_row)
    store.deployments.append(deployment_row)

    # Redis streams with contributor PII + unrelated entries
    outbox_stream = build_stream_key(tenant_id)
    events_stream = f"manta:events:{tenant_id}"
    fake_redis.streams[outbox_stream] = [
        ("1700001-0", {"payload": json.dumps({"author": handle, "pseudonym_id": pseudonym_id})}),
        ("1700002-0", {"payload": json.dumps({"author": "bobdev", "event": "pr.opened"})}),
    ]
    fake_redis.streams[events_stream] = [
        ("1700003-0", {"email": email, "name": full_name}),
        ("1700004-0", {"email": "bob.other@acme.io", "event": "deploy.succeeded"}),
    ]

    return {
        "tenant_id": tenant_id,
        "admin_id": admin_id,
        "contrib_user_id": contrib_user_id,
        "project_id": project_id,
        "repo_id": repo_id,
        "pseudonym_id": pseudonym_id,
        "raw_salt": raw_salt,
        "canonical_identity": canonical,
        "salt_vault_ref": salt_vault_ref,
        "approved_adr_id": approved_adr_id,
        "unrelated_adr_id": unrelated_adr_id,
        "outbox_stream": outbox_stream,
        "events_stream": events_stream,
        "handle": handle,
        "email": email,
        "full_name": full_name,
        "external_actor_id": external_actor_id,
    }


def _get_admin_url() -> str:
    admin_url = settings.MIGRATION_DATABASE_URL or os.getenv("MIGRATION_DATABASE_URL")
    if admin_url:
        return admin_url
    admin_user = os.getenv("POSTGRES_USER", "manta_user")
    admin_pass = os.getenv("POSTGRES_PASSWORD", "manta_password")
    return re.sub(r"://[^@]+@", f"://{admin_user}:{admin_pass}@", settings.DATABASE_URL)


# ---------------------------------------------------------------------------
# 1. Full GDPR Article 17 Lifecycle, Preview, Cascading Purge & Idempotency
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_full_gdpr_erasure_lifecycle_and_cascading_purge(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify full GDPR erasure cascade, salt destruction, [DELETED], mappings, vectors, Redis & audit."""
    store = _InMemoryComplianceStore()
    fake_redis = _FakeComplianceRedis()
    kms_recorder = _KMSCallRecorder()
    private_key, jwks_client = _setup_mock_jwks()

    tenant_a = uuid.uuid4()
    admin_a = uuid.uuid4()
    contrib_user_id = uuid.uuid4()
    seeded = _seed_tenant_environment(
        store, fake_redis, tenant_id=tenant_a, admin_id=admin_a, contrib_user_id=contrib_user_id
    )
    _patch_runtime(monkeypatch, store, fake_redis, kms_recorder, jwks_client)

    admin_token = _mint_jwt(private_key, tenant_id=tenant_a, user_id=admin_a, role="TENANT_ADMIN")
    headers = {"Authorization": f"Bearer {admin_token}"}
    pid = seeded["pseudonym_id"]

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        # 1a. Preview endpoint estimates exact cascading scope before erasure
        preview_resp = await client.get(
            f"/api/v1/compliance/erasure-preview/{pid}",
            headers=headers,
        )
        assert preview_resp.status_code == 200
        preview_body = preview_resp.json()
        assert preview_body["pseudonym_id"] == pid
        assert preview_body["breakdown"] == {
            "contributor": 1,
            "salts": 1,
            "discord_mappings": 1,
            "slack_mappings": 1,
            "metric_snapshots": 2,
            "anonymized_adrs": 1,
            "adr_sources": 1,
        }
        assert preview_body["estimated_records"] == 8

        # 1b. Execute full GDPR Article 17 anonymization
        erase_resp = await client.post(
            "/api/v1/compliance/anonymize-contributor",
            headers=headers,
            json={"pseudonym_id": pid, "reason": "GDPR Art 17 Ticket #417"},
        )
        assert erase_resp.status_code == 200
        body = erase_resp.json()

        assert body["pseudonym_id"] == pid
        assert body["tenant_id"] == str(tenant_a)
        assert body["status"] == "ERASED"
        assert body["salt_destroyed"] is True
        assert body["salt_destruction_queued"] is False
        assert body["postgres_pii_overwritten"] is True
        assert body["discord_mappings_scrubbed"] == 1
        assert body["slack_mappings_scrubbed"] == 1
        assert body["metric_snapshots_unlinked"] == 2
        assert body["vectors_purged"] == 1
        assert body["reembed_jobs_queued"] == 1
        assert body["redis_entries_trimmed"] == 2
        assert body["audit_log_id"] is not None

        # 1c. Verify KMS destruction and salt table sentinel
        assert len(kms_recorder.calls) == 1
        assert kms_recorder.calls[0]["salt_vault_ref"] == seeded["salt_vault_ref"]
        assert kms_recorder.calls[0]["tenant_id"] == tenant_a

        salt_row = store.salts[(tenant_a, contrib_user_id)]
        assert salt_row.is_erased is True
        assert salt_row.erased_at is not None
        assert salt_row.salt_vault_ref == DELETED_SENTINEL

        # 1d. Verify PostgreSQL contributor PII columns overwritten with "[DELETED]" (never None)
        contrib_row = store.contributors[(tenant_a, pid)]
        assert contrib_row.is_erased is True
        assert contrib_row.erased_at is not None
        assert contrib_row.raw_name == DELETED_SENTINEL
        assert contrib_row.raw_email == DELETED_SENTINEL
        assert contrib_row.raw_handle == DELETED_SENTINEL
        assert contrib_row.salt_secret == DELETED_SENTINEL

        async with compliance_service.get_tenant_db_context(tenant_a) as session:
            decrypted = await get_decrypted_contributor(session, tenant_a, pid)
        assert decrypted is not None
        assert decrypted["is_erased"] is True
        assert decrypted["raw_name"] == DELETED_SENTINEL
        assert decrypted["raw_email"] == DELETED_SENTINEL
        assert decrypted["raw_handle"] == DELETED_SENTINEL

        # 1e. Verify Discord & Slack mappings cascaded (target deleted, unrelated preserved)
        assert [m.github_login for m in store.discord_mappings] == ["bobdev"]
        assert [m.github_login for m in store.slack_mappings] == ["bobdev"]

        # 1f. Verify metric_snapshots unlinked (contributor metrics removed, DORA preserved)
        assert [s.metric for s in store.metric_snapshots] == ["dora.deployment_frequency"]

        # 1g. Verify vector purge & ADR scrubbing + re-embed queue
        affected_adr = next(a for a in store.anonymized_adrs if a.id == seeded["approved_adr_id"])
        untouched_adr = next(a for a in store.anonymized_adrs if a.id == seeded["unrelated_adr_id"])
        assert affected_adr.embedding_384 is None
        assert affected_adr.embedding_1536 is None
        assert seeded["full_name"] not in affected_adr.title
        assert seeded["handle"] not in (affected_adr.decision_summary or "")
        assert seeded["email"] not in (affected_adr.decision_summary or "")
        assert DELETED_SENTINEL in affected_adr.title
        assert DELETED_SENTINEL in (affected_adr.decision_summary or "")

        assert untouched_adr.embedding_384 is not None
        assert untouched_adr.embedding_1536 is not None

        affected_src = next(s for s in store.adr_sources if s.adr_id == seeded["approved_adr_id"])
        clean_src = next(s for s in store.adr_sources if s.adr_id == seeded["unrelated_adr_id"])
        assert seeded["full_name"] not in affected_src.raw_markdown
        assert seeded["email"] not in affected_src.raw_markdown
        assert DELETED_SENTINEL in affected_src.raw_markdown
        assert "Architecture Board" in clean_src.raw_markdown

        reembed_jobs = [json.loads(raw) for raw in fake_redis.lists[QUEUE_HIGH]]
        assert any(
            job.get("job_type") == ADR_REEMBED_JOB_TYPE
            and job.get("payload", {}).get("adr_id") == str(seeded["approved_adr_id"])
            for job in reembed_jobs
        )

        # 1h. Verify Redis stream trimming removed only contributor entries
        assert [eid for eid, _ in fake_redis.streams[seeded["outbox_stream"]]] == ["1700002-0"]
        assert [eid for eid, _ in fake_redis.streams[seeded["events_stream"]]] == ["1700004-0"]

        # 1i. Verify immutable AuditLog entry records erasure & post-commit counts without raw PII
        assert len(store.audit_logs) == 1
        audit_entry = store.audit_logs[0]
        assert audit_entry.action == "compliance.contributor.anonymized"
        assert audit_entry.entity_type == "contributor"
        assert audit_entry.entity_id == pid
        assert audit_entry.payload_after["redis_entries_trimmed"] == body["redis_entries_trimmed"]
        assert audit_entry.payload_after["reembed_jobs_queued"] == body["reembed_jobs_queued"]
        assert audit_entry.payload_after["salt_destruction_queued"] is False
        serialized_audit = json.dumps(
            {"before": audit_entry.payload_before, "after": audit_entry.payload_after}
        )
        assert seeded["full_name"] not in serialized_audit
        assert seeded["email"] not in serialized_audit
        assert seeded["handle"] not in serialized_audit

        # 1j. Post-erasure preview reports 0 affected records
        post_preview = await client.get(
            f"/api/v1/compliance/erasure-preview/{pid}",
            headers=headers,
        )
        assert post_preview.status_code == 200
        assert post_preview.json()["estimated_records"] == 0

        # 1k. Second erasure call is idempotent (ALREADY_ERASED) without touching KMS
        repeat_resp = await client.post(
            "/api/v1/compliance/anonymize-contributor",
            headers=headers,
            json={"pseudonym_id": pid},
        )
        assert repeat_resp.status_code == 200
        assert repeat_resp.json()["status"] == "ALREADY_ERASED"
        assert len(kms_recorder.calls) == 1


# ---------------------------------------------------------------------------
# 2. Non-Reversibility of PR / Commit / Deployment Pseudonyms
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_pr_commit_deployment_pseudonym_non_reversibility(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Verify PR/commit/deployment pseudonyms remain valid FK/metric IDs yet are non-reversible."""
    store = _InMemoryComplianceStore()
    fake_redis = _FakeComplianceRedis()
    kms_recorder = _KMSCallRecorder()
    private_key, jwks_client = _setup_mock_jwks()

    tenant_a = uuid.uuid4()
    admin_a = uuid.uuid4()
    contrib_user_id = uuid.uuid4()
    seeded = _seed_tenant_environment(
        store, fake_redis, tenant_id=tenant_a, admin_id=admin_a, contrib_user_id=contrib_user_id
    )
    _patch_runtime(monkeypatch, store, fake_redis, kms_recorder, jwks_client)

    admin_token = _mint_jwt(private_key, tenant_id=tenant_a, user_id=admin_a, role="TENANT_ADMIN")
    pid = seeded["pseudonym_id"]
    canonical = seeded["canonical_identity"]

    # Sanity check before erasure: historical salt reproduces the pseudonym
    assert compute_contributor_pseudonym(seeded["raw_salt"], canonical) == pid

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(
            "/api/v1/compliance/anonymize-contributor",
            headers={"Authorization": f"Bearer {admin_token}"},
            json={"pseudonym_id": pid, "reason": "Verify pseudonym non-reversibility"},
        )
        assert resp.status_code == 200
        assert resp.json()["status"] == "ERASED"

    # 1. Historical PR, Commit, Deployment still retain pseudonyms for DORA analytics, with no PII
    assert len(store.pull_requests) == 1
    assert store.pull_requests[0].author_pseudonym_id == pid
    assert len(store.commits) == 1
    assert store.commits[0].author_pseudonym_id == pid
    assert store.commits[0].committer_pseudonym_id == pid
    assert len(store.deployments) == 1
    assert store.deployments[0].actor_pseudonym_id == pid

    for record_repr in (
        repr(store.pull_requests[0].__dict__),
        repr(store.commits[0].__dict__),
        repr(store.deployments[0].__dict__),
    ):
        assert seeded["email"] not in record_repr
        assert seeded["full_name"] not in record_repr
        assert seeded["handle"] not in record_repr

    # 2. Salt in PostgreSQL and KMS is permanently destroyed; pseudonym cannot be derived again
    erased_contrib = store.contributors[(tenant_a, pid)]
    erased_salt = store.salts[(tenant_a, contrib_user_id)]
    assert erased_contrib.salt_secret == DELETED_SENTINEL
    assert erased_salt.salt_vault_ref == DELETED_SENTINEL

    assert compute_contributor_pseudonym(DELETED_SENTINEL.encode("utf-8"), canonical) != pid
    for _ in range(20):
        assert compute_contributor_pseudonym(os.urandom(32), canonical) != pid

    # 3. Re-ingesting a contributor with a fresh CSPRNG salt produces an unlinkable pseudonym
    new_salt = os.urandom(32)
    reingested_pid = compute_contributor_pseudonym(new_salt, canonical)
    assert reingested_pid != pid
    async with compliance_service.get_tenant_db_context(tenant_a) as session:
        # Calling resolve_or_create on the existing erased external_actor_id preserves the erased
        # pseudonym without restoring PII or generating a new salt.
        returned_pid = await resolve_or_create_contributor_pseudonym(
            session,
            tenant_a,
            "github",
            seeded["external_actor_id"],
            raw_email=seeded["email"],
            raw_name=seeded["full_name"],
            raw_handle=seeded["handle"],
        )
    assert returned_pid == pid
    assert store.contributors[(tenant_a, pid)].raw_name == DELETED_SENTINEL
    assert store.contributors[(tenant_a, pid)].raw_email == DELETED_SENTINEL


# ---------------------------------------------------------------------------
# 3. KMS Unavailable -> Guaranteed Retry Queue & Worker Recovery
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_kms_outage_queues_guaranteed_salt_destruction_retry_and_worker_recovers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When KMS is unavailable, DB erasure commits, retry job queues on QUEUE_HIGH, worker recovers."""
    store = _InMemoryComplianceStore()
    fake_redis = _FakeComplianceRedis()
    kms_recorder = _KMSCallRecorder(should_fail=True)
    private_key, jwks_client = _setup_mock_jwks()

    tenant_a = uuid.uuid4()
    admin_a = uuid.uuid4()
    contrib_user_id = uuid.uuid4()
    seeded = _seed_tenant_environment(
        store, fake_redis, tenant_id=tenant_a, admin_id=admin_a, contrib_user_id=contrib_user_id
    )
    _patch_runtime(monkeypatch, store, fake_redis, kms_recorder, jwks_client)

    admin_token = _mint_jwt(private_key, tenant_id=tenant_a, user_id=admin_a, role="TENANT_ADMIN")
    pid = seeded["pseudonym_id"]

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(
            "/api/v1/compliance/anonymize-contributor",
            headers={"Authorization": f"Bearer {admin_token}"},
            json={"pseudonym_id": pid},
        )
        assert resp.status_code == 200
        body = resp.json()

        assert body["status"] == "ERASED"
        assert body["salt_destroyed"] is False
        assert body["salt_destruction_queued"] is True
        assert body["postgres_pii_overwritten"] is True

    # Vault ref and is_erased=False preserved until KMS destruction actually succeeds
    salt_row = store.salts[(tenant_a, contrib_user_id)]
    assert salt_row.salt_vault_ref == seeded["salt_vault_ref"]
    assert salt_row.is_erased is False

    # While KMS is still down, preview reports pending salt and repeat call does NOT claim ALREADY_ERASED
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        pending_preview = await client.get(
            f"/api/v1/compliance/erasure-preview/{pid}",
            headers={"Authorization": f"Bearer {admin_token}"},
        )
        assert pending_preview.status_code == 200
        assert pending_preview.json()["estimated_records"] == 1
        assert pending_preview.json()["breakdown"]["salts"] == 1

        repeat_while_down = await client.post(
            "/api/v1/compliance/anonymize-contributor",
            headers={"Authorization": f"Bearer {admin_token}"},
            json={"pseudonym_id": pid},
        )
        assert repeat_while_down.status_code == 200
        repeat_body = repeat_while_down.json()
        assert repeat_body["status"] != "ALREADY_ERASED"
        assert repeat_body["salt_destroyed"] is False
        assert repeat_body["salt_destruction_queued"] is True

    queued_envelopes = [json.loads(raw) for raw in fake_redis.lists[QUEUE_HIGH]]
    retry_envs = [
        e for e in queued_envelopes if e.get("job_type") == COMPLIANCE_DESTROY_SALT_JOB_TYPE
    ]
    assert len(retry_envs) == 2
    retry_env = retry_envs[0]
    assert retry_env["payload"]["pseudonym_id"] == pid
    assert retry_env["payload"]["salt_vault_ref"] == seeded["salt_vault_ref"]

    # Recover KMS and replay through real worker dispatch
    kms_recorder.should_fail = False
    monkeypatch.setattr(compliance_service, "default_destroy_kms_salt", kms_recorder)

    assert any(
        fn.__name__ == "process_compliance_destroy_salt_arq" for fn in WorkerSettings.functions
    )
    worker_res = await dispatch_worker_job(retry_env)
    assert worker_res["status"] == "salt_destroyed"
    assert salt_row.salt_vault_ref == DELETED_SENTINEL
    assert salt_row.is_erased is True

    # Once KMS destruction succeeded, preview returns 0 and repeat call returns ALREADY_ERASED
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        settled_preview = await client.get(
            f"/api/v1/compliance/erasure-preview/{pid}",
            headers={"Authorization": f"Bearer {admin_token}"},
        )
        assert settled_preview.status_code == 200
        assert settled_preview.json()["estimated_records"] == 0

        settled_repeat = await client.post(
            "/api/v1/compliance/anonymize-contributor",
            headers={"Authorization": f"Bearer {admin_token}"},
            json={"pseudonym_id": pid},
        )
        assert settled_repeat.status_code == 200
        assert settled_repeat.json()["status"] == "ALREADY_ERASED"
        assert settled_repeat.json()["salt_destroyed"] is True


# ---------------------------------------------------------------------------
# 4. 9-Role RBAC Enforcement (HTTP 403 for DEVELOPER & All Non-Admin Roles)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize("role", NON_ADMIN_ROLES)
async def test_rbac_enforces_http_403_for_developer_and_all_non_admin_roles(
    monkeypatch: pytest.MonkeyPatch,
    role: str,
) -> None:
    """Every non-TENANT_ADMIN role (including DEVELOPER) receives HTTP 403 and causes zero mutations."""
    store = _InMemoryComplianceStore()
    fake_redis = _FakeComplianceRedis()
    kms_recorder = _KMSCallRecorder()
    private_key, jwks_client = _setup_mock_jwks()

    tenant_a = uuid.uuid4()
    admin_a = uuid.uuid4()
    contrib_user_id = uuid.uuid4()
    actor_user_id = uuid.uuid4()
    seeded = _seed_tenant_environment(
        store, fake_redis, tenant_id=tenant_a, admin_id=admin_a, contrib_user_id=contrib_user_id
    )
    store.users[actor_user_id] = User(
        id=actor_user_id,
        tenant_id=tenant_a,
        email=f"{role.lower()}@acme.io",
        full_name=f"{role} User",
        google_sub=f"sub-{actor_user_id.hex}",
        role=role,
        is_active=True,
    )
    _patch_runtime(monkeypatch, store, fake_redis, kms_recorder, jwks_client)

    caller_token = _mint_jwt(private_key, tenant_id=tenant_a, user_id=actor_user_id, role=role)
    headers = {"Authorization": f"Bearer {caller_token}"}
    pid = seeded["pseudonym_id"]

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        r_post = await client.post(
            "/api/v1/compliance/anonymize-contributor",
            headers=headers,
            json={"pseudonym_id": pid},
        )
        r_preview = await client.get(
            f"/api/v1/compliance/erasure-preview/{pid}",
            headers=headers,
        )
        r_list = await client.get("/api/v1/contributors", headers=headers)
        r_delete = await client.delete(f"/api/v1/contributors/{pid}/erase", headers=headers)

    assert r_post.status_code == 403
    assert r_preview.status_code == 403
    assert r_list.status_code == 403
    assert r_delete.status_code == 403

    # Verify zero side effects occurred
    assert store.contributors[(tenant_a, pid)].is_erased is False
    assert store.salts[(tenant_a, contrib_user_id)].is_erased is False
    assert len(store.discord_mappings) == 2
    assert len(store.slack_mappings) == 2
    assert len(store.metric_snapshots) == 3
    assert len(kms_recorder.calls) == 0


def test_permission_matrix_restricts_anonymize_contributor_to_tenant_admin() -> None:
    """Role permission matrix permits ANONYMIZE_CONTRIBUTOR exclusively for TENANT_ADMIN."""
    matrix = get_permission_matrix()
    assert matrix.is_allowed(["TENANT_ADMIN"], [Permission.ANONYMIZE_CONTRIBUTOR]) is True
    for role in NON_ADMIN_ROLES:
        assert matrix.is_allowed([role], [Permission.ANONYMIZE_CONTRIBUTOR]) is False


# ---------------------------------------------------------------------------
# 5. Cross-Tenant RLS Isolation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_cross_tenant_rls_isolation_blocks_erasure_and_preview(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """TENANT_ADMIN from Tenant B cannot preview or erase Tenant A's contributor."""
    store = _InMemoryComplianceStore()
    fake_redis = _FakeComplianceRedis()
    kms_recorder = _KMSCallRecorder()
    private_key, jwks_client = _setup_mock_jwks()

    tenant_a = uuid.uuid4()
    admin_a = uuid.uuid4()
    contrib_a = uuid.uuid4()
    seeded_a = _seed_tenant_environment(
        store, fake_redis, tenant_id=tenant_a, admin_id=admin_a, contrib_user_id=contrib_a
    )

    tenant_b = uuid.uuid4()
    admin_b = uuid.uuid4()
    store.tenants[tenant_b] = Tenant(
        id=tenant_b,
        name="Beta Org",
        slug=f"beta-{tenant_b.hex[:6]}",
        ai_processing_mode="local_only",
    )
    store.users[admin_b] = User(
        id=admin_b,
        tenant_id=tenant_b,
        email="admin@beta.io",
        full_name="Beta Admin",
        google_sub=f"sub-{admin_b.hex}",
        role="TENANT_ADMIN",
        is_active=True,
    )
    _patch_runtime(monkeypatch, store, fake_redis, kms_recorder, jwks_client)

    token_b = _mint_jwt(private_key, tenant_id=tenant_b, user_id=admin_b, role="TENANT_ADMIN")
    headers_b = {"Authorization": f"Bearer {token_b}"}
    pid_a = seeded_a["pseudonym_id"]

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        r_prev = await client.get(f"/api/v1/compliance/erasure-preview/{pid_a}", headers=headers_b)
        r_erase = await client.post(
            "/api/v1/compliance/anonymize-contributor",
            headers=headers_b,
            json={"pseudonym_id": pid_a},
        )
        r_del = await client.delete(f"/api/v1/contributors/{pid_a}/erase", headers=headers_b)

    assert r_prev.status_code == 404
    assert r_erase.status_code == 404
    assert r_del.status_code == 404
    assert store.contributors[(tenant_a, pid_a)].is_erased is False
    assert len(store.discord_mappings) == 2
    assert len(store.slack_mappings) == 2
    assert len(fake_redis.streams[seeded_a["outbox_stream"]]) == 2


# ---------------------------------------------------------------------------
# 6. Lookup Variants (github_handle, email, user_id) & Input Validation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "payload_factory",
    [
        lambda s: {"github_handle": s["handle"]},
        lambda s: {"email": s["email"]},
        lambda s: {"user_id": str(s["contrib_user_id"])},
    ],
    ids=["by_github_handle", "by_email", "by_user_id"],
)
async def test_erasure_lookup_variants_and_validation(
    monkeypatch: pytest.MonkeyPatch,
    payload_factory: Any,
) -> None:
    """Verify erasure resolves targets by github_handle, email, or user_id."""
    store = _InMemoryComplianceStore()
    fake_redis = _FakeComplianceRedis()
    kms_recorder = _KMSCallRecorder()
    private_key, jwks_client = _setup_mock_jwks()

    tenant_id = uuid.uuid4()
    admin_id = uuid.uuid4()
    contrib_user_id = uuid.uuid4()
    seeded = _seed_tenant_environment(
        store, fake_redis, tenant_id=tenant_id, admin_id=admin_id, contrib_user_id=contrib_user_id
    )
    _patch_runtime(monkeypatch, store, fake_redis, kms_recorder, jwks_client)

    admin_token = _mint_jwt(private_key, tenant_id=tenant_id, user_id=admin_id, role="TENANT_ADMIN")
    headers = {"Authorization": f"Bearer {admin_token}"}

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        resp = await client.post(
            "/api/v1/compliance/anonymize-contributor",
            headers=headers,
            json=payload_factory(seeded),
        )
        assert resp.status_code == 200
        assert resp.json()["status"] == "ERASED"
        assert resp.json()["pseudonym_id"] == seeded["pseudonym_id"]

        bad_req = await client.post(
            "/api/v1/compliance/anonymize-contributor",
            headers=headers,
            json={"reason": "missing target identifier"},
        )
        assert bad_req.status_code == 422

        not_found = await client.post(
            "/api/v1/compliance/anonymize-contributor",
            headers=headers,
            json={"pseudonym_id": "nonexistent-pseudonym"},
        )
        assert not_found.status_code == 404


# ---------------------------------------------------------------------------
# 7. Optional Live PostgreSQL RLS & Foreign-Key Integrity Verification
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_live_postgres_rls_and_fk_integrity_on_gdpr_erasure() -> None:
    """Run against real PostgreSQL with FORCE RLS & Deployment FK when local DB is available."""
    admin_url = _get_admin_url()
    probe_engine = create_async_engine(admin_url, poolclass=pool.NullPool)
    try:
        async with probe_engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
    except Exception as exc:
        await probe_engine.dispose()
        pytest.skip(f"Live PostgreSQL unavailable locally: {exc}")

    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    admin_a = uuid.uuid4()
    admin_b = uuid.uuid4()
    contrib_user_a = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    now = datetime.now(timezone.utc)
    email = f"live-gdpr-{tenant_a.hex[:6]}@acme.io"
    handle = f"live-dev-{tenant_a.hex[:6]}"
    raw_salt = os.urandom(32)
    pseudonym_id = compute_contributor_pseudonym(
        raw_salt, canonicalize_contributor_identity("github", "771122", email)
    )

    try:
        async with probe_engine.begin() as conn:
            for tid, uid, prefix in (
                (tenant_a, admin_a, "LiveA"),
                (tenant_b, admin_b, "LiveB"),
            ):
                await conn.execute(
                    text(
                        """
                        SELECT user_id FROM provision_tenant(
                            p_name => :name,
                            p_slug => :slug,
                            p_admin_email => :email,
                            p_admin_name => :admin_name,
                            p_google_sub => :google_sub,
                            p_tenant_id => :tenant_id,
                            p_user_id => :user_id,
                            p_ai_processing_mode => 'local_only'
                        )
                        """
                    ),
                    {
                        "name": f"{prefix} {tid.hex[:6]}",
                        "slug": f"{prefix.lower()}-{tid.hex[:6]}",
                        "email": f"admin-{tid.hex[:6]}@live.local",
                        "admin_name": f"{prefix} Admin",
                        "google_sub": f"sub-{uid.hex}",
                        "tenant_id": tid,
                        "user_id": uid,
                    },
                )

        async with get_tenant_db_context(tenant_a) as db:
            db.add(
                User(
                    id=contrib_user_a,
                    tenant_id=tenant_a,
                    email=email,
                    full_name="Live GDPR User",
                    google_sub=f"sub-contrib-{tenant_a.hex[:6]}",
                    github_handle=handle,
                    role="DEVELOPER",
                    is_active=True,
                )
            )
            db.add(
                Project(
                    id=project_id,
                    tenant_id=tenant_a,
                    name="Live GDPR Project",
                    slug=f"live-proj-{tenant_a.hex[:6]}",
                )
            )
            await db.flush()
            db.add(
                Repository(
                    id=repo_id,
                    tenant_id=tenant_a,
                    project_id=project_id,
                    external_repo_id=int(tenant_a.int % 1_000_000_000),
                    full_name="acme/live-gdpr",
                )
            )
            db.add(
                Contributor(
                    pseudonym_id=pseudonym_id,
                    tenant_id=tenant_a,
                    provider="github",
                    external_actor_id="771122",
                    raw_name=encryption_service.encrypt("Live GDPR User"),
                    raw_email=encryption_service.encrypt(email),
                    raw_handle=handle,
                    salt_secret=encryption_service.encrypt(raw_salt.hex()),
                    is_erased=False,
                )
            )
            await db.flush()
            db.add(
                ContributorPseudonymSalt(
                    tenant_id=tenant_a,
                    user_id=contrib_user_a,
                    salt_vault_ref=f"kms://live/salts/{tenant_a.hex[:8]}",
                    pseudonym_hash=pseudonym_id,
                    is_erased=False,
                )
            )
            db.add(
                GithubDiscordMapping(
                    tenant_id=tenant_a, github_login=handle, discord_user_id="44556677"
                )
            )
            db.add(
                GithubSlackMapping(
                    tenant_id=tenant_a, github_login=handle.upper(), slack_user_id="U99LIVE"
                )
            )
            db.add(
                Deployment(
                    id=uuid.uuid4(),
                    tenant_id=tenant_a,
                    project_id=project_id,
                    repository_id=repo_id,
                    actor_pseudonym_id=pseudonym_id,
                    external_deployment_id=f"live-dep-{tenant_a.hex[:6]}",
                    environment="production",
                    commit_sha="f" * 40,
                    status="SUCCESS",
                    deployed_at=now,
                )
            )

        # Verify Tenant B RLS cannot see Tenant A's contributor
        async with get_tenant_db_context(tenant_b) as db_b:
            cross_row = await db_b.scalar(
                select(Contributor).where(Contributor.pseudonym_id == pseudonym_id)
            )
            assert cross_row is None

        # Run erasure under Tenant A RLS
        async with get_tenant_db_context(tenant_a) as db_a:
            resp = await compliance_service.anonymize_contributor_in_session(
                db_a,
                tenant_id=tenant_a,
                req=compliance_service.AnonymizeContributorRequest(pseudonym_id=pseudonym_id),
                redis_client=_FakeComplianceRedis(),
            )
            assert resp.status == "ERASED"
            assert resp.discord_mappings_scrubbed == 1
            assert resp.slack_mappings_scrubbed == 1

            erased_row = await db_a.scalar(
                select(Contributor).where(Contributor.pseudonym_id == pseudonym_id)
            )
            assert erased_row is not None
            assert erased_row.raw_name == DELETED_SENTINEL
            assert erased_row.salt_secret == DELETED_SENTINEL

            dep_row = await db_a.scalar(
                select(Deployment).where(Deployment.actor_pseudonym_id == pseudonym_id)
            )
            assert dep_row is not None
    finally:
        async with probe_engine.begin() as conn:
            for tid in (tenant_a, tenant_b):
                await conn.execute(delete(AuditLog).where(AuditLog.tenant_id == tid))
                await conn.execute(delete(Deployment).where(Deployment.tenant_id == tid))
                await conn.execute(
                    delete(GithubDiscordMapping).where(GithubDiscordMapping.tenant_id == tid)
                )
                await conn.execute(
                    delete(GithubSlackMapping).where(GithubSlackMapping.tenant_id == tid)
                )
                await conn.execute(
                    delete(ContributorPseudonymSalt).where(
                        ContributorPseudonymSalt.tenant_id == tid
                    )
                )
                await conn.execute(delete(Contributor).where(Contributor.tenant_id == tid))
                await conn.execute(delete(Repository).where(Repository.tenant_id == tid))
                await conn.execute(delete(Project).where(Project.tenant_id == tid))
                await conn.execute(delete(User).where(User.tenant_id == tid))
                await conn.execute(delete(Tenant).where(Tenant.id == tid))
        await probe_engine.dispose()


# ---------------------------------------------------------------------------
# 8. Regression Tests for SCRUM-657 Bug Report Findings (Bugs 2, 3, 4, 5)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_delete_erase_endpoint_is_idempotent_and_preserves_service_bool_contract(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Bug 2: DELETE /api/v1/contributors/{pid}/erase returns HTTP 200 on repeat calls; 404 only if missing."""
    store = _InMemoryComplianceStore()
    fake_redis = _FakeComplianceRedis()
    kms_recorder = _KMSCallRecorder()
    private_key, jwks_client = _setup_mock_jwks()

    tenant_a = uuid.uuid4()
    admin_a = uuid.uuid4()
    contrib_user_id = uuid.uuid4()
    seeded = _seed_tenant_environment(
        store, fake_redis, tenant_id=tenant_a, admin_id=admin_a, contrib_user_id=contrib_user_id
    )
    _patch_runtime(monkeypatch, store, fake_redis, kms_recorder, jwks_client)

    admin_token = _mint_jwt(private_key, tenant_id=tenant_a, user_id=admin_a, role="TENANT_ADMIN")
    headers = {"Authorization": f"Bearer {admin_token}"}
    pid = seeded["pseudonym_id"]

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        first = await client.delete(f"/api/v1/contributors/{pid}/erase", headers=headers)
        assert first.status_code == 200
        assert first.json()["erased"] is True

        second = await client.delete(f"/api/v1/contributors/{pid}/erase", headers=headers)
        assert second.status_code == 200
        assert second.json()["erased"] is True
        assert "already erased" in second.json()["detail"].lower()

        missing = await client.delete("/api/v1/contributors/nonexistent-id/erase", headers=headers)
        assert missing.status_code == 404

    # Preserve erase_contributor_pii bool contract required by test_contributors_pseudonym_service.py
    async with compliance_service.get_tenant_db_context(tenant_a) as session:
        assert await erase_contributor_pii(session, tenant_a, pid) is False


@pytest.mark.asyncio
async def test_email_and_user_id_erasure_uses_user_github_handle_for_chat_mappings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Bug 3: When contributor.raw_handle is None, User.github_handle still scrubs Discord & Slack."""
    store = _InMemoryComplianceStore()
    fake_redis = _FakeComplianceRedis()
    kms_recorder = _KMSCallRecorder()
    private_key, jwks_client = _setup_mock_jwks()

    tenant_a = uuid.uuid4()
    admin_a = uuid.uuid4()
    contrib_user_id = uuid.uuid4()
    seeded = _seed_tenant_environment(
        store, fake_redis, tenant_id=tenant_a, admin_id=admin_a, contrib_user_id=contrib_user_id
    )
    pid = seeded["pseudonym_id"]
    store.contributors[(tenant_a, pid)].raw_handle = None
    _patch_runtime(monkeypatch, store, fake_redis, kms_recorder, jwks_client)

    admin_token = _mint_jwt(private_key, tenant_id=tenant_a, user_id=admin_a, role="TENANT_ADMIN")
    headers = {"Authorization": f"Bearer {admin_token}"}

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        preview = await client.get(f"/api/v1/compliance/erasure-preview/{pid}", headers=headers)
        assert preview.status_code == 200
        assert preview.json()["breakdown"]["discord_mappings"] == 1
        assert preview.json()["breakdown"]["slack_mappings"] == 1

        res = await client.post(
            "/api/v1/compliance/anonymize-contributor",
            headers=headers,
            json={"email": seeded["email"]},
        )
        assert res.status_code == 200
        body = res.json()
        assert body["discord_mappings_scrubbed"] == 1
        assert body["slack_mappings_scrubbed"] == 1

    assert [m.github_login for m in store.discord_mappings] == ["bobdev"]
    assert [m.github_login for m in store.slack_mappings] == ["bobdev"]


@pytest.mark.asyncio
async def test_contributors_api_masks_external_actor_id_after_erasure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Bug 4: GET /api/v1/contributors returns '[DELETED]' for external_actor_id post-erasure."""
    store = _InMemoryComplianceStore()
    fake_redis = _FakeComplianceRedis()
    kms_recorder = _KMSCallRecorder()
    private_key, jwks_client = _setup_mock_jwks()

    tenant_a = uuid.uuid4()
    admin_a = uuid.uuid4()
    contrib_user_id = uuid.uuid4()
    seeded = _seed_tenant_environment(
        store, fake_redis, tenant_id=tenant_a, admin_id=admin_a, contrib_user_id=contrib_user_id
    )
    _patch_runtime(monkeypatch, store, fake_redis, kms_recorder, jwks_client)

    admin_token = _mint_jwt(private_key, tenant_id=tenant_a, user_id=admin_a, role="TENANT_ADMIN")
    headers = {"Authorization": f"Bearer {admin_token}"}
    pid = seeded["pseudonym_id"]

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        pre = await client.get(f"/api/v1/contributors/{pid}", headers=headers)
        assert pre.status_code == 200
        assert pre.json()["external_actor_id"] == seeded["external_actor_id"]

        erase = await client.post(
            "/api/v1/compliance/anonymize-contributor",
            headers=headers,
            json={"pseudonym_id": pid},
        )
        assert erase.status_code == 200

        post_detail = await client.get(f"/api/v1/contributors/{pid}", headers=headers)
        assert post_detail.status_code == 200
        assert post_detail.json()["external_actor_id"] == DELETED_SENTINEL

        post_list = await client.get("/api/v1/contributors", headers=headers)
        assert post_list.status_code == 200
        assert len(post_list.json()) == 1
        assert post_list.json()[0]["external_actor_id"] == DELETED_SENTINEL

    # DB column preserved for uniqueness constraint uq_contributors_tenant_provider_actor
    assert store.contributors[(tenant_a, pid)].external_actor_id == seeded["external_actor_id"]


@pytest.mark.asyncio
async def test_metric_snapshot_unlink_escapes_wildcards_and_avoids_name_substring_collisions(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Bug 5: Metric unlinking escapes '_'/'%' wildcards and ignores unrelated short name substrings."""
    store = _InMemoryComplianceStore()
    fake_redis = _FakeComplianceRedis()
    kms_recorder = _KMSCallRecorder()
    private_key, jwks_client = _setup_mock_jwks()

    tenant_a = uuid.uuid4()
    admin_a = uuid.uuid4()
    contrib_user_id = uuid.uuid4()
    seeded = _seed_tenant_environment(
        store,
        fake_redis,
        tenant_id=tenant_a,
        admin_id=admin_a,
        contrib_user_id=contrib_user_id,
        handle="dev_1",
        full_name="dora",
        external_actor_id="freq",
    )
    project_id = seeded["project_id"]
    now = datetime.now(timezone.utc)
    # Add an aggregate metric containing 'devX1' (which unescaped '_1' wildcard would match!)
    store.metric_snapshots.append(
        MetricSnapshot(
            id=uuid.uuid4(),
            tenant_id=tenant_a,
            project_id=project_id,
            metric="team.devX1.velocity",
            granularity="weekly",
            period_start=now,
            value=9.0,
        )
    )
    _patch_runtime(monkeypatch, store, fake_redis, kms_recorder, jwks_client)

    admin_token = _mint_jwt(private_key, tenant_id=tenant_a, user_id=admin_a, role="TENANT_ADMIN")
    headers = {"Authorization": f"Bearer {admin_token}"}
    pid = seeded["pseudonym_id"]

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        res = await client.post(
            "/api/v1/compliance/anonymize-contributor",
            headers=headers,
            json={"pseudonym_id": pid},
        )
        assert res.status_code == 200
        assert res.json()["metric_snapshots_unlinked"] == 2

    remaining = sorted(s.metric for s in store.metric_snapshots)
    assert remaining == ["dora.deployment_frequency", "team.devX1.velocity"]
