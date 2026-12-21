"""SCRUM-617 (TASK-407-1 / US-54): Shallow GitHub clone, Tree-sitter/SCIP context builder,
AI policy enforcement, context-overflow chunking, and RefactoringSuggestion API tests."""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
import time
from types import SimpleNamespace
from unittest import mock
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest

from app.ai.client_factory import (
    AI_MODE_CLOUD_ZDR,
    AI_MODE_LOCAL_ONLY,
    AIClientFactory,
    CloudZDRAIClient,
    LocalAIClient,
)
from app.auth.jwks import JWKSClient
from app.config import settings
from app.db.models.models import CodeAnalysis, RefactoringSuggestion
from app.integrations.crypto import encryption_service
from app.main import app
from app.refactoring.proposal_service import (
    compute_tech_debt_score,
    parse_python_source_with_treesitter,
)
from app.refactoring.scip_indexer import generate_python_scip_index, persist_scip_artifact
from app.refactoring.scip_service import (
    ScipCloneError,
    _build_git_clone_env,
    _scrub_git_secret,
    shallow_clone_github_repository,
)
from app.refactoring.symbol_graph import InMemorySymbolGraph, symbol_graph_registry
from workers.worker import dispatch_worker_job

REPO_ROOT = Path(__file__).resolve().parents[2]
BACKEND_ROOT = REPO_ROOT / "backend"


class _MockJWKSServer:
    def __init__(self, jwk: dict[str, object]) -> None:
        self.jwk = jwk

    async def handle_request(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [self.jwk]}, request=request)


def _setup_jwks() -> tuple[rsa.RSAPrivateKey, object]:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "proposal-test-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
    orig_jwks = getattr(app.state, "jwks_client", None)
    app.state.jwks_client = JWKSClient(
        jwks_url="http://mock-idp/certs",
        ttl_seconds=300.0,
        transport=httpx.MockTransport(_MockJWKSServer(jwk).handle_request),
    )
    return private_key, orig_jwks


def _mint_jwt(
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
        headers={"kid": "proposal-test-key", "alg": "RS256"},
    )


class _FakeScalarResult:
    def __init__(self, rows: list[object]) -> None:
        self._rows = rows

    def first(self) -> object | None:
        return self._rows[0] if self._rows else None

    def all(self) -> list[object]:
        return list(self._rows)


class _InMemoryRefactoringSession:
    """In-memory tenant DB session supporting SCIP, CodeAnalysis, RefactoringSuggestion, Tenant & Integration."""

    def __init__(
        self,
        *,
        tenants: list[SimpleNamespace],
        projects: list[SimpleNamespace],
        repositories: list[SimpleNamespace],
        commits: list[SimpleNamespace],
        scip_indexes: list[SimpleNamespace],
        integrations: list[SimpleNamespace] | None = None,
        code_analyses: list[CodeAnalysis] | None = None,
        suggestions: list[RefactoringSuggestion] | None = None,
    ) -> None:
        self.tenants = tenants
        self.projects = projects
        self.repositories = repositories
        self.commits = commits
        self.scip_indexes = scip_indexes
        self.integrations = integrations or []
        self.code_analyses = code_analyses if code_analyses is not None else []
        self.suggestions = suggestions if suggestions is not None else []

    def add(self, obj: object) -> None:
        if isinstance(obj, CodeAnalysis):
            self.code_analyses.append(obj)
        elif isinstance(obj, RefactoringSuggestion):
            self.suggestions.append(obj)

    async def flush(self) -> None:
        return None

    async def scalars(self, stmt: object) -> _FakeScalarResult:
        sql = str(stmt)
        params = stmt.compile().params  # type: ignore[attr-defined]
        tenant_id = next((v for k, v in params.items() if "tenant_id" in k), None)

        if "FROM tenants" in sql:
            tid = next((v for k, v in params.items() if k.startswith("id_") or k == "id"), None)
            rows = [t for t in self.tenants if tid is None or t.id == tid]
            return _FakeScalarResult(rows)

        if "FROM projects" in sql:
            pid = next((v for k, v in params.items() if k.startswith("id_") or k == "id"), None)
            rows = [
                p
                for p in self.projects
                if (tenant_id is None or p.tenant_id == tenant_id) and (pid is None or p.id == pid)
            ]
            return _FakeScalarResult(rows)

        if "FROM repositories" in sql:
            project_id = next((v for k, v in params.items() if "project_id" in k), None)
            repo_id = next((v for k, v in params.items() if k.startswith("id_") or k == "id"), None)
            rows = [
                r
                for r in self.repositories
                if (tenant_id is None or r.tenant_id == tenant_id)
                and (project_id is None or r.project_id == project_id)
                and (repo_id is None or r.id == repo_id)
            ]
            rows.sort(key=lambda r: r.full_name)
            return _FakeScalarResult(rows)

        if "FROM commits" in sql:
            repo_id = next((v for k, v in params.items() if "repository_id" in k), None)
            rows = [
                c
                for c in self.commits
                if (tenant_id is None or c.tenant_id == tenant_id)
                and (repo_id is None or c.repository_id == repo_id)
            ]
            rows.sort(key=lambda c: (c.committed_at, c.created_at), reverse=True)
            return _FakeScalarResult([c.sha for c in rows])

        if "FROM scip_indexes" in sql:
            repo_id = next((v for k, v in params.items() if "repository_id" in k), None)
            lower_sha = next((v for k, v in params.items() if "lower" in k), None)
            rows = [
                s
                for s in self.scip_indexes
                if (tenant_id is None or s.tenant_id == tenant_id)
                and (repo_id is None or s.repository_id == repo_id)
                and (lower_sha is None or s.commit_sha.strip().lower() == lower_sha)
            ]
            rows.sort(key=lambda s: s.created_at, reverse=True)
            return _FakeScalarResult(rows)

        if "FROM integrations" in sql:
            provider = next((v for k, v in params.items() if "provider" in k), None)
            rows = [
                i
                for i in self.integrations
                if (tenant_id is None or i.tenant_id == tenant_id)
                and (provider is None or i.provider == provider)
                and getattr(i, "is_active", True)
            ]
            return _FakeScalarResult(rows)

        if "FROM code_analyses" in sql:
            repo_id = next((v for k, v in params.items() if "repository_id" in k), None)
            commit_sha = next((v for k, v in params.items() if "commit_sha" in k), None)
            in_ids = next(
                (v for k, v in params.items() if "id_" in k and isinstance(v, list)), None
            )
            rows = [
                a
                for a in self.code_analyses
                if (tenant_id is None or a.tenant_id == tenant_id)
                and (repo_id is None or a.repository_id == repo_id)
                and (commit_sha is None or a.commit_sha == commit_sha)
                and (in_ids is None or a.id in in_ids)
            ]
            rows.sort(key=lambda a: a.created_at, reverse=True)
            return _FakeScalarResult(rows)

        if "FROM refactoring_suggestions" in sql:
            sid = next((v for k, v in params.items() if k.startswith("id_") or k == "id"), None)
            pid = next((v for k, v in params.items() if "project_id" in k), None)
            rid = next((v for k, v in params.items() if "repository_id" in k), None)
            aid = next((v for k, v in params.items() if "analysis_id" in k), None)
            st = next((v for k, v in params.items() if "status" in k), None)
            rows = [
                s
                for s in self.suggestions
                if (tenant_id is None or s.tenant_id == tenant_id)
                and (sid is None or s.id == sid)
                and (pid is None or s.project_id == pid)
                and (rid is None or s.repository_id == rid)
                and (aid is None or s.analysis_id == aid)
                and (st is None or s.status == st)
            ]
            rows.sort(key=lambda s: s.created_at, reverse=True)
            return _FakeScalarResult(rows)

        return _FakeScalarResult([])


def _create_sample_python_repo(base_dir: Path) -> Path:
    pkg = base_dir / "billing"
    pkg.mkdir(parents=True, exist_ok=True)
    (pkg / "__init__.py").write_text("", encoding="utf-8")
    (pkg / "tax.py").write_text(
        "def calculate_tax(amount: float, rate: float, is_exempt: bool = False) -> float:\n"
        "    if amount < 0:\n"
        "        raise ValueError('amount must be non-negative')\n"
        "    if is_exempt:\n"
        "        return 0.0\n"
        "    if rate > 0.5:\n"
        "        return round(amount * 0.5, 2)\n"
        "    return round(amount * rate, 2)\n",
        encoding="utf-8",
    )
    (pkg / "invoice.py").write_text(
        "from billing.tax import calculate_tax\n\n"
        "class InvoiceService:\n"
        "    def finalize_total(self, subtotal: float, tax_rate: float) -> float:\n"
        "        tax = calculate_tax(subtotal, tax_rate)\n"
        "        return round(subtotal + tax, 2)\n",
        encoding="utf-8",
    )
    return base_dir


def _init_bare_git_repo(
    tmp_path: Path, full_name: str = "acme/billing-service"
) -> tuple[Path, str]:
    """Create a real bare Git repository on disk with committed Python source and return `(base_dir, head_sha)`."""
    base_dir = tmp_path / "git_remotes"
    bare_dir = base_dir / f"{full_name}.git"
    bare_dir.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "--bare", str(bare_dir)], check=True, capture_output=True)

    work_dir = tmp_path / "git_work"
    subprocess.run(["git", "clone", str(bare_dir), str(work_dir)], check=True, capture_output=True)
    subprocess.run(
        ["git", "-C", str(work_dir), "config", "user.email", "ci@manta.local"], check=True
    )
    subprocess.run(["git", "-C", str(work_dir), "config", "user.name", "MANTA CI"], check=True)

    _create_sample_python_repo(work_dir)
    subprocess.run(["git", "-C", str(work_dir), "add", "."], check=True)
    subprocess.run(["git", "-C", str(work_dir), "commit", "-m", "feat: billing core"], check=True)
    subprocess.run(["git", "-C", str(work_dir), "branch", "-M", "main"], check=True)
    subprocess.run(
        ["git", "-C", str(work_dir), "push", "-u", "origin", "main"],
        check=True,
        capture_output=True,
    )
    head_sha = subprocess.check_output(
        ["git", "-C", str(work_dir), "rev-parse", "HEAD"], text=True
    ).strip()
    return base_dir, head_sha


# ---------------------------------------------------------------------------
# 1. Tree-sitter pinning, Dockerfile availability & AST extraction
# ---------------------------------------------------------------------------


def test_treesitter_pinned_in_requirements_and_dockerfile_configured() -> None:
    req_txt = (BACKEND_ROOT / "requirements.txt").read_text(encoding="utf-8")
    assert "tree-sitter==0.25.2" in req_txt
    assert "tree-sitter-python==0.25.0" in req_txt

    dockerfile_txt = (BACKEND_ROOT / "Dockerfile").read_text(encoding="utf-8")
    assert "git" in dockerfile_txt
    assert "import tree_sitter, tree_sitter_python" in dockerfile_txt

    src = (
        "class OrderCalculator:\n"
        "    def compute_discount(self, total: float, vip: bool = False) -> float:\n"
        "        if total <= 0:\n"
        "            return 0.0\n"
        "        if vip and total > 100:\n"
        "            return total * 0.2\n"
        "        return total * 0.05\n"
    )
    symbols = parse_python_source_with_treesitter(src, "orders/calc.py")
    by_qual = {s.qualified_name: s for s in symbols}
    assert "OrderCalculator" in by_qual
    assert by_qual["OrderCalculator"].kind == "class"

    fn = by_qual["OrderCalculator.compute_discount"]
    assert fn.kind == "method"
    assert fn.parameters == ("self", "total", "vip")
    assert fn.parameter_types == {"total": "float", "vip": "bool"}
    assert fn.return_type == "float"
    assert fn.cyclomatic_complexity >= 4
    assert fn.max_nesting_depth >= 1
    assert compute_tech_debt_score(ast_symbols=symbols, symbols_count=4, edges_count=2) > 0.0


# ---------------------------------------------------------------------------
# 2. Authenticated shallow GitHub clone & automatic tech_debt_score
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_authenticated_shallow_clone_and_automatic_scip_tech_debt_score(
    tmp_path: Path,
) -> None:
    symbol_graph_registry.clear()
    base_dir, head_sha = _init_bare_git_repo(tmp_path)
    secret_tok = "ghp_super_secret_token_407_1"

    # Auth header passed strictly via GIT_CONFIG_* env, never in URL
    env = _build_git_clone_env("https://github.com/acme/billing-service.git", secret_tok)
    assert env["GIT_TERMINAL_PROMPT"] == "0"
    assert env["GIT_CONFIG_COUNT"] == "1"
    assert env["GIT_CONFIG_KEY_0"] == "http.https://github.com/.extraheader"
    assert env["GIT_CONFIG_VALUE_0"].startswith("AUTHORIZATION: basic ")
    assert secret_tok not in _scrub_git_secret(f"failed with {secret_tok}", secret_tok)

    cloned_path_seen: Path | None = None
    async with shallow_clone_github_repository(
        repo_full_name="acme/billing-service",
        commit_sha=head_sha,
        default_branch="main",
        access_token=secret_tok,
        github_base_url=str(base_dir),
    ) as (cloned_dir, resolved_sha):
        cloned_path_seen = cloned_dir
        assert resolved_sha == head_sha
        assert (cloned_dir / "billing" / "tax.py").is_file()
    assert cloned_path_seen is not None and not cloned_path_seen.exists()

    # Worker scip.index without repo_path shallow-clones remote, indexes SCIP, and populates CodeAnalysis.tech_debt_score
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    integ_id = uuid.uuid4()
    code_analyses: list[CodeAnalysis] = []
    scip_indexes: list[SimpleNamespace] = []

    encrypted_creds = encryption_service.encrypt(json.dumps({"access_token": secret_tok}))
    fake_session = _InMemoryRefactoringSession(
        tenants=[SimpleNamespace(id=tenant_id, ai_processing_mode=AI_MODE_LOCAL_ONLY)],
        projects=[SimpleNamespace(id=project_id, tenant_id=tenant_id, name="Billing")],
        repositories=[
            SimpleNamespace(
                id=repo_id,
                tenant_id=tenant_id,
                project_id=project_id,
                integration_id=integ_id,
                full_name="acme/billing-service",
                default_branch="main",
                is_private=True,
            )
        ],
        commits=[],
        scip_indexes=scip_indexes,
        integrations=[
            SimpleNamespace(
                id=integ_id,
                tenant_id=tenant_id,
                project_id=project_id,
                provider="github",
                is_active=True,
                api_credentials_vault_ref=encrypted_creds,
            )
        ],
        code_analyses=code_analyses,
    )

    @asynccontextmanager
    async def _fake_db(_tid: uuid.UUID):
        yield fake_session

    async def _fake_upsert_scip(
        _db, *, tenant_id, repository_id, commit_sha, storage_uri, symbols_count, indexer_version
    ):
        row = SimpleNamespace(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            repository_id=repository_id,
            commit_sha=commit_sha,
            scip_protobuf_storage_uri=storage_uri,
            symbols_count=symbols_count,
            indexer_version=indexer_version,
            created_at=datetime.now(timezone.utc),
        )
        scip_indexes.append(row)
        return row

    storage_dir = tmp_path / "scip_out"
    with (
        mock.patch("app.refactoring.scip_service.get_tenant_db_context", side_effect=_fake_db),
        mock.patch("app.refactoring.scip_service.upsert_scip_index", side_effect=_fake_upsert_scip),
    ):
        worker_res = await dispatch_worker_job(
            {
                "job_id": str(uuid.uuid4()),
                "job_type": "scip.index",
                "tenant_id": str(tenant_id),
                "payload": {
                    "repository_id": str(repo_id),
                    "commit_sha": head_sha,
                    "github_base_url": str(base_dir),
                    "storage_dir": str(storage_dir),
                },
            }
        )

    assert worker_res["status"] == "indexed"
    assert worker_res["commit_sha"] == head_sha
    assert worker_res["symbols_count"] >= 5
    assert worker_res["tech_debt_score"] > 0.0
    assert len(code_analyses) == 1
    assert float(code_analyses[0].tech_debt_score) == worker_res["tech_debt_score"]

    # Fail closed if private repo has no GitHub credentials and no repo_path
    fake_session.integrations.clear()
    with mock.patch("app.refactoring.scip_service.get_tenant_db_context", side_effect=_fake_db):
        with pytest.raises(ScipCloneError, match="access_token is required"):
            await dispatch_worker_job(
                {
                    "job_id": str(uuid.uuid4()),
                    "job_type": "scip.index",
                    "tenant_id": str(tenant_id),
                    "payload": {"repository_id": str(repo_id), "commit_sha": head_sha},
                }
            )
    symbol_graph_registry.clear()


# ---------------------------------------------------------------------------
# 3. POST /analyze -> SCIP-grounded RefactoringSuggestion & GET /suggestions
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_analyze_produces_scip_grounded_unverified_suggestion_and_get_endpoints(
    tmp_path: Path,
) -> None:
    symbol_graph_registry.clear()
    private_key, orig_jwks = _setup_jwks()
    orig_ai = getattr(app.state, "refactoring_ai_client", None)

    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    user_member = uuid.uuid4()
    user_outsider = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    sha = "a" * 40

    repo_dir = _create_sample_python_repo(tmp_path / "repo_analyze")
    storage_dir = tmp_path / "scip_analyze"
    raw_scip, sym_count = generate_python_scip_index(
        repo_dir, repo_name="acme/billing-service", commit_sha=sha
    )
    storage_uri = persist_scip_artifact(
        raw_scip,
        tenant_id=tenant_a,
        repository_id=repo_id,
        commit_sha=sha,
        storage_dir=str(storage_dir),
    )
    symbol_graph_registry.put(
        tenant_id=tenant_a,
        repository_id=repo_id,
        commit_sha=sha,
        graph=InMemorySymbolGraph.from_protobuf_bytes(raw_scip, commit_sha=sha),
    )

    captured_prompts: list[str] = []

    async def _mock_local_llm(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        user_msg = body["messages"][-1]["content"]
        captured_prompts.append(user_msg)
        payload = {
            "target_file": "billing/tax.py",
            "target_symbol": "calculate_tax",
            "rationale": "Guard maximum tax rate threshold cleanly while preserving InvoiceService.finalize_total caller contract.",
            "proposed_diff": (
                "--- a/billing/tax.py\n"
                "+++ b/billing/tax.py\n"
                "@@ -4,4 +4,3 @@ def calculate_tax(amount: float, rate: float, is_exempt: bool = False) -> float:\n"
                "     if is_exempt:\n"
                "         return 0.0\n"
                "-    if rate > 0.5:\n"
                "-        return round(amount * 0.5, 2)\n"
                "+    effective_rate = min(rate, 0.5)\n"
                "+    return round(amount * effective_rate, 2)\n"
            ),
            "generated_unit_tests": (
                "def test_calculate_tax_caps_rate() -> None:\n    assert min(0.8, 0.5) == 0.5\n"
            ),
        }
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": json.dumps(payload)}}]},
            request=request,
        )

    app.state.refactoring_ai_client = LocalAIClient(
        base_url="http://127.0.0.1:11434/v1",
        transport=httpx.MockTransport(_mock_local_llm),
    )

    code_analyses: list[CodeAnalysis] = []
    suggestions: list[RefactoringSuggestion] = []
    fake_session = _InMemoryRefactoringSession(
        tenants=[SimpleNamespace(id=tenant_a, ai_processing_mode=AI_MODE_LOCAL_ONLY)],
        projects=[SimpleNamespace(id=project_id, tenant_id=tenant_a, name="Billing Project")],
        repositories=[
            SimpleNamespace(
                id=repo_id,
                tenant_id=tenant_a,
                project_id=project_id,
                full_name="acme/billing-service",
            )
        ],
        commits=[
            SimpleNamespace(
                sha=sha,
                tenant_id=tenant_a,
                repository_id=repo_id,
                committed_at=datetime.now(timezone.utc),
                created_at=datetime.now(timezone.utc),
            )
        ],
        scip_indexes=[
            SimpleNamespace(
                id=uuid.uuid4(),
                tenant_id=tenant_a,
                repository_id=repo_id,
                commit_sha=sha,
                scip_protobuf_storage_uri=storage_uri,
                symbols_count=sym_count,
                created_at=datetime.now(timezone.utc),
            )
        ],
        code_analyses=code_analyses,
        suggestions=suggestions,
    )

    @asynccontextmanager
    async def _fake_db(tid: uuid.UUID):
        if tid == tenant_a:
            yield fake_session
        else:
            yield _InMemoryRefactoringSession(
                tenants=[], projects=[], repositories=[], commits=[], scip_indexes=[]
            )

    async def _is_member(user, pid):
        return user.tenant_uuid == tenant_a and pid == project_id and user.sub == str(user_member)

    dev_token = _mint_jwt(private_key, tenant_id=tenant_a, user_id=user_member, role="DEVELOPER")
    outsider_token = _mint_jwt(
        private_key, tenant_id=tenant_a, user_id=user_outsider, role="DEVELOPER"
    )
    sm_token = _mint_jwt(private_key, tenant_id=tenant_a, user_id=user_member, role="SCRUM_MASTER")
    other_tenant_token = _mint_jwt(
        private_key, tenant_id=tenant_b, user_id=uuid.uuid4(), role="DEVELOPER"
    )

    try:
        with (
            mock.patch("app.refactoring.router.get_tenant_db_context", side_effect=_fake_db),
            mock.patch("app.refactoring.scip_service.get_tenant_db_context", side_effect=_fake_db),
            mock.patch("app.projects.access.is_project_member", side_effect=_is_member),
        ):
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
                res = await ac.post(
                    f"/api/v1/refactoring/projects/{project_id}/analyze",
                    headers={"Authorization": f"Bearer {dev_token}"},
                    json={"repo_path": str(repo_dir), "target_symbol": "calculate_tax"},
                )
                assert res.status_code == 200, res.text
                body = res.json()
                assert body["status"] == "completed"
                assert body["tech_debt_score"] > 0.0
                assert body["ai_processing_mode"] == AI_MODE_LOCAL_ONLY
                assert body["chunks_processed"] == 1
                assert len(body["suggestions"]) == 1
                sug = body["suggestions"][0]
                assert sug["status"] == "UNVERIFIED"
                assert "--- a/billing/tax.py" in sug["proposed_diff"]
                assert "def test_calculate_tax_caps_rate" in sug["generated_unit_tests"]

                # Prompt sent to LLM includes SCIP caller & Tree-sitter type signatures
                assert len(captured_prompts) == 1
                prompt = captured_prompts[0]
                assert "finalize_total" in prompt
                assert "amount: float" in prompt
                assert "-> float" in prompt
                assert "SCIP Callers:" in prompt

                # GET /suggestions (filtered & ABAC/RBAC/RLS)
                r_list = await ac.get(
                    "/api/v1/refactoring/suggestions",
                    params={"project_id": str(project_id), "status": "UNVERIFIED"},
                    headers={"Authorization": f"Bearer {dev_token}"},
                )
                assert r_list.status_code == 200, r_list.text
                assert r_list.json()["total"] == 1
                assert r_list.json()["suggestions"][0]["id"] == sug["id"]
                assert r_list.json()["suggestions"][0]["tech_debt_score"] == body["tech_debt_score"]

                r_detail = await ac.get(
                    f"/api/v1/refactoring/suggestions/{sug['id']}",
                    headers={"Authorization": f"Bearer {dev_token}"},
                )
                assert r_detail.status_code == 200, r_detail.text
                assert r_detail.json()["status"] == "UNVERIFIED"

                # RBAC 403 for SCRUM_MASTER, ABAC 403 for non-member DEVELOPER, RLS 404 for Tenant B
                assert (
                    await ac.get(
                        "/api/v1/refactoring/suggestions",
                        headers={"Authorization": f"Bearer {sm_token}"},
                    )
                ).status_code == 403
                assert (
                    await ac.get(
                        f"/api/v1/refactoring/suggestions/{sug['id']}",
                        headers={"Authorization": f"Bearer {outsider_token}"},
                    )
                ).status_code == 403
                assert (
                    await ac.get(
                        f"/api/v1/refactoring/suggestions/{sug['id']}",
                        headers={"Authorization": f"Bearer {other_tenant_token}"},
                    )
                ).status_code == 404
    finally:
        await app.state.refactoring_ai_client.aclose()
        app.state.jwks_client = orig_jwks
        app.state.refactoring_ai_client = orig_ai
        symbol_graph_registry.clear()


# ---------------------------------------------------------------------------
# 4. Context window overflow: AST chunking & overly complex file rejection
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_context_window_overflow_graceful_chunking_and_overly_complex_file_rejection(
    tmp_path: Path,
) -> None:
    symbol_graph_registry.clear()
    private_key, orig_jwks = _setup_jwks()
    orig_ai = getattr(app.state, "refactoring_ai_client", None)

    tenant_id = uuid.uuid4()
    user_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    sha = "b" * 40

    # Part A: Multi-function file -> fits per function, overflows single window -> chunks across 2+ calls
    chunk_repo = tmp_path / "chunk_repo"
    chunk_repo.mkdir()
    fn_blocks = []
    for idx in range(4):
        fn_blocks.append(
            f"def helper_{idx}(value: int) -> int:\n"
            f'    """Helper block {idx} with sufficient body to exceed small chunk budget."""\n'
            f"    acc = value + {idx}\n"
            f"    if acc > 10:\n"
            f"        acc = acc * 2\n"
            f"    return acc\n"
        )
    (chunk_repo / "multi.py").write_text("\n\n".join(fn_blocks), encoding="utf-8")

    # Part B: Overly complex monolithic file -> exceeds complexity cap / atomic token budget
    complex_repo = tmp_path / "complex_repo"
    complex_repo.mkdir()
    branches = "\n".join(f"    if x == {i}:\n        total += {i}" for i in range(130))
    (complex_repo / "monolith.py").write_text(
        f"def giant_dispatcher(x: int) -> int:\n    total = 0\n{branches}\n    return total\n",
        encoding="utf-8",
    )

    chunk_calls = 0

    async def _chunk_llm(request: httpx.Request) -> httpx.Response:
        nonlocal chunk_calls
        chunk_calls += 1
        payload = {
            "target_file": "multi.py",
            "target_symbol": f"helper_chunk_{chunk_calls}",
            "rationale": f"Simplified chunk {chunk_calls}.",
            "proposed_diff": (
                "--- a/multi.py\n"
                "+++ b/multi.py\n"
                "@@ -1,3 +1,3 @@\n"
                "-    if acc > 10:\n"
                "+    if acc > 10:  # simplified\n"
            ),
            "generated_unit_tests": (
                f"def test_helper_chunk_{chunk_calls}() -> None:\n    assert 20 > 10\n"
            ),
        }
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": json.dumps(payload)}}]},
            request=request,
        )

    app.state.refactoring_ai_client = LocalAIClient(
        base_url="http://127.0.0.1:11434/v1",
        transport=httpx.MockTransport(_chunk_llm),
    )

    raw_scip, sym_count = generate_python_scip_index(
        chunk_repo, repo_name="acme/chunk", commit_sha=sha
    )
    storage_uri = persist_scip_artifact(
        raw_scip,
        tenant_id=tenant_id,
        repository_id=repo_id,
        commit_sha=sha,
        storage_dir=str(tmp_path / "scip_chunk"),
    )

    suggestions: list[RefactoringSuggestion] = []
    fake_session = _InMemoryRefactoringSession(
        tenants=[SimpleNamespace(id=tenant_id, ai_processing_mode=AI_MODE_LOCAL_ONLY)],
        projects=[SimpleNamespace(id=project_id, tenant_id=tenant_id, name="Chunk Proj")],
        repositories=[
            SimpleNamespace(
                id=repo_id, tenant_id=tenant_id, project_id=project_id, full_name="acme/chunk"
            )
        ],
        commits=[
            SimpleNamespace(
                sha=sha,
                tenant_id=tenant_id,
                repository_id=repo_id,
                committed_at=datetime.now(timezone.utc),
                created_at=datetime.now(timezone.utc),
            )
        ],
        scip_indexes=[
            SimpleNamespace(
                id=uuid.uuid4(),
                tenant_id=tenant_id,
                repository_id=repo_id,
                commit_sha=sha,
                scip_protobuf_storage_uri=storage_uri,
                symbols_count=sym_count,
                created_at=datetime.now(timezone.utc),
            )
        ],
        suggestions=suggestions,
    )

    @asynccontextmanager
    async def _fake_db(_tid: uuid.UUID):
        yield fake_session

    dev_token = _mint_jwt(private_key, tenant_id=tenant_id, user_id=user_id, role="DEVELOPER")

    try:
        with (
            mock.patch("app.refactoring.router.get_tenant_db_context", side_effect=_fake_db),
            mock.patch("app.refactoring.scip_service.get_tenant_db_context", side_effect=_fake_db),
            mock.patch("app.projects.access.is_project_member", mock.AsyncMock(return_value=True)),
        ):
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
                res_chunked = await ac.post(
                    f"/api/v1/refactoring/projects/{project_id}/analyze",
                    headers={"Authorization": f"Bearer {dev_token}"},
                    json={"repo_path": str(chunk_repo), "max_context_tokens": 256},
                )
                assert res_chunked.status_code == 200, res_chunked.text
                body = res_chunked.json()
                assert body["chunks_processed"] >= 2
                assert chunk_calls == body["chunks_processed"]
                assert len(suggestions) == 1

                # Overly complex monolithic file -> HTTP 422 CONTEXT_WINDOW_OVERFLOW
                res_complex = await ac.post(
                    f"/api/v1/refactoring/projects/{project_id}/analyze",
                    headers={"Authorization": f"Bearer {dev_token}"},
                    json={"repo_path": str(complex_repo), "target_symbol": "giant_dispatcher"},
                )
                assert res_complex.status_code == 422, res_complex.text
                detail = res_complex.json()["detail"]
                assert detail["code"] == "CONTEXT_WINDOW_OVERFLOW"
                assert detail["file_path"] == "monolith.py"
                assert len(suggestions) == 1  # No new suggestion persisted on overflow rejection
    finally:
        await app.state.refactoring_ai_client.aclose()
        app.state.jwks_client = orig_jwks
        app.state.refactoring_ai_client = orig_ai
        symbol_graph_registry.clear()


# ---------------------------------------------------------------------------
# 5. Strict ZDR / Local-Only policy enforcement via AIClientFactory
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_ai_client_factory_enforces_local_only_and_cloud_zdr_policies(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    symbol_graph_registry.clear()
    private_key, orig_jwks = _setup_jwks()
    orig_ai = getattr(app.state, "refactoring_ai_client", None)
    app.state.refactoring_ai_client = None

    tenant_id = uuid.uuid4()
    user_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    sha = "c" * 40

    repo_dir = _create_sample_python_repo(tmp_path / "policy_repo")
    raw_scip, sym_count = generate_python_scip_index(
        repo_dir, repo_name="acme/policy", commit_sha=sha
    )
    storage_uri = persist_scip_artifact(
        raw_scip,
        tenant_id=tenant_id,
        repository_id=repo_id,
        commit_sha=sha,
        storage_dir=str(tmp_path / "scip_policy"),
    )

    tenant_obj = SimpleNamespace(id=tenant_id, ai_processing_mode=AI_MODE_LOCAL_ONLY)
    fake_session = _InMemoryRefactoringSession(
        tenants=[tenant_obj],
        projects=[SimpleNamespace(id=project_id, tenant_id=tenant_id, name="Policy Proj")],
        repositories=[
            SimpleNamespace(
                id=repo_id, tenant_id=tenant_id, project_id=project_id, full_name="acme/policy"
            )
        ],
        commits=[
            SimpleNamespace(
                sha=sha,
                tenant_id=tenant_id,
                repository_id=repo_id,
                committed_at=datetime.now(timezone.utc),
                created_at=datetime.now(timezone.utc),
            )
        ],
        scip_indexes=[
            SimpleNamespace(
                id=uuid.uuid4(),
                tenant_id=tenant_id,
                repository_id=repo_id,
                commit_sha=sha,
                scip_protobuf_storage_uri=storage_uri,
                symbols_count=sym_count,
                created_at=datetime.now(timezone.utc),
            )
        ],
    )

    @asynccontextmanager
    async def _fake_db(_tid: uuid.UUID):
        yield fake_session

    dev_token = _mint_jwt(private_key, tenant_id=tenant_id, user_id=user_id, role="DEVELOPER")

    try:
        with (
            mock.patch("app.refactoring.router.get_tenant_db_context", side_effect=_fake_db),
            mock.patch("app.refactoring.scip_service.get_tenant_db_context", side_effect=_fake_db),
            mock.patch("app.projects.access.is_project_member", mock.AsyncMock(return_value=True)),
        ):
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
                # 1. local_only tenant requesting cloud_zdr -> 403 fail-closed
                r_cloud_denied = await ac.post(
                    f"/api/v1/refactoring/projects/{project_id}/analyze",
                    headers={"Authorization": f"Bearer {dev_token}"},
                    json={"repo_path": str(repo_dir), "ai_mode": "cloud_zdr"},
                )
                assert r_cloud_denied.status_code == 403
                assert r_cloud_denied.json()["detail"]["code"] == "AI_POLICY_VIOLATION"

                # 2. local_only tenant with WAN LOCAL_LLM_BASE_URL -> 403 fail-closed
                monkeypatch.setattr(settings, "LOCAL_LLM_BASE_URL", "https://api.openai.com/v1")
                r_wan_denied = await ac.post(
                    f"/api/v1/refactoring/projects/{project_id}/analyze",
                    headers={"Authorization": f"Bearer {dev_token}"},
                    json={"repo_path": str(repo_dir)},
                )
                assert r_wan_denied.status_code == 403

                # 3. local_only deterministic fallback -> 200 with zero WAN calls
                monkeypatch.setattr(settings, "LOCAL_LLM_BASE_URL", "http://127.0.0.1:11434/v1")
                monkeypatch.setattr(settings, "LOCAL_AI_FALLBACK_MODE", "deterministic")
                r_local_ok = await ac.post(
                    f"/api/v1/refactoring/projects/{project_id}/analyze",
                    headers={"Authorization": f"Bearer {dev_token}"},
                    json={"repo_path": str(repo_dir), "target_symbol": "calculate_tax"},
                )
                assert r_local_ok.status_code == 200, r_local_ok.text
                assert r_local_ok.json()["ai_processing_mode"] == AI_MODE_LOCAL_ONLY
                assert r_local_ok.json()["suggestions"][0]["status"] == "UNVERIFIED"

                # 4. cloud_zdr tenant missing credentials -> 400 fail-closed
                tenant_obj.ai_processing_mode = AI_MODE_CLOUD_ZDR
                monkeypatch.setattr(settings, "CLOUD_ZDR_LLM_BASE_URL", None)
                monkeypatch.setattr(settings, "CLOUD_ZDR_API_KEY", None)
                r_cloud_misconf = await ac.post(
                    f"/api/v1/refactoring/projects/{project_id}/analyze",
                    headers={"Authorization": f"Bearer {dev_token}"},
                    json={"repo_path": str(repo_dir)},
                )
                assert r_cloud_misconf.status_code == 400
                assert r_cloud_misconf.json()["detail"]["code"] == "AI_CLIENT_MISCONFIGURED"

                # 5. cloud_zdr tenant with ZDR headers verified
                zdr_requests: list[httpx.Request] = []

                async def _mock_zdr(request: httpx.Request) -> httpx.Response:
                    zdr_requests.append(request)
                    payload = {
                        "target_file": "billing/tax.py",
                        "target_symbol": "calculate_tax",
                        "rationale": "ZDR cloud refactoring.",
                        "proposed_diff": (
                            "--- a/billing/tax.py\n"
                            "+++ b/billing/tax.py\n"
                            "@@ -1,2 +1,3 @@\n"
                            " def calculate_tax(amount: float, rate: float, is_exempt: bool = False) -> float:\n"
                            "+    # ZDR validated\n"
                        ),
                        "generated_unit_tests": ("def test_zdr_tax() -> None:\n    assert True\n"),
                    }
                    return httpx.Response(
                        200,
                        json={"choices": [{"message": {"content": json.dumps(payload)}}]},
                        request=request,
                    )

                cloud_client = AIClientFactory.create(
                    AI_MODE_CLOUD_ZDR,
                    cloud_base_url="https://api.openai.com/v1",
                    cloud_api_key="sk-zdr-key",
                    transport=httpx.MockTransport(_mock_zdr),
                )
                assert isinstance(cloud_client, CloudZDRAIClient)
                app.state.refactoring_ai_client = cloud_client
                r_cloud_ok = await ac.post(
                    f"/api/v1/refactoring/projects/{project_id}/analyze",
                    headers={"Authorization": f"Bearer {dev_token}"},
                    json={"repo_path": str(repo_dir), "target_symbol": "calculate_tax"},
                )
                assert r_cloud_ok.status_code == 200, r_cloud_ok.text
                assert r_cloud_ok.json()["ai_processing_mode"] == AI_MODE_CLOUD_ZDR
                assert len(zdr_requests) == 1
                assert zdr_requests[0].headers["x-manta-zdr"] == "enforced"
                assert zdr_requests[0].headers["authorization"] == "Bearer sk-zdr-key"
                await cloud_client.aclose()
    finally:
        app.state.jwks_client = orig_jwks
        app.state.refactoring_ai_client = orig_ai
        symbol_graph_registry.clear()


@pytest.mark.asyncio
async def test_cloud_zdr_persistent_503_falls_back_deterministically_unless_disabled_or_401(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Persistent Cloud ZDR 503 degrades gracefully to deterministic SCIP-grounded proposal."""
    import asyncio as _asyncio
    from app.refactoring.proposal_service import generate_and_persist_refactoring_proposal

    async def _fast_sleep(_delay: float) -> None:
        return None

    monkeypatch.setattr(_asyncio, "sleep", _fast_sleep)

    repo_dir = _create_sample_python_repo(tmp_path / "outage_repo")
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    tenant_obj = SimpleNamespace(id=tenant_id, ai_processing_mode=AI_MODE_CLOUD_ZDR)
    fake_session = _InMemoryRefactoringSession(
        tenants=[tenant_obj],
        projects=[],
        repositories=[],
        commits=[],
        scip_indexes=[],
    )

    async def _always_503(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, text="upstream overloaded", request=request)

    async def _always_401(request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, text="invalid api key", request=request)

    # 1. Persistent 503 with fallback enabled -> succeeds with deterministic proposal
    monkeypatch.setattr(settings, "CLOUD_ZDR_FALLBACK_TO_LOCAL_ON_OUTAGE", True)
    client_503 = AIClientFactory.create(
        AI_MODE_CLOUD_ZDR,
        cloud_base_url="https://llm.example/v1",
        cloud_api_key="sk-test",
        llm_model="gemini-primary",
        llm_fallback_model="gemini-fallback",
        transport=httpx.MockTransport(_always_503),
    )
    try:
        (
            _analysis,
            suggestion,
            _debt,
            eff_mode,
            chunks,
            _rej,
        ) = await generate_and_persist_refactoring_proposal(
            fake_session,  # type: ignore[arg-type]
            tenant_id=tenant_id,
            project_id=project_id,
            repository_id=repo_id,
            repo_full_name="acme/outage-repo",
            commit_sha="a" * 40,
            graph=None,
            repo_path=repo_dir,
            target_symbol="calculate_tax",
            ai_client=client_503,
        )
        assert eff_mode == AI_MODE_CLOUD_ZDR
        assert chunks >= 1
        assert suggestion.status == "UNVERIFIED"
        assert "--- " in suggestion.proposed_diff and "@@ " in suggestion.proposed_diff
        assert "def test_" in suggestion.generated_unit_tests
    finally:
        await client_503.aclose()

    # 2. Persistent 503 with fallback disabled -> raises HTTPStatusError
    monkeypatch.setattr(settings, "CLOUD_ZDR_FALLBACK_TO_LOCAL_ON_OUTAGE", False)
    client_503_strict = AIClientFactory.create(
        AI_MODE_CLOUD_ZDR,
        cloud_base_url="https://llm.example/v1",
        cloud_api_key="sk-test",
        llm_model="gemini-primary",
        transport=httpx.MockTransport(_always_503),
    )
    try:
        with pytest.raises(httpx.HTTPStatusError) as exc_info:
            await generate_and_persist_refactoring_proposal(
                fake_session,  # type: ignore[arg-type]
                tenant_id=tenant_id,
                project_id=project_id,
                repository_id=repo_id,
                repo_full_name="acme/outage-repo",
                commit_sha="a" * 40,
                graph=None,
                repo_path=repo_dir,
                target_symbol="calculate_tax",
                ai_client=client_503_strict,
            )
        assert exc_info.value.response.status_code == 503
    finally:
        await client_503_strict.aclose()

    # 3. Non-transient 401 with fallback enabled -> STILL raises HTTPStatusError
    monkeypatch.setattr(settings, "CLOUD_ZDR_FALLBACK_TO_LOCAL_ON_OUTAGE", True)
    client_401 = AIClientFactory.create(
        AI_MODE_CLOUD_ZDR,
        cloud_base_url="https://llm.example/v1",
        cloud_api_key="bad-key",
        llm_model="gemini-primary",
        transport=httpx.MockTransport(_always_401),
    )
    try:
        with pytest.raises(httpx.HTTPStatusError) as exc_401:
            await generate_and_persist_refactoring_proposal(
                fake_session,  # type: ignore[arg-type]
                tenant_id=tenant_id,
                project_id=project_id,
                repository_id=repo_id,
                repo_full_name="acme/outage-repo",
                commit_sha="a" * 40,
                graph=None,
                repo_path=repo_dir,
                target_symbol="calculate_tax",
                ai_client=client_401,
            )
        assert exc_401.value.response.status_code == 401
    finally:
        await client_401.aclose()
