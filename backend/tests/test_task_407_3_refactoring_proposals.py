"""TASK-407-3 (SCRUM-620 / US-54): SCIP Caller Grounding, UNVERIFIED Status, 409 Parity Guard & ZDR/Local Policy Tests.

Verifies:
1. Every referenced SCIP caller in generated refactoring proposal context exists in the
   repository's `InMemorySymbolGraph` (SCIP caller grounding).
2. Newly synthesized `RefactoringSuggestion` records always start with `status == "UNVERIFIED"`.
3. Commit SHA mismatch aborts `POST /api/v1/refactoring/projects/{id}/analyze` with HTTP 409
   (`SCIP_INDEX_STALE`), enqueues a high-priority SCIP re-index job, and never calls the LLM.
4. `local_only` policy blocks external WAN endpoints (0 outbound calls), while `cloud_zdr`
   enforces ZDR headers.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
import uuid

import httpx
from httpx import ASGITransport, AsyncClient
import pytest

from app.ai.client_factory import (
    AI_MODE_CLOUD_ZDR,
    AI_MODE_LOCAL_ONLY,
    CloudZDRAIClient,
    LocalAIClient,
    LocalOnlyPolicyViolationError,
    create_ai_client,
)
from app.db.models.models import CodeAnalysis, RefactoringSuggestion
from app.main import app
from app.refactoring.proposal_service import build_scip_treesitter_context
from app.refactoring.scip_indexer import generate_python_scip_index
from app.refactoring.scip_service import persist_scip_artifact, symbol_graph_registry
from app.refactoring.symbol_graph import InMemorySymbolGraph
from tests.test_refactoring_proposal_service import (
    _InMemoryRefactoringSession,
    _create_sample_python_repo,
    _mint_jwt,
    _setup_jwks,
)


def test_scip_caller_grounding_every_referenced_caller_exists_in_graph(tmp_path: Path) -> None:
    """Every caller referenced in proposal context units must exist in the SCIP symbol graph."""
    repo_dir = _create_sample_python_repo(tmp_path / "grounding_repo")
    sha = "1" * 40
    raw_scip, _ = generate_python_scip_index(
        repo_dir, repo_name="acme/billing-service", commit_sha=sha
    )
    graph = InMemorySymbolGraph.from_protobuf_bytes(raw_scip, commit_sha=sha)

    units, _, _, _ = build_scip_treesitter_context(
        graph=graph,
        repo_path=repo_dir,
        target_symbol="calculate_tax",
        repo_full_name="acme/billing-service",
    )
    assert len(units) >= 1
    primary = units[0]
    assert len(primary.callers) >= 1

    # Every referenced caller must exist in the SCIP graph and be a real caller of target_symbol
    graph_callers = {node.symbol: node for node in graph.get_callers(primary.symbol_id)}
    for caller_ctx in primary.callers:
        assert caller_ctx.symbol in graph_callers, (
            f"Referenced caller {caller_ctx.symbol} not grounded in SCIP graph"
        )
        node = graph_callers[caller_ctx.symbol]
        assert caller_ctx.file_path == node.file_path
        assert caller_ctx.line == node.line


@pytest.mark.asyncio
async def test_analyze_initial_status_is_unverified_and_grounded_in_scip(tmp_path: Path) -> None:
    """POST /analyze persists RefactoringSuggestion with initial status='UNVERIFIED'."""
    symbol_graph_registry.clear()
    private_key, orig_jwks = _setup_jwks()
    orig_ai = getattr(app.state, "refactoring_ai_client", None)

    tenant_id = uuid.uuid4()
    user_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    sha = "a" * 40

    repo_dir = _create_sample_python_repo(tmp_path / "unverified_repo")
    raw_scip, sym_count = generate_python_scip_index(
        repo_dir, repo_name="acme/billing-service", commit_sha=sha
    )
    storage_uri = persist_scip_artifact(
        raw_scip,
        tenant_id=tenant_id,
        repository_id=repo_id,
        commit_sha=sha,
        storage_dir=str(tmp_path / "scip_store"),
    )
    graph = InMemorySymbolGraph.from_protobuf_bytes(raw_scip, commit_sha=sha)
    symbol_graph_registry.put(
        tenant_id=tenant_id, repository_id=repo_id, commit_sha=sha, graph=graph
    )

    prompts: list[str] = []

    async def _mock_llm(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        prompts.append(body["messages"][-1]["content"])
        payload = {
            "target_file": "billing/tax.py",
            "target_symbol": "calculate_tax",
            "rationale": "Simplify rate cap while preserving InvoiceService.finalize_total.",
            "proposed_diff": (
                "--- a/billing/tax.py\n"
                "+++ b/billing/tax.py\n"
                "@@ -4,4 +4,3 @@ def calculate_tax(amount: float, rate: float, is_exempt: bool = False) -> float:\n"
                "     if is_exempt:\n"
                "         return 0.0\n"
                "-    if rate > 0.5:\n"
                "-        return round(amount * 0.5, 2)\n"
                "+    return round(amount * min(rate, 0.5), 2)\n"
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
        transport=httpx.MockTransport(_mock_llm),
    )

    code_analyses: list[CodeAnalysis] = []
    suggestions: list[RefactoringSuggestion] = []
    fake_session = _InMemoryRefactoringSession(
        tenants=[SimpleNamespace(id=tenant_id, ai_processing_mode=AI_MODE_LOCAL_ONLY)],
        projects=[SimpleNamespace(id=project_id, tenant_id=tenant_id, name="Billing")],
        repositories=[
            SimpleNamespace(
                id=repo_id,
                tenant_id=tenant_id,
                project_id=project_id,
                full_name="acme/billing-service",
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
        code_analyses=code_analyses,
        suggestions=suggestions,
    )

    @asynccontextmanager
    async def _fake_db(_tid: uuid.UUID):
        yield fake_session

    token = _mint_jwt(private_key, tenant_id=tenant_id, user_id=user_id, role="DEVELOPER")

    try:
        with (
            mock.patch("app.refactoring.router.get_tenant_db_context", side_effect=_fake_db),
            mock.patch("app.refactoring.scip_service.get_tenant_db_context", side_effect=_fake_db),
            mock.patch("app.projects.access.is_project_member", mock.AsyncMock(return_value=True)),
        ):
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
                resp = await ac.post(
                    f"/api/v1/refactoring/projects/{project_id}/analyze",
                    headers={"Authorization": f"Bearer {token}"},
                    json={"repo_path": str(repo_dir), "target_symbol": "calculate_tax"},
                )
        assert resp.status_code == 200, resp.text
        data = resp.json()
        assert len(data["suggestions"]) == 1
        assert data["suggestions"][0]["status"] == "UNVERIFIED"
        assert len(suggestions) == 1
        assert suggestions[0].status == "UNVERIFIED"
        assert len(prompts) == 1
        assert "finalize_total" in prompts[0]
    finally:
        app.state.jwks_client = orig_jwks
        app.state.refactoring_ai_client = orig_ai
        symbol_graph_registry.clear()


@pytest.mark.asyncio
async def test_sha_mismatch_aborts_with_409_triggers_high_priority_reindex_and_skips_llm(
    tmp_path: Path,
) -> None:
    """SHA mismatch on /analyze aborts with HTTP 409, enqueues high-priority re-index, 0 LLM calls."""
    symbol_graph_registry.clear()
    private_key, orig_jwks = _setup_jwks()
    orig_ai = getattr(app.state, "refactoring_ai_client", None)

    tenant_id = uuid.uuid4()
    user_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    indexed_sha = "1" * 40
    head_sha = "2" * 40

    llm_called = False

    async def _fail_if_called(request: httpx.Request) -> httpx.Response:
        nonlocal llm_called
        llm_called = True
        return httpx.Response(500, request=request)

    app.state.refactoring_ai_client = LocalAIClient(
        base_url="http://127.0.0.1:11434/v1",
        transport=httpx.MockTransport(_fail_if_called),
    )

    fake_session = _InMemoryRefactoringSession(
        tenants=[SimpleNamespace(id=tenant_id, ai_processing_mode=AI_MODE_LOCAL_ONLY)],
        projects=[SimpleNamespace(id=project_id, tenant_id=tenant_id, name="Billing")],
        repositories=[
            SimpleNamespace(
                id=repo_id,
                tenant_id=tenant_id,
                project_id=project_id,
                full_name="acme/billing-service",
            )
        ],
        commits=[
            SimpleNamespace(
                sha=head_sha,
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
                commit_sha=indexed_sha,
                scip_protobuf_storage_uri=str(tmp_path / "stale.scip"),
                symbols_count=12,
                created_at=datetime.now(timezone.utc),
            )
        ],
    )

    @asynccontextmanager
    async def _fake_db(_tid: uuid.UUID):
        yield fake_session

    enqueue_calls: list[dict] = []

    async def _fake_enqueue(**kwargs):  # noqa: ANN003
        enqueue_calls.append(kwargs)
        return {
            "job_id": "scip-high-job-409",
            "commit_sha": kwargs["commit_sha"],
            "priority": kwargs["priority"],
            "queue": "arq:queue:high",
        }

    token = _mint_jwt(private_key, tenant_id=tenant_id, user_id=user_id, role="DEVELOPER")

    try:
        with (
            mock.patch("app.refactoring.router.get_tenant_db_context", side_effect=_fake_db),
            mock.patch("app.refactoring.scip_service.get_tenant_db_context", side_effect=_fake_db),
            mock.patch("app.projects.access.is_project_member", mock.AsyncMock(return_value=True)),
            mock.patch(
                "app.refactoring.router.enqueue_scip_index_job",
                side_effect=_fake_enqueue,
            ),
        ):
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
                resp = await ac.post(
                    f"/api/v1/refactoring/projects/{project_id}/analyze",
                    headers={"Authorization": f"Bearer {token}"},
                    json={"repo_path": str(tmp_path), "target_symbol": "calculate_tax"},
                )
        assert resp.status_code == 409, resp.text
        detail = resp.json()["detail"]
        assert detail["code"] == "SCIP_INDEX_STALE"
        assert detail["reindex_job_id"] == "scip-high-job-409"
        assert detail["queue"] == "arq:queue:high"
        assert detail["repository_head_sha"] == head_sha
        assert detail["scip_index_metadata_sha"] == indexed_sha
        assert detail["reindex_jobs"][0]["priority"] == "high"
        assert len(enqueue_calls) == 1
        assert enqueue_calls[0]["priority"] == "high"
        assert llm_called is False
    finally:
        app.state.jwks_client = orig_jwks
        app.state.refactoring_ai_client = orig_ai
        symbol_graph_registry.clear()


@pytest.mark.asyncio
async def test_local_only_blocks_external_calls_and_cloud_zdr_enforces_zdr_headers() -> None:
    """local_only blocks outbound WAN calls; cloud_zdr uses CloudZDRAIClient with ZDR headers."""
    with pytest.raises(LocalOnlyPolicyViolationError):
        create_ai_client(
            AI_MODE_LOCAL_ONLY,
            local_base_url="https://api.openai.com/v1",
        )

    captured_headers: dict[str, str] = {}

    async def _mock_zdr(request: httpx.Request) -> httpx.Response:
        captured_headers.update({k.lower(): v for k, v in request.headers.items()})
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": "{}"}}]},
            request=request,
        )

    zdr_client = create_ai_client(
        AI_MODE_CLOUD_ZDR,
        cloud_base_url="https://zdr-gateway.internal/v1",
        cloud_api_key="zdr-test-key",
        transport=httpx.MockTransport(_mock_zdr),
    )
    assert isinstance(zdr_client, CloudZDRAIClient)
    async with zdr_client:
        await zdr_client.chat_complete([{"role": "user", "content": "refactor"}])
    assert captured_headers.get("x-manta-ai-mode") == AI_MODE_CLOUD_ZDR
    assert captured_headers.get("x-manta-zdr") == "enforced"
