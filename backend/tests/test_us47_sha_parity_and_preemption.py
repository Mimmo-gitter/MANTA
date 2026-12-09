"""TASK-321-2 (SCRUM-586 / US-47): SHA mismatch abort, arq:queue:high preemption & post-reindex pass."""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
import uuid

from httpx import ASGITransport, AsyncClient
import pytest

from app.config import settings
from app.main import app
from app.refactoring.scip_indexer import generate_python_scip_index, persist_scip_artifact
from app.refactoring.scip_service import execute_refactoring_analysis
from app.refactoring.symbol_graph import InMemorySymbolGraph, symbol_graph_registry
from tests.test_refactoring_parity_guard import (
    _create_jwt,
    _create_sample_python_repo,
    _InMemoryQueueRedis,
    _InMemoryTenantSession,
    _new_sha,
    _setup_auth_and_redis,
)
from workers.worker import (
    QUEUE_DEFAULT,
    QUEUE_HIGH,
    ack_job,
    enqueue_job,
    fetch_next_job,
    serialize_job_payload,
)

pytestmark = pytest.mark.usefixtures("bypass_project_abac")


@pytest.mark.asyncio
async def test_sha_mismatch_aborts_409_preempts_default_queue_and_passes_post_reindex(
    tmp_path: Path,
) -> None:
    """
    End-to-end integration verification for TASK-321-2:
    1. Enqueue 10 default jobs into `arq:queue:default`.
    2. Call POST /api/v1/refactoring/projects/{id}/analyze with stale ScipIndex (sha1 != sha2).
    3. Verify HTTP 409 SCIP_INDEX_STALE, 0 CodeAnalysis rows, and `scip.index` queued on `arq:queue:high`.
    4. Verify worker `fetch_next_job` preempts `arq:queue:default` and pops `scip.index` first.
    5. Execute re-index to `sha2`, then re-call analyze and verify HTTP 200 post-reindex pass.
    """
    symbol_graph_registry.clear()
    tenant_id = uuid.uuid4()
    user_id = uuid.uuid4()
    project_id = uuid.uuid4()
    repo_id = uuid.uuid4()
    sha1 = _new_sha()
    sha2 = _new_sha()
    now = datetime.now(timezone.utc)

    repo_dir = _create_sample_python_repo(tmp_path / "us47_repo")
    scip_storage = tmp_path / "us47_scip"
    old_storage = settings.SCIP_STORAGE_DIR
    settings.SCIP_STORAGE_DIR = str(scip_storage)

    fake_redis = _InMemoryQueueRedis()
    private_key, orig_jwks, orig_redis = _setup_auth_and_redis(fake_redis)
    token = _create_jwt(private_key, tenant_id=tenant_id, user_id=user_id, role="DEVELOPER")

    scip_indexes: list[SimpleNamespace] = [
        SimpleNamespace(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            repository_id=repo_id,
            commit_sha=sha1,
            scip_protobuf_storage_uri="local://stale.scip",
            symbols_count=3,
            created_at=now,
        )
    ]
    code_analyses: list[SimpleNamespace] = []
    commits = [
        SimpleNamespace(
            sha=sha2,
            tenant_id=tenant_id,
            repository_id=repo_id,
            committed_at=now,
            created_at=now,
        )
    ]
    projects = [SimpleNamespace(id=project_id, tenant_id=tenant_id, name="US47 Project")]
    repositories = [
        SimpleNamespace(
            id=repo_id,
            tenant_id=tenant_id,
            project_id=project_id,
            full_name="acme/us47-service",
        )
    ]

    @asynccontextmanager
    async def _mock_tenant_ctx(_tid: uuid.UUID):
        yield _InMemoryTenantSession(
            projects=projects,
            repositories=repositories,
            commits=commits,
            scip_indexes=scip_indexes,
            code_analyses=code_analyses,
        )

    try:
        # 1. Seed 10 default jobs into arq:queue:default
        for idx in range(10):
            env = serialize_job_payload(
                job_id=f"default-backlog-{idx}",
                tenant_id=str(tenant_id),
                priority="default",
                job_type="webhook.process",
                payload={"seq": idx},
                provider="github",
            )
            await enqueue_job(fake_redis, env, priority="default")
        assert await fake_redis.llen(QUEUE_DEFAULT) == 10
        assert await fake_redis.llen(QUEUE_HIGH) == 0

        with (
            mock.patch(
                "app.refactoring.router.get_tenant_db_context", side_effect=_mock_tenant_ctx
            ),
            mock.patch(
                "app.refactoring.scip_service.get_tenant_db_context", side_effect=_mock_tenant_ctx
            ),
            mock.patch(
                "app.refactoring.router.execute_refactoring_analysis",
                wraps=execute_refactoring_analysis,
            ) as exec_spy,
        ):
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
                resp_409 = await ac.post(
                    f"/api/v1/refactoring/projects/{project_id}/analyze",
                    headers={"Authorization": f"Bearer {token}"},
                    json={"repo_path": str(repo_dir)},
                )

                # 2. Assert HTTP 409 SHA mismatch abort & skipped analysis
                assert resp_409.status_code == 409, resp_409.text
                detail = resp_409.json()["detail"]
                assert detail["code"] == "SCIP_INDEX_STALE"
                assert detail["scip_index_metadata_sha"] == sha1
                assert detail["repository_head_sha"] == sha2
                assert detail["queue"] == QUEUE_HIGH
                assert detail["reindex_job_id"]
                assert exec_spy.call_count == 0
                assert code_analyses == []

                # 3. Verify arq:queue:high preemption ahead of all 10 arq:queue:default jobs
                assert await fake_redis.llen(QUEUE_HIGH) == 1
                assert await fake_redis.llen(QUEUE_DEFAULT) == 10
                fetched = await fetch_next_job(fake_redis, "us47-worker-1", poll_timeout=0.0)
                assert fetched is not None
                source_queue, raw_job, parsed = fetched
                assert source_queue == QUEUE_HIGH
                assert parsed["job_type"] == "scip.index"
                assert parsed["priority"] == "high"
                assert parsed["payload"]["commit_sha"] == sha2
                assert await ack_job(fake_redis, "us47-worker-1", raw_job) == 1
                assert await fake_redis.llen(QUEUE_HIGH) == 0
                assert await fake_redis.llen(QUEUE_DEFAULT) == 10

                # 4. Simulate high-priority scip.index completing for sha2
                raw_bytes, sym_count = generate_python_scip_index(
                    repo_dir, repo_name="acme/us47-service", commit_sha=sha2
                )
                storage_uri = persist_scip_artifact(
                    raw_bytes,
                    tenant_id=tenant_id,
                    repository_id=repo_id,
                    commit_sha=sha2,
                    storage_dir=str(scip_storage),
                )
                symbol_graph_registry.put(
                    tenant_id=tenant_id,
                    repository_id=repo_id,
                    commit_sha=sha2,
                    graph=InMemorySymbolGraph.from_protobuf_bytes(raw_bytes, commit_sha=sha2),
                )
                scip_indexes.append(
                    SimpleNamespace(
                        id=uuid.uuid4(),
                        tenant_id=tenant_id,
                        repository_id=repo_id,
                        commit_sha=sha2,
                        scip_protobuf_storage_uri=storage_uri,
                        symbols_count=sym_count,
                        created_at=datetime.now(timezone.utc),
                    )
                )

                # 5. Re-run analyze -> parity guard passes and returns HTTP 200
                resp_200 = await ac.post(
                    f"/api/v1/refactoring/projects/{project_id}/analyze",
                    headers={"Authorization": f"Bearer {token}"},
                    json={"repo_path": str(repo_dir)},
                )

        assert resp_200.status_code == 200, resp_200.text
        body = resp_200.json()
        assert body["commit_sha"] == sha2
        assert len(code_analyses) == 1
        assert code_analyses[0].commit_sha == sha2
    finally:
        settings.SCIP_STORAGE_DIR = old_storage
        app.state.jwks_client = orig_jwks
        app.state.scip_redis = orig_redis
        symbol_graph_registry.clear()


@pytest.mark.asyncio
async def test_multiple_high_priority_jobs_drain_before_default_fifo_order() -> None:
    """Multiple `arq:queue:high` jobs drain in FIFO order before any `arq:queue:default` job."""
    fake_redis = _InMemoryQueueRedis()
    tenant_id = str(uuid.uuid4())
    for i in range(3):
        env = serialize_job_payload(
            job_id=f"def-{i}",
            tenant_id=tenant_id,
            priority="default",
            job_type="webhook.process",
            payload={"idx": i},
            provider="github",
        )
        await enqueue_job(fake_redis, env, priority="default")
    for j in range(2):
        env = serialize_job_payload(
            job_id=f"high-{j}",
            tenant_id=tenant_id,
            priority="high",
            job_type="scip.index",
            payload={"idx": j},
            provider="github",
        )
        await enqueue_job(fake_redis, env, priority="high")

    drained_ids: list[str] = []
    for _ in range(5):
        fetched = await fetch_next_job(fake_redis, "us47-worker-fifo", poll_timeout=0.0)
        assert fetched is not None
        _queue, raw, parsed = fetched
        drained_ids.append(parsed["job_id"])
        await ack_job(fake_redis, "us47-worker-fifo", raw)

    assert drained_ids == ["high-0", "high-1", "def-0", "def-1", "def-2"]
