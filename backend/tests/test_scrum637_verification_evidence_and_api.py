"""SCRUM-637 (TASK-412-1 / US-58): Canonical verdict, Architecture §9.5 evidence report, Outbox alerts & REST API tests."""

from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import time
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest
from sqlalchemy import delete, pool, select, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import create_async_engine

from app.auth.jwks import JWKSClient
from app.config import settings
from app.db.models.models import (
    OutboxEvent,
    Project,
    ProjectMember,
    PullRequest,
    RefactoringSuggestion,
    Repository,
    TestResult,
    TestRun,
    User,
    UserRole,
)
from app.db.session import async_engine, get_tenant_db_context
from app.main import app
from app.notifications.fcm_push import build_push_from_message
from app.notifications.slack_alerts import (
    ALERT_VERIFICATION_FAILED,
    build_alert_from_message,
)
from app.outbox.consumer import OutboxStreamMessage
from app.verification.mutation_engine import MutationScope, MutationVerificationResult
from app.verification.policy import parse_and_validate_pinned_image, resolve_seccomp_profile_path
from app.verification.schemas import (
    SandboxConfinementPolicy,
    SandboxExecutionRequest,
    SandboxExecutionResult,
    SandboxFailureCode,
    SandboxRuntimeMode,
    TestRunStatus,
    VerificationVerdict,
    canonical_verdict_from_status,
)
from app.verification.service import (
    FullVerificationRequest,
    execute_full_verification_pipeline,
)
from app.verification.static_gates import (
    GateStatus,
    StaticGateName,
    StaticGateStageResult,
    Stage0VerificationRequest,
    Stage0VerificationResult,
)

PINNED_TEST_IMAGE = "manta-sandbox:test@sha256:" + ("b" * 64)


def _get_admin_url() -> str:
    admin_url = settings.MIGRATION_DATABASE_URL or os.getenv("MIGRATION_DATABASE_URL")
    if admin_url:
        return admin_url
    admin_user = os.getenv("POSTGRES_USER", "manta_user")
    admin_pass = os.getenv("POSTGRES_PASSWORD", "manta_password")
    return re.sub(r"://[^@]+@", f"://{admin_user}:{admin_pass}@", settings.DATABASE_URL)


class _MockJWKSServer:
    def __init__(self, jwk: dict[str, object]) -> None:
        self.jwk = jwk

    async def handle_request(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [self.jwk]}, request=request)


def _setup_mock_jwks() -> tuple[rsa.RSAPrivateKey, JWKSClient]:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "scrum637-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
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
        "email": f"u-{user_id.hex[:8]}@manta.local",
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
        headers={"kid": "scrum637-key", "alg": "RS256"},
    )


class _FakeSandboxRunner:
    def __init__(self) -> None:
        self.seccomp_profile_path = resolve_seccomp_profile_path()
        self.policy = SandboxConfinementPolicy(runtime=SandboxRuntimeMode.RUNC, fallback_used=True)
        self._digest = parse_and_validate_pinned_image(PINNED_TEST_IMAGE).canonical

    async def execute(
        self, req: SandboxExecutionRequest, *, test_run_id: uuid.UUID | None = None
    ) -> SandboxExecutionResult:
        return SandboxExecutionResult(
            status=TestRunStatus.PASSED,
            exit_code=0,
            duration_ms=10,
            runtime=SandboxRuntimeMode.RUNC,
            fallback_used=True,
            image_digest=self._digest,
            container_name=f"sbx-{req.kind}",
            stdout=f"{req.command[-1]}::test_ok PASSED\n1 passed in 0.01s\n",
        )


class _PassStage0Runner:
    def __init__(self) -> None:
        self._digest = parse_and_validate_pinned_image(PINNED_TEST_IMAGE).canonical

    async def run(
        self, req: Stage0VerificationRequest, *, test_run_id: uuid.UUID | None = None
    ) -> Stage0VerificationResult:
        return Stage0VerificationResult(
            status=TestRunStatus.PASSED,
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


class _StubMutationEngine:
    def __init__(self, *, passed: bool, score: float) -> None:
        self._passed = passed
        self._score = score
        self._digest = parse_and_validate_pinned_image(PINNED_TEST_IMAGE).canonical

    async def run(self, req, *, test_run_id: uuid.UUID | None = None) -> MutationVerificationResult:
        return MutationVerificationResult(
            test_run_id=test_run_id,
            status=(TestRunStatus.PASSED if self._passed else TestRunStatus.VERIFICATION_FAILED),
            passed=self._passed,
            scope=MutationScope.DIFF_TARGETED,
            failure_code=(
                None if self._passed else SandboxFailureCode.MUTATION_SCORE_BELOW_BASELINE
            ),
            failure_message=(
                None
                if self._passed
                else f"Mutation score {self._score:.4f} below threshold {req.baseline_mutation_score:.4f}"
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
    (ws / "src").mkdir(parents=True)
    (ws / "tests").mkdir(parents=True)
    (ws / "src" / "auth.py").write_text(
        "def verify(x: int) -> bool:\n    return x > 0\n", encoding="utf-8"
    )
    (ws / "tests" / "test_unit_auth.py").write_text(
        "from src.auth import verify\n\ndef test_verify() -> None:\n    assert verify(1) is True\n",
        encoding="utf-8",
    )
    (ws / "tests" / "test_regression_auth.py").write_text(
        "def test_reg() -> None:\n    assert True\n", encoding="utf-8"
    )
    return ws


async def _provision_tenant(conn, *, tenant_id: uuid.UUID, user_id: uuid.UUID, prefix: str) -> None:
    suffix = tenant_id.hex[:8]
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
            "name": f"Verif {prefix} {suffix}",
            "slug": f"verif-{prefix}-{suffix}",
            "email": f"u-{user_id.hex[:8]}@manta.local",
            "admin_name": f"Admin {prefix}",
            "google_sub": str(user_id),
            "tenant_id": tenant_id,
            "user_id": user_id,
        },
    )


async def _cleanup_tenants(tenant_ids: list[uuid.UUID]) -> None:
    admin_engine = create_async_engine(_get_admin_url(), poolclass=pool.NullPool)
    try:
        async with admin_engine.begin() as conn:
            for tid in tenant_ids:
                await conn.execute(delete(OutboxEvent).where(OutboxEvent.tenant_id == tid))
                await conn.execute(delete(TestResult).where(TestResult.tenant_id == tid))
                await conn.execute(delete(TestRun).where(TestRun.tenant_id == tid))
                await conn.execute(
                    delete(RefactoringSuggestion).where(RefactoringSuggestion.tenant_id == tid)
                )
                await conn.execute(delete(PullRequest).where(PullRequest.tenant_id == tid))
                await conn.execute(delete(Repository).where(Repository.tenant_id == tid))
                await conn.execute(delete(ProjectMember).where(ProjectMember.tenant_id == tid))
                await conn.execute(delete(Project).where(Project.tenant_id == tid))
                await conn.execute(delete(UserRole).where(UserRole.tenant_id == tid))
                await conn.execute(delete(User).where(User.tenant_id == tid))
                await conn.execute(text("DELETE FROM tenants WHERE id = :tid"), {"tid": tid})
    finally:
        await admin_engine.dispose()
        await async_engine.dispose()


def test_canonical_verdict_enum_mapping() -> None:
    """Verify canonical tri-state enum values and backward-compatible mapping."""
    assert VerificationVerdict.UNVERIFIED.value == "UNVERIFIED"
    assert (
        VerificationVerdict.VERIFIED_AGAINST_DEFINED_CHECKS.value
        == "VERIFIED_AGAINST_DEFINED_CHECKS"
    )
    assert VerificationVerdict.VERIFICATION_FAILED.value == "VERIFICATION_FAILED"
    assert (
        canonical_verdict_from_status(TestRunStatus.PASSED)
        == VerificationVerdict.VERIFIED_AGAINST_DEFINED_CHECKS
    )
    assert canonical_verdict_from_status(TestRunStatus.RUNNING) == VerificationVerdict.UNVERIFIED
    assert (
        canonical_verdict_from_status(TestRunStatus.VERIFICATION_FAILED)
        == VerificationVerdict.VERIFICATION_FAILED
    )


@pytest.mark.asyncio
async def test_full_pipeline_evidence_db_constraint_outbox_and_notifications(
    tmp_path: Path,
) -> None:
    """
    End-to-end SCRUM-637 verification:
    1. Clean PR candidate persists VERIFIED_AGAINST_DEFINED_CHECKS + full §9.5 evidence_report JSONB.
    2. Defective candidate failing Tier-4 persists VERIFICATION_FAILED + atomic OutboxEvent
       consumed cleanly by Slack and FCM alert builders.
    3. DB CHECK constraint rejects invalid verdicts.
    """
    tenant_id = uuid.uuid4()
    user_id = uuid.uuid4()
    ws = _create_mini_workspace(tmp_path)
    admin_engine = create_async_engine(_get_admin_url(), poolclass=pool.NullPool)

    try:
        async with admin_engine.begin() as conn:
            await _provision_tenant(conn, tenant_id=tenant_id, user_id=user_id, prefix="pipe")

        async with get_tenant_db_context(tenant_id) as db:
            proj = Project(
                tenant_id=tenant_id,
                created_by=user_id,
                name="Verif Proj",
                slug=f"vproj-{tenant_id.hex[:6]}",
            )
            db.add(proj)
            await db.flush()
            repo = Repository(
                tenant_id=tenant_id,
                project_id=proj.id,
                external_repo_id=int(time.time() * 1000) % 2_000_000_000,
                full_name=f"acme/verif-{tenant_id.hex[:6]}",
            )
            db.add(repo)
            await db.flush()
            pr = PullRequest(
                tenant_id=tenant_id,
                project_id=proj.id,
                repository_id=repo.id,
                author_pseudonym_id="pseudonym-dev-1",
                external_pr_number=77,
                title="refactor: extract verify",
                state="open",
                head_branch="refactor/verify",
                base_branch="main",
                head_sha="c" * 40,
                created_in_git_at=datetime.now(timezone.utc),
            )
            db.add(pr)
            await db.flush()
            sug = RefactoringSuggestion(
                tenant_id=tenant_id,
                project_id=proj.id,
                repository_id=repo.id,
                pull_request_id=pr.id,
                proposed_diff="--- a/src/auth.py\n+++ b/src/auth.py\n@@ -1,2 +1,2 @@\n-    return x > 0\n+    return x >= 1\n",
            )
            db.add(sug)
            await db.flush()
            proj_id, repo_id, pr_id, sug_id = proj.id, repo.id, pr.id, sug.id

        # 1. Clean candidate -> VERIFIED_AGAINST_DEFINED_CHECKS
        clean_report = await execute_full_verification_pipeline(
            FullVerificationRequest(
                tenant_id=tenant_id,
                repository_id=repo_id,
                suggestion_id=sug_id,
                commit_sha="c" * 40,
                workspace_path=str(ws),
                image=PINNED_TEST_IMAGE,
            ),
            sandbox_runner=_FakeSandboxRunner(),  # type: ignore[arg-type]
            stage0_runner=_PassStage0Runner(),  # type: ignore[arg-type]
            mutation_engine=_StubMutationEngine(passed=True, score=0.92),  # type: ignore[arg-type]
        )
        assert clean_report.verdict == VerificationVerdict.VERIFIED_AGAINST_DEFINED_CHECKS
        assert clean_report.stage0 is not None and clean_report.stage0.passed is True
        assert set(clean_report.tiers.keys()) == {"tier_1", "tier_2", "tier_3"}
        assert (
            clean_report.tier_4_mutation is not None
            and clean_report.tier_4_mutation.mutation_score == 0.92
        )

        async with get_tenant_db_context(tenant_id) as db:
            ev_count = (
                await db.scalars(
                    select(OutboxEvent).where(
                        OutboxEvent.tenant_id == tenant_id,
                        OutboxEvent.event_type == "verification.failed",
                    )
                )
            ).all()
            assert ev_count == []

        # 2. Defective candidate failing Tier-4 mutation -> VERIFICATION_FAILED + OutboxEvent + Slack/FCM
        fail_report = await execute_full_verification_pipeline(
            FullVerificationRequest(
                tenant_id=tenant_id,
                repository_id=repo_id,
                suggestion_id=sug_id,
                commit_sha="d" * 40,
                workspace_path=str(ws),
                image=PINNED_TEST_IMAGE,
            ),
            sandbox_runner=_FakeSandboxRunner(),  # type: ignore[arg-type]
            stage0_runner=_PassStage0Runner(),  # type: ignore[arg-type]
            mutation_engine=_StubMutationEngine(passed=False, score=0.45),  # type: ignore[arg-type]
        )
        assert fail_report.verdict == VerificationVerdict.VERIFICATION_FAILED
        assert fail_report.failed_stage == "tier_4_mutation"

        async with get_tenant_db_context(tenant_id) as db:
            run_row = (
                await db.scalars(
                    select(TestRun).where(
                        TestRun.tenant_id == tenant_id, TestRun.id == fail_report.run_id
                    )
                )
            ).one()
            assert run_row.verdict == VerificationVerdict.VERIFICATION_FAILED.value
            assert run_row.commit_sha == "d" * 40
            assert isinstance(run_row.evidence_report, dict)

            outbox_row = (
                await db.scalars(
                    select(OutboxEvent).where(
                        OutboxEvent.tenant_id == tenant_id,
                        OutboxEvent.event_type == "verification.failed",
                    )
                )
            ).one()
            data = outbox_row.payload["data"]
            assert data["project_id"] == str(proj_id)
            assert data["run_id"] == str(fail_report.run_id)
            assert data["pull_request_id"] == str(pr_id)
            assert data["commit_sha"] == "d" * 40
            assert data["mutation_score"] == 0.45
            assert data["failed_stage"] == "tier_4_mutation"

            # Verify Slack & FCM notification consumers parse this exact OutboxEvent
            stream_msg = OutboxStreamMessage(
                stream_key=f"tenant_stream:{tenant_id}",
                stream_entry_id="1-0",
                event_id=outbox_row.id,
                tenant_id=tenant_id,
                event_type=outbox_row.event_type,
                payload=outbox_row.payload,
                occurred_at=outbox_row.created_at.isoformat(),
            )
            slack_alert = build_alert_from_message(stream_msg)
            assert slack_alert is not None
            assert slack_alert.alert_type == ALERT_VERIFICATION_FAILED
            assert slack_alert.project_id == proj_id

            push_msg = build_push_from_message(stream_msg, "Verif Proj")
            assert push_msg is not None
            assert push_msg.data["alert_type"] == "VERIFICATION_FAILED"
            assert push_msg.data["failed_stage"] == "tier_4_mutation"

        # 3. DB CHECK constraint rejects invalid verdict strings
        async with get_tenant_db_context(tenant_id) as db:
            with pytest.raises(DBAPIError):
                await db.execute(
                    text(
                        """
                        INSERT INTO test_runs (id, tenant_id, repository_id, kind, run_index, status, verdict, created_at)
                        VALUES (:rid, :tid, :repoid, 'unit', 1, 'PENDING', 'INVALID_VERDICT', now())
                        """
                    ),
                    {"rid": uuid.uuid4(), "tid": tenant_id, "repoid": repo_id},
                )
    finally:
        await admin_engine.dispose()
        await async_engine.dispose()
        await _cleanup_tenants([tenant_id])


@pytest.mark.asyncio
async def test_verification_rest_api_rbac_abac_and_rls(tmp_path: Path) -> None:
    """Verify /api/v1/verification/* enforces RBAC, project-level ABAC, and cross-tenant RLS."""
    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    admin_a = uuid.uuid4()
    qa_member_a = uuid.uuid4()
    qa_non_member_a = uuid.uuid4()
    qa_b = uuid.uuid4()
    ws = _create_mini_workspace(tmp_path)

    priv_key, jwks_client = _setup_mock_jwks()
    orig_jwks = getattr(app.state, "jwks_client", None)
    orig_sbx = getattr(app.state, "verification_sandbox_runner", None)
    orig_st0 = getattr(app.state, "verification_stage0_runner", None)
    orig_mut = getattr(app.state, "verification_mutation_engine", None)
    admin_engine = create_async_engine(_get_admin_url(), poolclass=pool.NullPool)

    try:
        async with admin_engine.begin() as conn:
            await _provision_tenant(conn, tenant_id=tenant_a, user_id=admin_a, prefix="a")
            await _provision_tenant(conn, tenant_id=tenant_b, user_id=qa_b, prefix="b")

        async with get_tenant_db_context(tenant_a) as db:
            u_qa_member = User(
                id=qa_member_a,
                tenant_id=tenant_a,
                google_sub=str(qa_member_a),
                email=f"u-{qa_member_a.hex[:8]}@manta.local",
                full_name="QA Member",
                is_active=True,
            )
            u_qa_outsider = User(
                id=qa_non_member_a,
                tenant_id=tenant_a,
                google_sub=str(qa_non_member_a),
                email=f"u-{qa_non_member_a.hex[:8]}@manta.local",
                full_name="QA Outsider",
                is_active=True,
            )
            proj_a = Project(
                tenant_id=tenant_a,
                created_by=admin_a,
                name="API Verif A",
                slug=f"api-va-{tenant_a.hex[:6]}",
            )
            db.add_all([u_qa_member, u_qa_outsider, proj_a])
            await db.flush()
            db.add_all(
                [
                    UserRole(tenant_id=tenant_a, user_id=qa_member_a, role_id="QA_ENGINEER"),
                    UserRole(tenant_id=tenant_a, user_id=qa_non_member_a, role_id="QA_ENGINEER"),
                    ProjectMember(tenant_id=tenant_a, project_id=proj_a.id, user_id=qa_member_a),
                ]
            )
            repo_a = Repository(
                tenant_id=tenant_a,
                project_id=proj_a.id,
                external_repo_id=int(time.time() * 1000) % 2_000_000_000,
                full_name=f"acme/api-v-{tenant_a.hex[:6]}",
            )
            db.add(repo_a)
            await db.flush()
            sug_a = RefactoringSuggestion(
                tenant_id=tenant_a,
                project_id=proj_a.id,
                repository_id=repo_a.id,
                proposed_diff="--- a/src/auth.py\n+++ b/src/auth.py\n@@ -1,2 +1,2 @@\n-    return x > 0\n+    return x >= 1\n",
            )
            db.add(sug_a)
            await db.flush()
            sug_id, proj_id = sug_a.id, proj_a.id

        app.state.jwks_client = jwks_client
        app.state.verification_sandbox_runner = _FakeSandboxRunner()
        app.state.verification_stage0_runner = _PassStage0Runner()
        app.state.verification_mutation_engine = _StubMutationEngine(passed=True, score=0.95)

        admin_tok = _create_jwt(priv_key, tenant_id=tenant_a, user_id=admin_a, role="TENANT_ADMIN")
        dev_tok = _create_jwt(priv_key, tenant_id=tenant_a, user_id=uuid.uuid4(), role="DEVELOPER")
        sm_tok = _create_jwt(
            priv_key, tenant_id=tenant_a, user_id=uuid.uuid4(), role="SCRUM_MASTER"
        )
        qa_member_tok = _create_jwt(
            priv_key, tenant_id=tenant_a, user_id=qa_member_a, role="QA_ENGINEER"
        )
        qa_outsider_tok = _create_jwt(
            priv_key, tenant_id=tenant_a, user_id=qa_non_member_a, role="QA_ENGINEER"
        )
        tenant_b_tok = _create_jwt(priv_key, tenant_id=tenant_b, user_id=qa_b, role="TENANT_ADMIN")

        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
            # 1. Trigger verification (TENANT_ADMIN allowed, DEVELOPER on non-member ABAC denied with 403)
            r_trig_forbidden = await ac.post(
                f"/api/v1/verification/suggestions/{sug_id}/verify",
                json={
                    "workspace_path": str(ws),
                    "commit_sha": "e" * 40,
                    "image": PINNED_TEST_IMAGE,
                },
                headers={"Authorization": f"Bearer {dev_tok}"},
            )
            assert r_trig_forbidden.status_code == 403

            r_trig = await ac.post(
                f"/api/v1/verification/suggestions/{sug_id}/verify",
                json={
                    "workspace_path": str(ws),
                    "commit_sha": "e" * 40,
                    "image": PINNED_TEST_IMAGE,
                },
                headers={"Authorization": f"Bearer {admin_tok}"},
            )
            assert r_trig.status_code == 200, r_trig.text
            detail = r_trig.json()
            run_id = detail["id"]
            assert detail["verdict"] == VerificationVerdict.VERIFIED_AGAINST_DEFINED_CHECKS.value
            assert detail["evidence_report"]["tier_4_mutation"]["mutation_score"] == 0.95

            # 2. RBAC: SCRUM_MASTER denied VIEW_VERIFICATION_EVIDENCE & TRIGGER_REFACTOR_ANALYSIS
            r_sm_list = await ac.get(
                "/api/v1/verification/runs",
                headers={"Authorization": f"Bearer {sm_tok}"},
            )
            assert r_sm_list.status_code == 403

            r_sm_trig = await ac.post(
                f"/api/v1/verification/suggestions/{sug_id}/verify",
                json={
                    "workspace_path": str(ws),
                    "commit_sha": "e" * 40,
                    "image": PINNED_TEST_IMAGE,
                },
                headers={"Authorization": f"Bearer {sm_tok}"},
            )
            assert r_sm_trig.status_code == 403

            # 3. ABAC: QA_ENGINEER member sees run & evidence; non-member QA_ENGINEER gets 403 on detail & 0 on list
            r_qa_list = await ac.get(
                f"/api/v1/verification/runs?project_id={proj_id}",
                headers={"Authorization": f"Bearer {qa_member_tok}"},
            )
            assert r_qa_list.status_code == 200
            assert r_qa_list.json()["total"] == 1

            r_qa_detail = await ac.get(
                f"/api/v1/verification/runs/{run_id}",
                headers={"Authorization": f"Bearer {qa_member_tok}"},
            )
            assert r_qa_detail.status_code == 200
            assert (
                r_qa_detail.json()["evidence_report"]["verdict"]
                == "VERIFIED_AGAINST_DEFINED_CHECKS"
            )

            r_outsider_list = await ac.get(
                "/api/v1/verification/runs",
                headers={"Authorization": f"Bearer {qa_outsider_tok}"},
            )
            assert r_outsider_list.status_code == 200
            assert r_outsider_list.json()["total"] == 0

            r_outsider_detail = await ac.get(
                f"/api/v1/verification/runs/{run_id}",
                headers={"Authorization": f"Bearer {qa_outsider_tok}"},
            )
            assert r_outsider_detail.status_code == 403

            # 4. RLS isolation: Tenant B sees 0 runs and gets 404 for Tenant A run_id
            r_b_list = await ac.get(
                "/api/v1/verification/runs",
                headers={"Authorization": f"Bearer {tenant_b_tok}"},
            )
            assert r_b_list.status_code == 200 and r_b_list.json()["total"] == 0

            r_b_detail = await ac.get(
                f"/api/v1/verification/runs/{run_id}",
                headers={"Authorization": f"Bearer {tenant_b_tok}"},
            )
            assert r_b_detail.status_code == 404
    finally:
        app.state.jwks_client = orig_jwks
        app.state.verification_sandbox_runner = orig_sbx
        app.state.verification_stage0_runner = orig_st0
        app.state.verification_mutation_engine = orig_mut
        await admin_engine.dispose()
        await _cleanup_tenants([tenant_a, tenant_b])
