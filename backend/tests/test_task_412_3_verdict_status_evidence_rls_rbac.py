"""TASK-412-3 (SCRUM-639 / US-58): Verdict & Commit-Status Lifecycle, Architecture §9.5 JSON Contract & RLS/RBAC.

Verifies end-to-end:
1. Clean PR verification lifecycle:
   `UNVERIFIED` / `pending` -> `VERIFIED_AGAINST_DEFINED_CHECKS` / `success` + verified PR creation.
2. Injected-defect verification lifecycles (Stage-0 SAST, Tier-1 unit test, Tier-4 mutation):
   `UNVERIFIED` / `pending` -> `VERIFICATION_FAILED` / `failure` + atomic `verification.failed` OutboxEvent
   (consumed by Slack/FCM builders) and zero PR creation calls.
3. Best-effort GitHub status resilience (GitHub HTTP 500 does not fail or lose evidence).
4. Architecture §9.5 structured JSON evidence contract across pipeline output and REST API round-trip,
   plus `ck_test_runs_verdict` CHECK constraint and `FORCE ROW LEVEL SECURITY` migration invariants.
5. Full 9-role RBAC matrix enforcement across `/api/v1/verification/*` endpoints.
6. Project-level ABAC and cross-tenant RLS isolation (runs, detail, trigger, GitHub credentials).
7. Live PostgreSQL RLS + `ck_test_runs_verdict` CHECK constraint test (skips cleanly if local DB is absent).
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import time
from types import SimpleNamespace
from typing import Any, AsyncIterator
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest
from sqlalchemy import delete, pool, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.sql.dml import Update
from sqlalchemy.sql.elements import BinaryExpression, BooleanClauseList, ColumnElement
from sqlalchemy.sql.selectable import Select

from app.auth.jwks import JWKSClient
from app.auth.permissions import Permission, get_permission_matrix
from app.config import settings
from app.db.models import models as db_models
from app.db.models.models import (
    FlakyTest,
    Integration,
    OutboxEvent,
    Project,
    ProjectMember,
    PullRequest,
    RefactoringSuggestion,
    Repository,
    User,
    UserRole,
)
from app.db.session import async_engine, get_tenant_db_context
from app.integrations.crypto import encryption_service
from app.main import app
from app.notifications.fcm_push import build_push_from_message
from app.notifications.slack_alerts import ALERT_VERIFICATION_FAILED, build_alert_from_message
from app.outbox.consumer import OutboxStreamMessage
from app.verification import github_status as gs
from app.verification.mutation_engine import MutationScope, MutationVerificationResult
from app.verification.policy import parse_and_validate_pinned_image, resolve_seccomp_profile_path
from app.verification import schemas as verif_schemas
from app.verification.schemas import (
    SandboxConfinementPolicy,
    SandboxExecutionRequest,
    SandboxExecutionResult,
    SandboxFailureCode,
    SandboxRuntimeMode,
    VerificationEvidenceReport,
    VerificationRunDetailResponse,
    VerificationVerdict,
    canonical_verdict_from_status,
)
from app.verification.service import (
    FullVerificationRequest,
    execute_full_verification_pipeline,
)
from app.verification.static_gates import (
    GateStatus,
    Stage0VerificationRequest,
    Stage0VerificationResult,
    StaticGateFinding,
    StaticGateName,
    StaticGateStageResult,
    TierStatus,
)
from app.verification.tiered_selector import (
    ParsedTestOutcome,
    TierExecutionSummary,
    TierName,
    TieredExecutionReport,
    TieredSelectionRequest,
    TieredTestPlan,
)

PINNED_TEST_IMAGE = "manta-sandbox:test@sha256:" + ("b" * 64)
BACKEND_ROOT = Path(__file__).resolve().parent.parent
REPO_ROOT = BACKEND_ROOT.parent


def _get_admin_url() -> str:
    admin_url = settings.MIGRATION_DATABASE_URL or os.getenv("MIGRATION_DATABASE_URL")
    if admin_url:
        return admin_url
    admin_user = os.getenv("POSTGRES_USER", "manta_user")
    admin_pass = os.getenv("POSTGRES_PASSWORD", "manta_password")
    return re.sub(r"://[^@]+@", f"://{admin_user}:{admin_pass}@", settings.DATABASE_URL)


# ---------------------------------------------------------------------------
# In-memory tenant-RLS store & SQLAlchemy session emulator
# ---------------------------------------------------------------------------


@dataclass
class _Predicates:
    equals: dict[str, list[Any]]
    or_equals: dict[str, list[Any]]
    has_project_subquery: bool = False


def _extract_predicates(criteria: tuple[Any, ...]) -> _Predicates:
    equals: dict[str, list[Any]] = {}
    or_equals: dict[str, list[Any]] = {}
    has_project_subquery = False

    def _col_key(node: Any) -> str | None:
        table = getattr(node, "table", None)
        name = getattr(node, "name", None)
        if table is not None and name:
            return f"{table.name}.{name}"
        if name:
            return str(name)
        return None

    def _walk(node: Any, *, inside_or: bool = False) -> None:
        nonlocal has_project_subquery
        if isinstance(node, BooleanClauseList):
            child_or = inside_or or getattr(node.operator, "__name__", "") == "or_"
            for clause in node.clauses:
                _walk(clause, inside_or=child_or)
            return
        if isinstance(node, BinaryExpression):
            op_name = getattr(node.operator, "__name__", "")
            if op_name == "in_op":
                left_key = _col_key(node.left)
                if left_key == "repositories.project_id":
                    has_project_subquery = True
                return
            if op_name in ("eq", "is_"):
                left_key = _col_key(node.left)
                right_val = getattr(node.right, "value", None)
                if left_key and not isinstance(node.right, ColumnElement):
                    target = or_equals if inside_or else equals
                    target.setdefault(left_key, []).append(right_val)
                elif left_key and hasattr(node.right, "value"):
                    target = or_equals if inside_or else equals
                    target.setdefault(left_key, []).append(right_val)

    for item in criteria:
        _walk(item)
    return _Predicates(
        equals=equals,
        or_equals=or_equals,
        has_project_subquery=has_project_subquery,
    )


class _ScalarCollection:
    def __init__(self, items: list[Any]) -> None:
        self._items = items

    def all(self) -> list[Any]:
        return list(self._items)


class _ExecuteResult:
    def __init__(self, rows: list[Any]) -> None:
        self._rows = rows

    def all(self) -> list[Any]:
        return list(self._rows)

    def first(self) -> Any | None:
        return self._rows[0] if self._rows else None

    def scalars(self) -> _ScalarCollection:
        return _ScalarCollection([r[0] if isinstance(r, tuple) else r for r in self._rows])


class _InMemoryVerificationStore:
    """Tenant-isolated in-memory store recording DB lifecycle events and GitHub calls."""

    def __init__(self) -> None:
        self.projects: dict[uuid.UUID, Project] = {}
        self.repositories: dict[uuid.UUID, Repository] = {}
        self.pull_requests: dict[uuid.UUID, PullRequest] = {}
        self.suggestions: dict[uuid.UUID, RefactoringSuggestion] = {}
        self.integrations: dict[uuid.UUID, Integration] = {}
        self.test_runs: dict[uuid.UUID, db_models.TestRun] = {}
        self.test_results: dict[uuid.UUID, db_models.TestResult] = {}
        self.outbox_events: dict[uuid.UUID, OutboxEvent] = {}
        self.flaky_tests: list[FlakyTest] = []
        self.users: dict[uuid.UUID, User] = {}
        self.user_roles: list[UserRole] = []
        self.project_members: list[ProjectMember] = []
        self.timeline: list[tuple[str, str, Any]] = []
        self.denied_audits: list[dict[str, Any]] = []

    def session_factory(self):
        store = self

        @asynccontextmanager
        async def _ctx(tenant_id: uuid.UUID) -> AsyncIterator[_InMemoryTenantSession]:
            yield _InMemoryTenantSession(store, tenant_id)

        return _ctx


class _InMemoryTenantSession:
    """Minimal AsyncSession double enforcing tenant RLS (`row.tenant_id == self.tenant_id`)."""

    def __init__(self, store: _InMemoryVerificationStore, tenant_id: uuid.UUID) -> None:
        self.store = store
        self.tenant_id = tenant_id

    def add(self, obj: Any) -> None:
        now = datetime.now(timezone.utc)
        if getattr(obj, "id", None) is None:
            obj.id = uuid.uuid4()
        if hasattr(obj, "created_at") and getattr(obj, "created_at", None) is None:
            obj.created_at = now
        if isinstance(obj, db_models.TestRun):
            self.store.test_runs[obj.id] = obj
            self.store.timeline.append(("db_insert", str(obj.status), str(obj.verdict)))
        elif isinstance(obj, db_models.TestResult):
            self.store.test_results[obj.id] = obj
        elif isinstance(obj, OutboxEvent):
            self.store.outbox_events[obj.id] = obj

    async def flush(self) -> None:
        return None

    async def scalar(self, stmt: Select[Any]) -> Any:
        res = await self.execute(stmt)
        first = res.first()
        if isinstance(first, tuple):
            return first[0]
        return first

    async def scalars(self, stmt: Select[Any]) -> _ScalarCollection:
        res = await self.execute(stmt)
        return res.scalars()

    async def execute(self, stmt: Any) -> _ExecuteResult:
        if isinstance(stmt, Update):
            return self._exec_update(stmt)
        if isinstance(stmt, Select):
            return self._exec_select(stmt)
        raise NotImplementedError(f"Unsupported statement in in-memory session: {type(stmt)}")

    def _exec_update(self, stmt: Update) -> _ExecuteResult:
        preds = _extract_predicates(tuple(stmt._where_criteria))
        values = {
            (k.key if hasattr(k, "key") else str(k)): (
                v.value if hasattr(v, "value") and not isinstance(v, (str, int, float, bool)) else v
            )
            for k, v in (stmt._values or {}).items()
        }
        table_name = stmt.table.name
        if table_name == "test_runs":
            run_ids = preds.equals.get("test_runs.id", [])
            for rid in run_ids:
                row = self.store.test_runs.get(rid)
                if row is not None and row.tenant_id == self.tenant_id:
                    for key, val in values.items():
                        setattr(row, key, val)
                    self.store.timeline.append(("db_update", str(row.status), str(row.verdict)))
            return _ExecuteResult([])

        if table_name == "refactoring_suggestions":
            sug_ids = preds.equals.get("refactoring_suggestions.id", [])
            for sid in sug_ids:
                row = self.store.suggestions.get(sid)
                if row is not None and row.tenant_id == self.tenant_id:
                    for key, val in values.items():
                        setattr(row, key, val)
            return _ExecuteResult([])

        raise NotImplementedError(f"Unsupported update table: {table_name}")

    def _exec_select(self, stmt: Select[Any]) -> _ExecuteResult:
        preds = _extract_predicates(tuple(stmt._where_criteria))
        descs = stmt.column_descriptions
        entities = [d.get("entity") for d in descs]
        names = [d.get("name") for d in descs]

        if FlakyTest in entities:
            repo_ids = preds.equals.get("flaky_tests.repository_id", [])
            rows = [
                (ft.test_name, ft.flake_rate)
                for ft in self.store.flaky_tests
                if ft.tenant_id == self.tenant_id and (not repo_ids or ft.repository_id in repo_ids)
            ]
            return _ExecuteResult(rows)

        if Repository in entities and len(entities) == 1 and names == ["project_id"]:
            repo_ids = preds.equals.get("repositories.id", [])
            rows = [
                (r.project_id,)
                for r in self.store.repositories.values()
                if r.tenant_id == self.tenant_id and (not repo_ids or r.id in repo_ids)
            ]
            return _ExecuteResult(rows)

        if Repository in entities and len(entities) == 1:
            repo_ids = preds.equals.get("repositories.id", [])
            rows = [
                r
                for r in self.store.repositories.values()
                if r.tenant_id == self.tenant_id and (not repo_ids or r.id in repo_ids)
            ]
            return _ExecuteResult(rows)

        if RefactoringSuggestion in entities:
            sug_ids = preds.equals.get("refactoring_suggestions.id", [])
            rows = [
                s
                for s in self.store.suggestions.values()
                if s.tenant_id == self.tenant_id and (not sug_ids or s.id in sug_ids)
            ]
            return _ExecuteResult(rows)

        if PullRequest in entities and names == ["head_sha"]:
            pr_ids = preds.equals.get("pull_requests.id", [])
            rows = [
                (pr.head_sha,)
                for pr in self.store.pull_requests.values()
                if pr.tenant_id == self.tenant_id and (not pr_ids or pr.id in pr_ids)
            ]
            return _ExecuteResult(rows)

        if Integration in entities:
            providers = preds.equals.get("integrations.provider", [])
            rows = [
                integ
                for integ in self.store.integrations.values()
                if integ.tenant_id == self.tenant_id
                and integ.is_active is True
                and (not providers or integ.provider in providers)
            ]
            return _ExecuteResult(rows)

        if User in entities:
            subs = preds.or_equals.get("users.google_sub", []) or preds.equals.get(
                "users.google_sub", []
            )
            emails = preds.or_equals.get("users.email", []) or preds.equals.get("users.email", [])
            rows = []
            for u in self.store.users.values():
                if u.tenant_id != self.tenant_id:
                    continue
                if subs and u.google_sub not in subs and (not emails or u.email not in emails):
                    continue
                ur_list = [
                    ur.role_id
                    for ur in self.store.user_roles
                    if ur.tenant_id == self.tenant_id and ur.user_id == u.id
                ]
                if ur_list:
                    for role_id in ur_list:
                        rows.append((u.role, u.is_active, role_id))
                else:
                    rows.append((u.role, u.is_active, None))
            return _ExecuteResult(rows)

        if ProjectMember in entities:
            proj_ids = preds.equals.get("project_members.project_id", [])
            subs = preds.or_equals.get("users.google_sub", []) or preds.equals.get(
                "users.google_sub", []
            )
            emails = preds.or_equals.get("users.email", []) or preds.equals.get("users.email", [])
            matched: list[tuple[uuid.UUID]] = []
            for pm in self.store.project_members:
                if pm.tenant_id != self.tenant_id:
                    continue
                if proj_ids and pm.project_id not in proj_ids:
                    continue
                u = self.store.users.get(pm.user_id)
                if u is None or u.tenant_id != self.tenant_id or not u.is_active:
                    continue
                if u.google_sub in subs or (u.email and u.email in emails):
                    matched.append((pm.id,))
            return _ExecuteResult(matched)

        if db_models.TestResult in entities:
            run_ids = preds.equals.get("test_results.test_run_id", [])
            items = [
                tr
                for tr in self.store.test_results.values()
                if tr.tenant_id == self.tenant_id and (not run_ids or tr.test_run_id in run_ids)
            ]
            items.sort(key=lambda r: (r.created_at, str(r.id)))
            return _ExecuteResult(items)

        is_count_test_run = any(d.get("name") == "count" for d in descs)
        if db_models.TestRun in entities or is_count_test_run:
            return self._query_test_runs(stmt, preds, is_count=is_count_test_run)

        raise NotImplementedError(f"Unsupported select entities={entities} names={names}")

    def _query_test_runs(
        self,
        stmt: Select[Any],
        preds: _Predicates,
        *,
        is_count: bool,
    ) -> _ExecuteResult:
        run_ids = preds.equals.get("test_runs.id", [])
        repo_ids = preds.equals.get("test_runs.repository_id", [])
        proj_ids = preds.equals.get("repositories.project_id", [])
        verdicts = preds.equals.get("test_runs.verdict", [])

        allowed_proj_ids: set[uuid.UUID] | None = None
        if preds.has_project_subquery:
            subs = preds.or_equals.get("users.google_sub", [])
            emails = preds.or_equals.get("users.email", [])
            allowed_proj_ids = set()
            for pm in self.store.project_members:
                if pm.tenant_id != self.tenant_id:
                    continue
                u = self.store.users.get(pm.user_id)
                if u is None or u.tenant_id != self.tenant_id or not u.is_active:
                    continue
                if u.google_sub in subs or (u.email and u.email in emails):
                    allowed_proj_ids.add(pm.project_id)

        matched: list[tuple[db_models.TestRun, uuid.UUID | None]] = []
        for run in self.store.test_runs.values():
            if run.tenant_id != self.tenant_id:
                continue
            if run_ids and run.id not in run_ids:
                continue
            if repo_ids and run.repository_id not in repo_ids:
                continue
            if verdicts and run.verdict not in verdicts:
                continue
            repo = self.store.repositories.get(run.repository_id)
            proj_id = repo.project_id if repo and repo.tenant_id == self.tenant_id else None
            if proj_ids and proj_id not in proj_ids:
                continue
            if allowed_proj_ids is not None and proj_id not in allowed_proj_ids:
                continue
            matched.append((run, proj_id))

        if is_count:
            return _ExecuteResult([(len(matched),)])

        matched.sort(key=lambda pair: (pair[0].created_at, str(pair[0].id)), reverse=True)
        offset_val = stmt._offset_clause.value if stmt._offset_clause is not None else 0
        limit_val = stmt._limit_clause.value if stmt._limit_clause is not None else len(matched)
        sliced = matched[int(offset_val) : int(offset_val) + int(limit_val)]
        return _ExecuteResult(sliced)


# ---------------------------------------------------------------------------
# GitHub MockTransport & Verification Stubs
# ---------------------------------------------------------------------------


class _RecordingGithubTransport:
    """Mock GitHub REST API server recording status & PR calls on the shared timeline."""

    def __init__(
        self,
        store: _InMemoryVerificationStore,
        *,
        base_file_text: str,
        fail_status_calls: bool = False,
    ) -> None:
        self.store = store
        self.base_file_text = base_file_text
        self.fail_status_calls = fail_status_calls
        self.requests: list[dict[str, Any]] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        body = json.loads(request.content) if request.content else None
        record = {
            "method": request.method,
            "path": path,
            "auth": request.headers.get("Authorization"),
            "body": body,
        }
        self.requests.append(record)

        if request.method == "POST" and "/statuses/" in path:
            state = body["state"] if isinstance(body, dict) else "unknown"
            self.store.timeline.append(("github_status", state, body))
            if self.fail_status_calls:
                return httpx.Response(500, json={"message": "GitHub status API outage"})
            return httpx.Response(201, json={"id": 1, "state": state})

        if request.method == "GET" and "/contents/" in path:
            return httpx.Response(200, text=self.base_file_text)
        if request.method == "POST" and path.endswith("/git/blobs"):
            return httpx.Response(201, json={"sha": "blob-sha-1"})
        if request.method == "GET" and "/git/commits/" in path:
            return httpx.Response(200, json={"tree": {"sha": "base-tree-sha"}})
        if request.method == "POST" and path.endswith("/git/trees"):
            return httpx.Response(201, json={"sha": "new-tree-sha"})
        if request.method == "POST" and path.endswith("/git/commits"):
            return httpx.Response(201, json={"sha": "new-commit-sha"})
        if request.method == "POST" and path.endswith("/git/refs"):
            return httpx.Response(201, json={"ref": body.get("ref") if body else ""})
        if request.method == "POST" and path.endswith("/pulls"):
            self.store.timeline.append(("github_pr", "created", body))
            if self.fail_status_calls:
                return httpx.Response(500, json={"message": "GitHub PR API outage"})
            return httpx.Response(
                201,
                json={"number": 108, "html_url": "https://github.com/acme/repo/pull/108"},
            )
        return httpx.Response(404, json={"message": f"Unhandled mock path {path}"})


class _FakeSandboxRunner:
    def __init__(self, *, pass_tests: bool = True) -> None:
        self.seccomp_profile_path = resolve_seccomp_profile_path()
        self.policy = SandboxConfinementPolicy(runtime=SandboxRuntimeMode.RUNC, fallback_used=True)
        self._digest = parse_and_validate_pinned_image(PINNED_TEST_IMAGE).canonical
        self._pass_tests = pass_tests

    async def execute(
        self, req: SandboxExecutionRequest, *, test_run_id: uuid.UUID | None = None
    ) -> SandboxExecutionResult:
        if self._pass_tests:
            return SandboxExecutionResult(
                status=verif_schemas.TestRunStatus.PASSED,
                exit_code=0,
                duration_ms=12,
                runtime=SandboxRuntimeMode.RUNC,
                fallback_used=True,
                image_digest=self._digest,
                container_name=f"sbx-{req.kind}",
                stdout=f"{req.command[-1]}::test_verify PASSED\n1 passed in 0.01s\n",
            )
        return SandboxExecutionResult(
            status=verif_schemas.TestRunStatus.VERIFICATION_FAILED,
            exit_code=1,
            duration_ms=15,
            failure_code=SandboxFailureCode.TEST_EXECUTION_FAILED,
            runtime=SandboxRuntimeMode.RUNC,
            fallback_used=True,
            image_digest=self._digest,
            container_name=f"sbx-{req.kind}",
            stdout=f"{req.command[-1]}::test_verify FAILED\n1 failed in 0.01s\n",
        )


class _StubStage0Runner:
    def __init__(self, *, passed: bool = True) -> None:
        self._passed = passed
        self._digest = parse_and_validate_pinned_image(PINNED_TEST_IMAGE).canonical

    async def run(
        self, req: Stage0VerificationRequest, *, test_run_id: uuid.UUID | None = None
    ) -> Stage0VerificationResult:
        if self._passed:
            return Stage0VerificationResult(
                status=verif_schemas.TestRunStatus.PASSED,
                passed=True,
                total_duration_ms=30,
                image_digest=self._digest,
                runtime=SandboxRuntimeMode.RUNC,
                gates=[
                    StaticGateStageResult(
                        gate=StaticGateName.RUFF_SAST, status=GateStatus.PASSED, duration_ms=10
                    ),
                    StaticGateStageResult(
                        gate=StaticGateName.MYPY_TYPES, status=GateStatus.PASSED, duration_ms=10
                    ),
                    StaticGateStageResult(
                        gate=StaticGateName.OFFLINE_CVE, status=GateStatus.PASSED, duration_ms=10
                    ),
                ],
            )
        finding = StaticGateFinding(
            gate=StaticGateName.RUFF_SAST,
            rule_id="S608",
            severity="ERROR",
            message="Possible SQL injection vector through string-based query construction",
            file_path="src/auth.py",
            line=1,
            column=12,
        )
        return Stage0VerificationResult(
            status=verif_schemas.TestRunStatus.VERIFICATION_FAILED,
            passed=False,
            failed_gate=StaticGateName.RUFF_SAST,
            failure_code=SandboxFailureCode.STAGE0_SAST_FAILED,
            total_duration_ms=25,
            image_digest=self._digest,
            runtime=SandboxRuntimeMode.RUNC,
            findings=[finding],
            tiers_skipped=["tier_1", "tier_2", "tier_3", "tier_4"],
            gates=[
                StaticGateStageResult(
                    gate=StaticGateName.RUFF_SAST,
                    status=GateStatus.FAILED,
                    exit_code=1,
                    duration_ms=25,
                    findings=[finding],
                ),
                StaticGateStageResult(
                    gate=StaticGateName.MYPY_TYPES, status=GateStatus.SKIPPED, duration_ms=0
                ),
                StaticGateStageResult(
                    gate=StaticGateName.OFFLINE_CVE, status=GateStatus.SKIPPED, duration_ms=0
                ),
            ],
        )


class _StubTieredOrchestrator:
    def __init__(self, *, passed: bool = True) -> None:
        self._passed = passed

    async def execute(
        self,
        request: TieredSelectionRequest,
        *,
        flaky_rates: dict[str, float] | None = None,
        test_run_id: uuid.UUID | None = None,
    ) -> TieredExecutionReport:
        plan = TieredTestPlan(
            changed_files=["src/auth.py"],
            tier_1_targets=["tests/test_unit_auth.py"],
            tier_2_targets=["tests/test_integration_auth.py"],
            tier_3_targets=["tests/test_regression_auth.py"],
        )
        if self._passed:
            return TieredExecutionReport(
                status=verif_schemas.TestRunStatus.PASSED,
                passed=True,
                total_duration_ms=45,
                plan=plan,
                tiers=[
                    TierExecutionSummary(
                        tier=TierName.TIER_1,
                        status=TierStatus.PASSED,
                        selected_targets=plan.tier_1_targets,
                        executed=1,
                        passed=1,
                        duration_ms=15,
                        outcomes=[
                            ParsedTestOutcome(
                                node_id="tests/test_unit_auth.py::test_verify", outcome="PASSED"
                            )
                        ],
                    ),
                    TierExecutionSummary(
                        tier=TierName.TIER_2,
                        status=TierStatus.PASSED,
                        selected_targets=plan.tier_2_targets,
                        executed=1,
                        passed=1,
                        duration_ms=15,
                    ),
                    TierExecutionSummary(
                        tier=TierName.TIER_3,
                        status=TierStatus.PASSED,
                        selected_targets=plan.tier_3_targets,
                        executed=1,
                        passed=1,
                        duration_ms=15,
                    ),
                ],
            )
        return TieredExecutionReport(
            status=verif_schemas.TestRunStatus.VERIFICATION_FAILED,
            passed=False,
            failed_stage="tier_1",
            failure_code=SandboxFailureCode.TEST_EXECUTION_FAILED,
            total_duration_ms=20,
            plan=plan,
            tiers=[
                TierExecutionSummary(
                    tier=TierName.TIER_1,
                    status=TierStatus.FAILED,
                    selected_targets=plan.tier_1_targets,
                    executed=1,
                    passed=0,
                    failed=1,
                    duration_ms=20,
                    exit_code=1,
                    failure_message="AssertionError: expected True got False in test_verify",
                    outcomes=[
                        ParsedTestOutcome(
                            node_id="tests/test_unit_auth.py::test_verify", outcome="FAILED"
                        )
                    ],
                ),
                TierExecutionSummary(
                    tier=TierName.TIER_2,
                    status=TierStatus.SKIPPED,
                    selected_targets=plan.tier_2_targets,
                ),
                TierExecutionSummary(
                    tier=TierName.TIER_3,
                    status=TierStatus.SKIPPED,
                    selected_targets=plan.tier_3_targets,
                ),
            ],
        )


class _StubMutationEngine:
    def __init__(self, *, passed: bool, score: float) -> None:
        self._passed = passed
        self._score = score
        self._digest = parse_and_validate_pinned_image(PINNED_TEST_IMAGE).canonical

    async def run(
        self, req: Any, *, test_run_id: uuid.UUID | None = None
    ) -> MutationVerificationResult:
        return MutationVerificationResult(
            test_run_id=test_run_id,
            status=(
                verif_schemas.TestRunStatus.PASSED
                if self._passed
                else verif_schemas.TestRunStatus.VERIFICATION_FAILED
            ),
            passed=self._passed,
            scope=MutationScope.DIFF_TARGETED,
            failure_code=(
                None if self._passed else SandboxFailureCode.MUTATION_SCORE_BELOW_BASELINE
            ),
            failure_message=(
                None
                if self._passed
                else f"Mutation score {self._score:.4f} below baseline {req.baseline_mutation_score:.4f}"
            ),
            baseline_passed=True,
            baseline_mutation_score=req.baseline_mutation_score,
            mutation_score=self._score,
            total_mutants=10,
            killed_mutants=int(round(10 * self._score)),
            survived_mutants=10 - int(round(10 * self._score)),
            timeout_mutants=0,
            total_duration_ms=40,
            image_digest=self._digest,
            runtime=SandboxRuntimeMode.RUNC,
        )


def _create_mini_workspace(root: Path) -> Path:
    ws = root / "mini_repo"
    (ws / "src").mkdir(parents=True, exist_ok=True)
    (ws / "tests").mkdir(parents=True, exist_ok=True)
    (ws / "src" / "auth.py").write_text(
        "def verify(x: int) -> bool:\n    return x > 0\n",
        encoding="utf-8",
    )
    (ws / "tests" / "test_unit_auth.py").write_text(
        "from src.auth import verify\n\ndef test_verify() -> None:\n    assert verify(1) is True\n",
        encoding="utf-8",
    )
    return ws


def _seed_tenant_entities(
    store: _InMemoryVerificationStore,
    *,
    tenant_id: uuid.UUID,
    user_id: uuid.UUID,
    role: str = "TENANT_ADMIN",
    github_token: str = "ghp_tenant_a_secret",
    repo_full_name: str = "acme/core-payments",
    commit_sha: str = "a" * 40,
) -> dict[str, uuid.UUID]:
    proj_id = uuid.uuid4()
    integ_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    pr_id = uuid.uuid4()
    sug_id = uuid.uuid4()

    store.users[user_id] = User(
        id=user_id,
        tenant_id=tenant_id,
        email=f"u-{user_id.hex[:8]}@manta.local",
        full_name=f"User {role}",
        google_sub=str(user_id),
        role=role,
        is_active=True,
    )
    store.user_roles.append(UserRole(tenant_id=tenant_id, user_id=user_id, role_id=role))
    store.projects[proj_id] = Project(
        id=proj_id,
        tenant_id=tenant_id,
        created_by=user_id,
        name=f"Project {proj_id.hex[:6]}",
        slug=f"proj-{proj_id.hex[:6]}",
    )
    store.integrations[integ_id] = Integration(
        id=integ_id,
        tenant_id=tenant_id,
        project_id=proj_id,
        provider="github",
        external_account_id=f"gh-{integ_id.hex[:8]}",
        webhook_secret_hash="enc:v1:webhook",
        api_credentials_vault_ref=encryption_service.encrypt(
            json.dumps({"access_token": github_token})
        ),
        is_active=True,
    )
    store.repositories[repo_id] = Repository(
        id=repo_id,
        tenant_id=tenant_id,
        project_id=proj_id,
        integration_id=integ_id,
        external_repo_id=int(repo_id.int % 2_000_000_000),
        full_name=repo_full_name,
        default_branch="main",
    )
    store.pull_requests[pr_id] = PullRequest(
        id=pr_id,
        tenant_id=tenant_id,
        project_id=proj_id,
        repository_id=repo_id,
        author_pseudonym_id="pseudonym-dev-1",
        external_pr_number=42,
        title="refactor: tighten verify threshold",
        state="open",
        head_branch="refactor/verify",
        base_branch="main",
        head_sha=commit_sha,
        created_in_git_at=datetime.now(timezone.utc),
    )
    store.suggestions[sug_id] = RefactoringSuggestion(
        id=sug_id,
        tenant_id=tenant_id,
        project_id=proj_id,
        repository_id=repo_id,
        pull_request_id=pr_id,
        status="PROPOSED",
        proposed_diff=(
            "--- a/src/auth.py\n"
            "+++ b/src/auth.py\n"
            "@@ -1,2 +1,2 @@\n"
            " def verify(x: int) -> bool:\n"
            "-    return x > 0\n"
            "+    return x >= 1\n"
        ),
    )
    return {
        "project_id": proj_id,
        "integration_id": integ_id,
        "repository_id": repo_id,
        "pull_request_id": pr_id,
        "suggestion_id": sug_id,
    }


def _patch_github_http_client(
    monkeypatch: pytest.MonkeyPatch, transport: _RecordingGithubTransport
) -> None:
    real_async_client = httpx.AsyncClient

    def _mock_client(*args: Any, **kwargs: Any) -> httpx.AsyncClient:
        kwargs["transport"] = httpx.MockTransport(transport.handler)
        return real_async_client(*args, **kwargs)

    monkeypatch.setattr(
        gs,
        "httpx",
        SimpleNamespace(AsyncClient=_mock_client, RequestError=httpx.RequestError),
    )


def _setup_mock_jwks() -> tuple[rsa.RSAPrivateKey, JWKSClient]:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "t412-3-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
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
) -> str:
    now = int(time.time())
    return jwt.encode(
        {
            "sub": str(user_id),
            "email": f"u-{user_id.hex[:8]}@manta.local",
            "tenant_id": str(tenant_id),
            "aud": settings.OIDC_AUDIENCE,
            "iss": f"{settings.KEYCLOAK_URL}/realms/{settings.KEYCLOAK_REALM}",
            "exp": now + 3600,
            "realm_access": {"roles": [role]},
        },
        private_key,
        algorithm="RS256",
        headers={"kid": "t412-3-key", "alg": "RS256"},
    )


def _patch_api_runtime(
    monkeypatch: pytest.MonkeyPatch,
    store: _InMemoryVerificationStore,
    *,
    jwks_client: JWKSClient,
    stage0_passed: bool = True,
    tiered_passed: bool = True,
    mutation_passed: bool = True,
    mutation_score: float = 0.92,
) -> None:
    import app.audit.service as audit_service
    import app.auth.permissions as auth_permissions
    import app.projects.access as proj_access
    import app.verification.service as verif_service

    factory = store.session_factory()
    monkeypatch.setattr(verif_service, "get_tenant_db_context", factory)
    for fn in (
        verif_service.list_verification_runs,
        verif_service.get_verification_run_detail,
        verif_service.trigger_suggestion_verification,
        verif_service.execute_full_verification_pipeline,
    ):
        assert fn.__kwdefaults__ is not None
        monkeypatch.setitem(fn.__kwdefaults__, "tenant_session_factory", factory)
    monkeypatch.setattr(auth_permissions, "get_tenant_db_context", factory)
    monkeypatch.setattr(proj_access, "get_tenant_db_context", factory)

    async def _record_denied(**kwargs: Any) -> None:
        store.denied_audits.append(kwargs)

    monkeypatch.setattr(audit_service, "persist_denied_access_audit", _record_denied)
    monkeypatch.setattr(app.state, "jwks_client", jwks_client, raising=False)
    monkeypatch.setattr(
        app.state, "verification_sandbox_runner", _FakeSandboxRunner(), raising=False
    )
    monkeypatch.setattr(
        app.state,
        "verification_stage0_runner",
        _StubStage0Runner(passed=stage0_passed),
        raising=False,
    )
    monkeypatch.setattr(
        app.state,
        "verification_tiered_orchestrator",
        _StubTieredOrchestrator(passed=tiered_passed),
        raising=False,
    )
    monkeypatch.setattr(
        app.state,
        "verification_mutation_engine",
        _StubMutationEngine(passed=mutation_passed, score=mutation_score),
        raising=False,
    )


# ---------------------------------------------------------------------------
# 1. Clean PR Verdict & GitHub Commit-Status Lifecycle
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_clean_pr_verdict_and_github_commit_status_lifecycle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Clean candidate follows UNVERIFIED/pending -> VERIFIED_AGAINST_DEFINED_CHECKS/success + PR."""
    store = _InMemoryVerificationStore()
    tenant_id = uuid.uuid4()
    user_id = uuid.uuid4()
    commit_sha = "c" * 40
    ids = _seed_tenant_entities(
        store,
        tenant_id=tenant_id,
        user_id=user_id,
        github_token="ghp_clean_token_123",
        commit_sha=commit_sha,
    )
    ws = _create_mini_workspace(tmp_path)
    base_file = (ws / "src" / "auth.py").read_text(encoding="utf-8")
    gh = _RecordingGithubTransport(store, base_file_text=base_file)
    _patch_github_http_client(monkeypatch, gh)

    report = await execute_full_verification_pipeline(
        FullVerificationRequest(
            tenant_id=tenant_id,
            repository_id=ids["repository_id"],
            suggestion_id=ids["suggestion_id"],
            commit_sha=commit_sha,
            workspace_path=str(ws),
            image=PINNED_TEST_IMAGE,
        ),
        sandbox_runner=_FakeSandboxRunner(),  # type: ignore[arg-type]
        stage0_runner=_StubStage0Runner(passed=True),  # type: ignore[arg-type]
        tiered_orchestrator=_StubTieredOrchestrator(passed=True),  # type: ignore[arg-type]
        mutation_engine=_StubMutationEngine(passed=True, score=0.94),  # type: ignore[arg-type]
        tenant_session_factory=store.session_factory(),
    )

    assert report.verdict == VerificationVerdict.VERIFIED_AGAINST_DEFINED_CHECKS
    assert report.failed_stage is None
    assert report.failure_code is None

    # Exact lifecycle ordering: DB UNVERIFIED -> GitHub pending -> DB VERIFIED -> GitHub success -> PR -> PR head success
    stages = [(step, state) for step, state, _ in store.timeline]
    assert stages == [
        ("db_insert", "UNVERIFIED"),
        ("github_status", "pending"),
        ("db_update", "VERIFIED_AGAINST_DEFINED_CHECKS"),
        ("github_status", "success"),
        ("github_pr", "created"),
        ("github_status", "success"),
    ]

    status_reqs = [r for r in gh.requests if r["method"] == "POST" and "/statuses/" in r["path"]]
    assert len(status_reqs) == 3
    for req in status_reqs:
        assert req["auth"] == "Bearer ghp_clean_token_123"
        assert req["body"]["context"] == "manta/verification"
        assert len(req["body"]["description"]) <= 140
        assert req["body"]["target_url"] == gs.build_target_url(report.run_id)
    assert status_reqs[0]["path"] == f"/repos/acme/core-payments/statuses/{commit_sha}"
    assert status_reqs[0]["body"]["state"] == "pending"
    assert status_reqs[1]["path"] == f"/repos/acme/core-payments/statuses/{commit_sha}"
    assert status_reqs[1]["body"]["state"] == "success"
    assert status_reqs[2]["path"] == "/repos/acme/core-payments/statuses/new-commit-sha"
    assert status_reqs[2]["body"]["state"] == "success"

    pr_reqs = [r for r in gh.requests if r["method"] == "POST" and r["path"].endswith("/pulls")]
    assert len(pr_reqs) == 1
    assert pr_reqs[0]["body"]["head"] == f"manta/refactor-{str(ids['suggestion_id'])[:8]}"
    assert pr_reqs[0]["body"]["base"] == "main"
    assert "VERIFIED_AGAINST_DEFINED_CHECKS" in pr_reqs[0]["body"]["body"]
    assert gs.build_target_url(report.run_id) in pr_reqs[0]["body"]["body"]

    persisted_run = store.test_runs[report.run_id]
    assert persisted_run.status == "VERIFIED_AGAINST_DEFINED_CHECKS"
    assert persisted_run.verdict == "VERIFIED_AGAINST_DEFINED_CHECKS"
    assert persisted_run.exit_code == 0
    assert persisted_run.failure_code is None
    assert persisted_run.failure_details is None
    assert store.suggestions[ids["suggestion_id"]].status == "VERIFIED"
    assert store.outbox_events == {}


@pytest.mark.asyncio
async def test_omitted_commit_sha_falls_back_to_pr_head_sha_and_publishes_statuses(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When commit_sha is omitted, pipeline resolves PullRequest.head_sha and posts statuses."""
    store = _InMemoryVerificationStore()
    tenant_id = uuid.uuid4()
    user_id = uuid.uuid4()
    pr_head_sha = "7" * 40
    ids = _seed_tenant_entities(
        store,
        tenant_id=tenant_id,
        user_id=user_id,
        github_token="ghp_fallback_sha_tok",
        commit_sha=pr_head_sha,
    )
    ws = _create_mini_workspace(tmp_path)
    base_file = (ws / "src" / "auth.py").read_text(encoding="utf-8")
    gh = _RecordingGithubTransport(store, base_file_text=base_file)
    _patch_github_http_client(monkeypatch, gh)

    report = await execute_full_verification_pipeline(
        FullVerificationRequest(
            tenant_id=tenant_id,
            repository_id=ids["repository_id"],
            suggestion_id=ids["suggestion_id"],
            commit_sha=None,
            workspace_path=str(ws),
            image=PINNED_TEST_IMAGE,
        ),
        sandbox_runner=_FakeSandboxRunner(),  # type: ignore[arg-type]
        stage0_runner=_StubStage0Runner(passed=True),  # type: ignore[arg-type]
        tiered_orchestrator=_StubTieredOrchestrator(passed=True),  # type: ignore[arg-type]
        mutation_engine=_StubMutationEngine(passed=True, score=0.95),  # type: ignore[arg-type]
        tenant_session_factory=store.session_factory(),
    )

    assert report.commit_sha == pr_head_sha
    assert store.test_runs[report.run_id].commit_sha == pr_head_sha
    status_reqs = [r for r in gh.requests if r["method"] == "POST" and "/statuses/" in r["path"]]
    assert [(r["path"], r["body"]["state"]) for r in status_reqs] == [
        (f"/repos/acme/core-payments/statuses/{pr_head_sha}", "pending"),
        (f"/repos/acme/core-payments/statuses/{pr_head_sha}", "success"),
        ("/repos/acme/core-payments/statuses/new-commit-sha", "success"),
    ]


# ---------------------------------------------------------------------------
# 2. Injected-Defect Lifecycles (Stage-0 / Tier-1 / Tier-4) + Outbox + No PR
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("defect_mode", "expected_failed_stage", "expected_failure_code"),
    [
        ("stage0_sast", "stage0_sast_failed", "STAGE0_SAST_FAILED"),
        ("tier1_unit", "tier_1", "TEST_EXECUTION_FAILED"),
        ("tier4_mutation", "tier_4_mutation", "MUTATION_SCORE_BELOW_BASELINE"),
    ],
)
async def test_injected_defect_lifecycles_post_failure_status_emit_outbox_and_block_pr(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    defect_mode: str,
    expected_failed_stage: str,
    expected_failure_code: str,
) -> None:
    """Defective candidates follow UNVERIFIED/pending -> VERIFICATION_FAILED/failure, emit Outbox, and open 0 PRs."""
    store = _InMemoryVerificationStore()
    tenant_id = uuid.uuid4()
    user_id = uuid.uuid4()
    commit_sha = "d" * 40
    ids = _seed_tenant_entities(
        store,
        tenant_id=tenant_id,
        user_id=user_id,
        github_token="ghp_defect_token_456",
        commit_sha=commit_sha,
    )
    ws = _create_mini_workspace(tmp_path)
    base_file = (ws / "src" / "auth.py").read_text(encoding="utf-8")
    gh = _RecordingGithubTransport(store, base_file_text=base_file)
    _patch_github_http_client(monkeypatch, gh)

    stage0_ok = defect_mode != "stage0_sast"
    tiered_ok = defect_mode != "tier1_unit"
    mut_ok = defect_mode != "tier4_mutation"

    report = await execute_full_verification_pipeline(
        FullVerificationRequest(
            tenant_id=tenant_id,
            repository_id=ids["repository_id"],
            suggestion_id=ids["suggestion_id"],
            commit_sha=commit_sha,
            workspace_path=str(ws),
            image=PINNED_TEST_IMAGE,
        ),
        sandbox_runner=_FakeSandboxRunner(pass_tests=tiered_ok),  # type: ignore[arg-type]
        stage0_runner=_StubStage0Runner(passed=stage0_ok),  # type: ignore[arg-type]
        tiered_orchestrator=_StubTieredOrchestrator(passed=tiered_ok),  # type: ignore[arg-type]
        mutation_engine=_StubMutationEngine(passed=mut_ok, score=0.45),  # type: ignore[arg-type]
        tenant_session_factory=store.session_factory(),
    )

    assert report.verdict == VerificationVerdict.VERIFICATION_FAILED
    assert report.failed_stage == expected_failed_stage
    assert report.failure_code == expected_failure_code

    stages = [(step, state) for step, state, _ in store.timeline]
    assert stages == [
        ("db_insert", "UNVERIFIED"),
        ("github_status", "pending"),
        ("db_update", "VERIFICATION_FAILED"),
        ("github_status", "failure"),
    ]

    # Strict gate: ZERO PR creation or git ref/commit API calls on failed verification
    pr_or_git_writes = [
        r
        for r in gh.requests
        if any(seg in r["path"] for seg in ("/pulls", "/git/refs", "/git/commits", "/git/trees"))
    ]
    assert pr_or_git_writes == []

    status_reqs = [r for r in gh.requests if r["method"] == "POST" and "/statuses/" in r["path"]]
    assert [r["body"]["state"] for r in status_reqs] == ["pending", "failure"]
    assert all(r["body"]["context"] == "manta/verification" for r in status_reqs)

    # Check downstream tier short-circuiting
    if defect_mode == "stage0_sast":
        assert report.stage0 is not None and report.stage0.passed is False
        assert all(report.tiers[t].status == "SKIPPED" for t in ("tier_1", "tier_2", "tier_3"))
        assert report.tier_4_mutation is not None and report.tier_4_mutation.status == "SKIPPED"
    elif defect_mode == "tier1_unit":
        assert report.tiers["tier_1"].status == "FAILED"
        assert report.tiers["tier_2"].status == "SKIPPED"
        assert report.tiers["tier_3"].status == "SKIPPED"
        assert report.tier_4_mutation is not None and report.tier_4_mutation.status == "SKIPPED"
    else:
        assert report.tier_4_mutation is not None
        assert report.tier_4_mutation.passed is False
        assert report.tier_4_mutation.mutation_score == 0.45

    persisted_run = store.test_runs[report.run_id]
    assert persisted_run.exit_code == 1
    assert persisted_run.failure_code == expected_failure_code
    assert isinstance(persisted_run.failure_details, dict)
    assert store.suggestions[ids["suggestion_id"]].status == "VERIFICATION_FAILED"

    # Atomic verification.failed OutboxEvent -> consumed cleanly by Slack & FCM builders
    assert len(store.outbox_events) == 1
    ev = next(iter(store.outbox_events.values()))
    assert ev.event_type == "verification.failed"
    assert ev.payload["data"]["verdict"] == "VERIFICATION_FAILED"
    assert ev.payload["data"]["failed_stage"] == expected_failed_stage
    assert ev.payload["data"]["failure_code"] == expected_failure_code
    assert ev.payload["data"]["commit_sha"] == commit_sha

    stream_msg = OutboxStreamMessage(
        stream_key=f"tenant_stream:{tenant_id}",
        stream_entry_id="1-0",
        event_id=ev.id,
        tenant_id=tenant_id,
        event_type=ev.event_type,
        payload=ev.payload,
        occurred_at=ev.created_at.isoformat(),
    )
    slack_alert = build_alert_from_message(stream_msg)
    assert slack_alert is not None
    assert slack_alert.alert_type == ALERT_VERIFICATION_FAILED
    assert slack_alert.project_id == ids["project_id"]

    push_msg = build_push_from_message(stream_msg, "Core Payments")
    assert push_msg is not None
    assert push_msg.data["alert_type"] == "VERIFICATION_FAILED"
    assert push_msg.data["failed_stage"] == expected_failed_stage


# ---------------------------------------------------------------------------
# 3. Best-Effort GitHub Resilience
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_github_status_outage_is_best_effort_and_preserves_verdict_and_evidence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """GitHub HTTP 500 outages must not crash verification or drop the persisted §9.5 report."""
    store = _InMemoryVerificationStore()
    tenant_id = uuid.uuid4()
    user_id = uuid.uuid4()
    commit_sha = "e" * 40
    ids = _seed_tenant_entities(store, tenant_id=tenant_id, user_id=user_id, commit_sha=commit_sha)
    ws = _create_mini_workspace(tmp_path)
    gh = _RecordingGithubTransport(store, base_file_text="", fail_status_calls=True)
    _patch_github_http_client(monkeypatch, gh)

    report = await execute_full_verification_pipeline(
        FullVerificationRequest(
            tenant_id=tenant_id,
            repository_id=ids["repository_id"],
            suggestion_id=ids["suggestion_id"],
            commit_sha=commit_sha,
            workspace_path=str(ws),
            image=PINNED_TEST_IMAGE,
        ),
        sandbox_runner=_FakeSandboxRunner(),  # type: ignore[arg-type]
        stage0_runner=_StubStage0Runner(passed=True),  # type: ignore[arg-type]
        tiered_orchestrator=_StubTieredOrchestrator(passed=True),  # type: ignore[arg-type]
        mutation_engine=_StubMutationEngine(passed=True, score=0.90),  # type: ignore[arg-type]
        tenant_session_factory=store.session_factory(),
    )

    assert report.verdict == VerificationVerdict.VERIFIED_AGAINST_DEFINED_CHECKS
    assert isinstance(store.test_runs[report.run_id].evidence_report, dict)
    assert len([r for r in gh.requests if "/statuses/" in r["path"]]) == 2


# ---------------------------------------------------------------------------
# 4. Architecture §9.5 JSON Evidence Contract & DB/Migration Invariants
# ---------------------------------------------------------------------------


def _assert_arch_9_5_contract(payload: dict[str, Any], *, expected_verdict: str) -> None:
    required_top_keys = {
        "schema_version",
        "run_id",
        "tenant_id",
        "repository_id",
        "project_id",
        "pull_request_id",
        "suggestion_id",
        "commit_sha",
        "verdict",
        "failed_stage",
        "failure_code",
        "summary",
        "stage0",
        "tiers",
        "tier_4_mutation",
        "total_duration_ms",
        "generated_at",
    }
    assert required_top_keys <= set(payload.keys())
    assert payload["schema_version"] == "1.0"
    assert payload["verdict"] == expected_verdict
    assert isinstance(payload["total_duration_ms"], int) and payload["total_duration_ms"] >= 0

    stage0 = payload["stage0"]
    assert isinstance(stage0, dict)
    assert {"status", "passed", "duration_ms", "failure_code", "gates", "finding_counts"} <= set(
        stage0.keys()
    )
    assert set(stage0["gates"].keys()) == {"ruff_sast", "mypy_types", "offline_cve"}
    assert set(stage0["finding_counts"].keys()) == {"ruff_sast", "mypy_types", "offline_cve"}

    tiers = payload["tiers"]
    assert set(tiers.keys()) == {"tier_1", "tier_2", "tier_3"}
    for tier_name, tier_obj in tiers.items():
        assert tier_obj["tier"] == tier_name
        assert {
            "tier",
            "status",
            "selected_tests",
            "executed",
            "passed",
            "failed",
            "skipped",
            "flaky_quarantined",
            "duration_ms",
        } <= set(tier_obj.keys())

    mut = payload["tier_4_mutation"]
    assert isinstance(mut, dict)
    assert {
        "status",
        "passed",
        "mutation_score",
        "baseline_mutation_score",
        "total_mutants",
        "killed_mutants",
        "survived_mutants",
        "timed_out_mutants",
        "duration_ms",
        "surviving_mutants",
    } <= set(mut.keys())
    assert isinstance(mut["surviving_mutants"], list)


@pytest.mark.asyncio
async def test_architecture_9_5_json_evidence_contract_and_db_invariants(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify Architecture §9.5 JSON contract via REST API round-trip and migration/ORM invariants."""
    store = _InMemoryVerificationStore()
    tenant_id = uuid.uuid4()
    admin_id = uuid.uuid4()
    commit_sha = "f" * 40
    ids = _seed_tenant_entities(
        store,
        tenant_id=tenant_id,
        user_id=admin_id,
        role="TENANT_ADMIN",
        commit_sha=commit_sha,
    )
    ws = _create_mini_workspace(tmp_path)
    base_file = (ws / "src" / "auth.py").read_text(encoding="utf-8")
    gh = _RecordingGithubTransport(store, base_file_text=base_file)
    _patch_github_http_client(monkeypatch, gh)

    priv_key, jwks_client = _setup_mock_jwks()
    _patch_api_runtime(
        monkeypatch,
        store,
        jwks_client=jwks_client,
        mutation_passed=True,
        mutation_score=0.91,
    )
    admin_tok = _mint_jwt(priv_key, tenant_id=tenant_id, user_id=admin_id, role="TENANT_ADMIN")

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        trig_resp = await ac.post(
            f"/api/v1/verification/suggestions/{ids['suggestion_id']}/verify",
            json={
                "workspace_path": str(ws),
                "commit_sha": commit_sha,
                "image": PINNED_TEST_IMAGE,
            },
            headers={"Authorization": f"Bearer {admin_tok}"},
        )
        assert trig_resp.status_code == 200, trig_resp.text
        trig_json = trig_resp.json()
        run_id = trig_json["id"]

        detail_resp = await ac.get(
            f"/api/v1/verification/runs/{run_id}",
            headers={"Authorization": f"Bearer {admin_tok}"},
        )
        assert detail_resp.status_code == 200, detail_resp.text
        detail_json = detail_resp.json()

        # Round-trip validation against Pydantic response & Architecture §9.5 schemas
        parsed_detail = VerificationRunDetailResponse.model_validate(detail_json)
        assert parsed_detail.evidence_report is not None
        VerificationEvidenceReport.model_validate(detail_json["evidence_report"])
        _assert_arch_9_5_contract(
            detail_json["evidence_report"],
            expected_verdict="VERIFIED_AGAINST_DEFINED_CHECKS",
        )
        assert len(detail_json["results"]) == 7  # 3 Stage-0 gates + 3 Tiers + 1 Tier-4 mutation

    # Static migration & ORM invariants for ck_test_runs_verdict & FORCE ROW LEVEL SECURITY
    constraint_names = {c.name for c in db_models.TestRun.__table__.constraints}
    assert "ck_test_runs_verdict" in constraint_names

    k5_mig = (
        BACKEND_ROOT
        / "migrations"
        / "versions"
        / "k5e7a9c1d3f4_add_test_run_evidence_report_commit_sha_verdict.py"
    ).read_text(encoding="utf-8")
    assert "ck_test_runs_verdict" in k5_mig
    assert "VERIFIED_AGAINST_DEFINED_CHECKS" in k5_mig
    assert "VERIFICATION_FAILED" in k5_mig

    rls_mig = (
        BACKEND_ROOT / "migrations" / "versions" / "5b1a7d8e2093_tenant_rls_and_eng_app_user.py"
    ).read_text(encoding="utf-8")
    assert '"test_runs"' in rls_mig and '"test_results"' in rls_mig
    assert "FORCE ROW LEVEL SECURITY" in rls_mig

    # Canonical verdict helper checks
    assert canonical_verdict_from_status(verif_schemas.TestRunStatus.PASSED) == (
        VerificationVerdict.VERIFIED_AGAINST_DEFINED_CHECKS
    )
    assert (
        canonical_verdict_from_status(verif_schemas.TestRunStatus.RUNNING)
        == VerificationVerdict.UNVERIFIED
    )
    assert (
        canonical_verdict_from_status(verif_schemas.TestRunStatus.VERIFICATION_FAILED)
        == VerificationVerdict.VERIFICATION_FAILED
    )


# ---------------------------------------------------------------------------
# 5. Full 9-Role RBAC Matrix Enforcement on /api/v1/verification/*
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_verification_api_all_9_roles_rbac_matrix(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify every one of the 9 canonical RBAC roles matches docs/roles-permissions.json."""
    roles_doc = json.loads((REPO_ROOT / "docs" / "roles-permissions.json").read_text("utf-8"))
    all_roles = [r["id"] for r in roles_doc["roles"]]
    assert len(all_roles) == 9

    matrix = get_permission_matrix()
    expected_view_allowed = {
        r for r in all_roles if matrix.is_allowed([r], [Permission.VIEW_VERIFICATION_EVIDENCE])
    }
    expected_trigger_allowed = {
        r for r in all_roles if matrix.is_allowed([r], [Permission.TRIGGER_REFACTOR_ANALYSIS])
    }
    assert expected_view_allowed == {
        "DEVELOPER",
        "SOLUTION_ARCHITECT",
        "TENANT_ADMIN",
        "QA_ENGINEER",
    }
    assert expected_trigger_allowed == {"DEVELOPER", "SOLUTION_ARCHITECT", "TENANT_ADMIN"}

    store = _InMemoryVerificationStore()
    tenant_id = uuid.uuid4()
    admin_id = uuid.uuid4()
    commit_sha = "1" * 40
    ids = _seed_tenant_entities(
        store,
        tenant_id=tenant_id,
        user_id=admin_id,
        role="TENANT_ADMIN",
        commit_sha=commit_sha,
    )
    ws = _create_mini_workspace(tmp_path)
    base_file = (ws / "src" / "auth.py").read_text(encoding="utf-8")
    gh = _RecordingGithubTransport(store, base_file_text=base_file)
    _patch_github_http_client(monkeypatch, gh)

    priv_key, jwks_client = _setup_mock_jwks()
    _patch_api_runtime(monkeypatch, store, jwks_client=jwks_client)

    # Seed one verification run and assign each role's test user to the project (isolate RBAC from ABAC)
    admin_tok = _mint_jwt(priv_key, tenant_id=tenant_id, user_id=admin_id, role="TENANT_ADMIN")
    role_tokens: dict[str, str] = {}
    for role_name in all_roles:
        uid = admin_id if role_name == "TENANT_ADMIN" else uuid.uuid4()
        if uid != admin_id:
            store.users[uid] = User(
                id=uid,
                tenant_id=tenant_id,
                email=f"u-{uid.hex[:8]}@manta.local",
                full_name=f"User {role_name}",
                google_sub=str(uid),
                role=role_name,
                is_active=True,
            )
            store.user_roles.append(UserRole(tenant_id=tenant_id, user_id=uid, role_id=role_name))
            store.project_members.append(
                ProjectMember(tenant_id=tenant_id, project_id=ids["project_id"], user_id=uid)
            )
        role_tokens[role_name] = _mint_jwt(
            priv_key, tenant_id=tenant_id, user_id=uid, role=role_name
        )

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        seed_resp = await ac.post(
            f"/api/v1/verification/suggestions/{ids['suggestion_id']}/verify",
            json={
                "workspace_path": str(ws),
                "commit_sha": commit_sha,
                "image": PINNED_TEST_IMAGE,
            },
            headers={"Authorization": f"Bearer {admin_tok}"},
        )
        assert seed_resp.status_code == 200
        run_id = seed_resp.json()["id"]

        for role_name in all_roles:
            tok = role_tokens[role_name]
            r_list = await ac.get(
                f"/api/v1/verification/runs?project_id={ids['project_id']}",
                headers={"Authorization": f"Bearer {tok}"},
            )
            r_detail = await ac.get(
                f"/api/v1/verification/runs/{run_id}",
                headers={"Authorization": f"Bearer {tok}"},
            )
            r_trigger = await ac.post(
                f"/api/v1/verification/suggestions/{ids['suggestion_id']}/verify",
                json={
                    "workspace_path": str(ws),
                    "commit_sha": commit_sha,
                    "image": PINNED_TEST_IMAGE,
                },
                headers={"Authorization": f"Bearer {tok}"},
            )

            if role_name in expected_view_allowed:
                assert r_list.status_code == 200, f"{role_name} list failed: {r_list.text}"
                assert r_detail.status_code == 200, f"{role_name} detail failed: {r_detail.text}"
            else:
                assert r_list.status_code == 403, f"{role_name} should be 403 on list"
                assert r_detail.status_code == 403, f"{role_name} should be 403 on detail"

            if role_name in expected_trigger_allowed:
                assert r_trigger.status_code == 200, f"{role_name} trigger failed: {r_trigger.text}"
            else:
                assert r_trigger.status_code == 403, f"{role_name} should be 403 on trigger"


# ---------------------------------------------------------------------------
# 6. Project-Level ABAC & Cross-Tenant RLS Isolation
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_verification_api_project_abac_and_cross_tenant_rls_isolation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Verify project-level ABAC and strict cross-tenant RLS across API and GitHub credentials."""
    store = _InMemoryVerificationStore()
    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    admin_a = uuid.uuid4()
    admin_b = uuid.uuid4()
    qa_member_a = uuid.uuid4()
    qa_outsider_a = uuid.uuid4()
    dev_member_a = uuid.uuid4()
    dev_outsider_a = uuid.uuid4()

    ids_a = _seed_tenant_entities(
        store,
        tenant_id=tenant_a,
        user_id=admin_a,
        role="TENANT_ADMIN",
        github_token="ghp_secret_tenant_a",
        repo_full_name="acme-a/payments",
        commit_sha="a" * 40,
    )
    _seed_tenant_entities(
        store,
        tenant_id=tenant_b,
        user_id=admin_b,
        role="TENANT_ADMIN",
        github_token="ghp_secret_tenant_b",
        repo_full_name="acme-b/orders",
        commit_sha="b" * 40,
    )

    for uid, role_name, is_member in (
        (qa_member_a, "QA_ENGINEER", True),
        (qa_outsider_a, "QA_ENGINEER", False),
        (dev_member_a, "DEVELOPER", True),
        (dev_outsider_a, "DEVELOPER", False),
    ):
        store.users[uid] = User(
            id=uid,
            tenant_id=tenant_a,
            email=f"u-{uid.hex[:8]}@manta.local",
            full_name=f"{role_name} {'member' if is_member else 'outsider'}",
            google_sub=str(uid),
            role=role_name,
            is_active=True,
        )
        store.user_roles.append(UserRole(tenant_id=tenant_a, user_id=uid, role_id=role_name))
        if is_member:
            store.project_members.append(
                ProjectMember(tenant_id=tenant_a, project_id=ids_a["project_id"], user_id=uid)
            )

    ws = _create_mini_workspace(tmp_path)
    base_file = (ws / "src" / "auth.py").read_text(encoding="utf-8")
    gh = _RecordingGithubTransport(store, base_file_text=base_file)
    _patch_github_http_client(monkeypatch, gh)

    priv_key, jwks_client = _setup_mock_jwks()
    _patch_api_runtime(monkeypatch, store, jwks_client=jwks_client)

    tok_dev_member = _mint_jwt(priv_key, tenant_id=tenant_a, user_id=dev_member_a, role="DEVELOPER")
    tok_dev_outsider = _mint_jwt(
        priv_key, tenant_id=tenant_a, user_id=dev_outsider_a, role="DEVELOPER"
    )
    tok_qa_member = _mint_jwt(priv_key, tenant_id=tenant_a, user_id=qa_member_a, role="QA_ENGINEER")
    tok_qa_outsider = _mint_jwt(
        priv_key, tenant_id=tenant_a, user_id=qa_outsider_a, role="QA_ENGINEER"
    )
    tok_admin_b = _mint_jwt(priv_key, tenant_id=tenant_b, user_id=admin_b, role="TENANT_ADMIN")

    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        # Non-member developer blocked by ABAC (403); member developer succeeds (200)
        r_dev_out = await ac.post(
            f"/api/v1/verification/suggestions/{ids_a['suggestion_id']}/verify",
            json={
                "workspace_path": str(ws),
                "commit_sha": "a" * 40,
                "image": PINNED_TEST_IMAGE,
            },
            headers={"Authorization": f"Bearer {tok_dev_outsider}"},
        )
        assert r_dev_out.status_code == 403

        r_dev_mem = await ac.post(
            f"/api/v1/verification/suggestions/{ids_a['suggestion_id']}/verify",
            json={
                "workspace_path": str(ws),
                "commit_sha": "a" * 40,
                "image": PINNED_TEST_IMAGE,
            },
            headers={"Authorization": f"Bearer {tok_dev_member}"},
        )
        assert r_dev_mem.status_code == 200
        run_id_a = r_dev_mem.json()["id"]

        # ABAC: QA member reads run & evidence; QA outsider sees 0 in list & gets 403 on project/detail
        assert (
            await ac.get(
                f"/api/v1/verification/runs?project_id={ids_a['project_id']}",
                headers={"Authorization": f"Bearer {tok_qa_member}"},
            )
        ).json()["total"] == 1
        assert (
            await ac.get(
                f"/api/v1/verification/runs/{run_id_a}",
                headers={"Authorization": f"Bearer {tok_qa_member}"},
            )
        ).status_code == 200

        r_qa_out_list = await ac.get(
            "/api/v1/verification/runs",
            headers={"Authorization": f"Bearer {tok_qa_outsider}"},
        )
        assert r_qa_out_list.status_code == 200 and r_qa_out_list.json()["total"] == 0
        assert (
            await ac.get(
                f"/api/v1/verification/runs?project_id={ids_a['project_id']}",
                headers={"Authorization": f"Bearer {tok_qa_outsider}"},
            )
        ).status_code == 403
        assert (
            await ac.get(
                f"/api/v1/verification/runs/{run_id_a}",
                headers={"Authorization": f"Bearer {tok_qa_outsider}"},
            )
        ).status_code == 403

        # Cross-tenant RLS: Tenant B sees 0 runs and gets 404 for Tenant A's run & suggestion
        r_b_list = await ac.get(
            "/api/v1/verification/runs",
            headers={"Authorization": f"Bearer {tok_admin_b}"},
        )
        assert r_b_list.status_code == 200 and r_b_list.json()["total"] == 0
        assert (
            await ac.get(
                f"/api/v1/verification/runs/{run_id_a}",
                headers={"Authorization": f"Bearer {tok_admin_b}"},
            )
        ).status_code == 404
        assert (
            await ac.post(
                f"/api/v1/verification/suggestions/{ids_a['suggestion_id']}/verify",
                json={
                    "workspace_path": str(ws),
                    "commit_sha": "a" * 40,
                    "image": PINNED_TEST_IMAGE,
                },
                headers={"Authorization": f"Bearer {tok_admin_b}"},
            )
        ).status_code == 404

    # Cross-tenant GitHub credential isolation
    async with store.session_factory()(tenant_b) as db_b:
        leaked_target = await gs.resolve_github_target(
            db_b,
            tenant_id=tenant_b,
            repository_id=ids_a["repository_id"],
            project_id=ids_a["project_id"],
        )
        assert leaked_target is None


# ---------------------------------------------------------------------------
# 7. Live PostgreSQL FORCE RLS & ck_test_runs_verdict Verification (CI / DB)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_live_postgres_rls_and_verdict_check_constraint(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """When PostgreSQL is reachable, verify FORCE RLS isolation and DB verdict CHECK constraint."""
    admin_engine = create_async_engine(_get_admin_url(), poolclass=pool.NullPool)
    try:
        async with admin_engine.connect() as probe:
            await probe.execute(text("SELECT 1"))
    except Exception as exc:  # pragma: no cover - skipped when local PostgreSQL is absent
        await admin_engine.dispose()
        pytest.skip(f"Live PostgreSQL not available for RLS/CHECK test: {exc}")

    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    user_a = uuid.uuid4()
    user_b = uuid.uuid4()
    ws = _create_mini_workspace(tmp_path)
    store = _InMemoryVerificationStore()
    gh = _RecordingGithubTransport(store, base_file_text="", fail_status_calls=True)
    _patch_github_http_client(monkeypatch, gh)

    try:
        async with admin_engine.begin() as conn:
            for tid, uid, tag in ((tenant_a, user_a, "a"), (tenant_b, user_b, "b")):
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
                            p_user_id => :user_id
                        )
                        """
                    ),
                    {
                        "name": f"T4123 {tag} {tid.hex[:6]}",
                        "slug": f"t4123-{tag}-{tid.hex[:8]}",
                        "email": f"u-{uid.hex[:8]}@manta.local",
                        "admin_name": f"Admin {tag}",
                        "google_sub": str(uid),
                        "tenant_id": tid,
                        "user_id": uid,
                    },
                )

        async with get_tenant_db_context(tenant_a) as db:
            proj = Project(
                tenant_id=tenant_a,
                created_by=user_a,
                name="Live RLS Proj",
                slug=f"lrls-{tenant_a.hex[:6]}",
            )
            db.add(proj)
            await db.flush()
            repo = Repository(
                tenant_id=tenant_a,
                project_id=proj.id,
                external_repo_id=int(time.time() * 1000) % 2_000_000_000,
                full_name=f"acme/live-rls-{tenant_a.hex[:6]}",
            )
            db.add(repo)
            await db.flush()
            repo_id = repo.id

        fail_report = await execute_full_verification_pipeline(
            FullVerificationRequest(
                tenant_id=tenant_a,
                repository_id=repo_id,
                commit_sha="9" * 40,
                workspace_path=str(ws),
                image=PINNED_TEST_IMAGE,
            ),
            sandbox_runner=_FakeSandboxRunner(),  # type: ignore[arg-type]
            stage0_runner=_StubStage0Runner(passed=True),  # type: ignore[arg-type]
            tiered_orchestrator=_StubTieredOrchestrator(passed=True),  # type: ignore[arg-type]
            mutation_engine=_StubMutationEngine(passed=False, score=0.40),  # type: ignore[arg-type]
        )
        assert fail_report.verdict == VerificationVerdict.VERIFICATION_FAILED

        # Tenant B under eng_app_user (NOBYPASSRLS) sees 0 rows in test_runs, test_results, outbox_events
        async with get_tenant_db_context(tenant_b) as db_b:
            r_cnt = await db_b.scalar(
                text("SELECT count(*) FROM test_runs WHERE id = :rid"),
                {"rid": fail_report.run_id},
            )
            res_cnt = await db_b.scalar(
                text("SELECT count(*) FROM test_results WHERE test_run_id = :rid"),
                {"rid": fail_report.run_id},
            )
            ob_cnt = await db_b.scalar(
                text("SELECT count(*) FROM outbox_events WHERE aggregate_id = :rid"),
                {"rid": str(fail_report.run_id)},
            )
            assert int(r_cnt or 0) == 0
            assert int(res_cnt or 0) == 0
            assert int(ob_cnt or 0) == 0

        # ck_test_runs_verdict rejects invalid verdict string
        async with get_tenant_db_context(tenant_a) as db_a:
            with pytest.raises(DBAPIError):
                await db_a.execute(
                    text(
                        """
                        INSERT INTO test_runs (id, tenant_id, repository_id, kind, run_index, status, verdict, created_at)
                        VALUES (:rid, :tid, :repoid, 'unit', 1, 'PENDING', 'BOGUS_VERDICT', now())
                        """
                    ),
                    {"rid": uuid.uuid4(), "tid": tenant_a, "repoid": repo_id},
                )
    finally:
        async with admin_engine.begin() as conn:
            for tid in (tenant_a, tenant_b):
                await conn.execute(delete(OutboxEvent).where(OutboxEvent.tenant_id == tid))
                await conn.execute(
                    delete(db_models.TestResult).where(db_models.TestResult.tenant_id == tid)
                )
                await conn.execute(
                    delete(db_models.TestRun).where(db_models.TestRun.tenant_id == tid)
                )
                await conn.execute(delete(Repository).where(Repository.tenant_id == tid))
                await conn.execute(delete(Project).where(Project.tenant_id == tid))
                await conn.execute(delete(UserRole).where(UserRole.tenant_id == tid))
                await conn.execute(delete(User).where(User.tenant_id == tid))
                await conn.execute(text("DELETE FROM tenants WHERE id = :tid"), {"tid": tid})
        await admin_engine.dispose()
        await async_engine.dispose()
