"""SCRUM-582 (TASK-320-1), SCRUM-585 (TASK-321-1) & SCRUM-617 (TASK-407-1): SCIP persistence, shallow clone, parity guard & refactoring service."""

from __future__ import annotations

import asyncio
import base64
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from dataclasses import dataclass
from datetime import datetime, timezone
import logging
import os
from pathlib import Path
import re
import tempfile
from typing import Any, Optional
from urllib.parse import urlparse
import uuid

from sqlalchemy import desc, func, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.client_factory import BaseAIClient
from app.config import settings
from app.db.models.models import (
    CodeAnalysis,
    Commit,
    Integration,
    PullRequest,
    RefactoringSuggestion,
    Repository,
    ScipIndex,
)
from app.db.session import get_tenant_db_context
from app.integrations.credentials import decrypt_integration_credentials
from app.observability.tracing import inject_trace_carrier
from app.refactoring.proposal_service import (
    compute_tech_debt_score,
    extract_repo_treesitter_symbols,
    generate_and_persist_refactoring_proposal,
    get_graph_coupling_stats,
    upsert_code_analysis,
)
from app.refactoring.schemas import (
    RefactoringAnalysisResponse,
    RefactoringSuggestionItem,
    RepositoryAnalysisResultItem,
)
from app.refactoring.scip_indexer import (
    INDEXER_VERSION,
    generate_python_scip_index,
    persist_scip_artifact,
)
from app.refactoring.symbol_graph import (
    InMemorySymbolGraph,
    SymbolGraphRegistry,
    symbol_graph_registry,
)
from app.webhooks.enqueue import get_redis
from workers.worker import (
    QUEUE_DEFAULT,
    QUEUE_HIGH,
    enqueue_job,
    serialize_job_payload,
)

logger = logging.getLogger("app.refactoring.scip_service")

SCIP_INDEX_JOB_TYPE = "scip.index"
ZERO_COMMIT_SHA = "0" * 40
_GITHUB_FULL_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$")
_COMMIT_SHA_RE = re.compile(r"^[0-9a-fA-F]{40}$")


class ScipCloneError(RuntimeError):
    """Raised when an authenticated shallow GitHub clone fails."""


def normalize_commit_sha(raw: Optional[str]) -> Optional[str]:
    """Normalize a commit SHA string to lowercase stripped form (max 40 chars)."""
    if raw is None:
        return None
    cleaned = raw.strip().lower()
    return cleaned[:40] if cleaned else None


@dataclass(frozen=True, slots=True)
class RepositoryScipParity:
    """Parity evaluation between a repository's HEAD SHA and persisted SCIP index metadata."""

    repository_id: uuid.UUID
    project_id: uuid.UUID
    full_name: str
    repository_head_sha: str
    scip_index_metadata_sha: Optional[str]
    scip_index_id: Optional[uuid.UUID]
    scip_storage_uri: Optional[str]
    symbols_count: int
    freshness: str

    @property
    def is_parity_valid(self) -> bool:
        return (
            self.scip_index_metadata_sha is not None
            and self.repository_head_sha == self.scip_index_metadata_sha
        )


async def enqueue_scip_index_job(
    *,
    tenant_id: uuid.UUID,
    repository_id: uuid.UUID,
    commit_sha: str,
    priority: str = "default",
    repo_path: Optional[str] = None,
    scip_protobuf_b64: Optional[str] = None,
    reason: Optional[str] = None,
    redis_client: Optional[Any] = None,
) -> dict[str, Any]:
    """
    Enqueue a `scip.index` job onto `arq:queue:default` or `arq:queue:high`.

    Designed to be reused by both `/refactoring-verification` manual triggers (SCRUM-583)
    and high-priority SHA-mismatch re-indexing guards (SCRUM-585).
    """
    norm_priority = priority.strip().lower() if isinstance(priority, str) else "default"
    if norm_priority not in ("default", "high"):
        raise ValueError(f"Unsupported SCIP queue priority: {priority!r}")

    job_id = str(uuid.uuid4())
    payload: dict[str, Any] = {
        "repository_id": str(repository_id),
        "commit_sha": commit_sha,
    }
    if repo_path:
        payload["repo_path"] = repo_path
    if scip_protobuf_b64:
        payload["scip_protobuf_b64"] = scip_protobuf_b64
    if reason:
        payload["reason"] = reason

    carrier = inject_trace_carrier()
    envelope = serialize_job_payload(
        job_id=job_id,
        tenant_id=str(tenant_id),
        priority=norm_priority,
        job_type=SCIP_INDEX_JOB_TYPE,
        payload=payload,
        provider="github",
        traceparent=carrier.get("traceparent"),
        tracestate=carrier.get("tracestate"),
    )
    client = redis_client or get_redis()
    await enqueue_job(client, envelope, priority=norm_priority)
    return {
        "job_id": job_id,
        "repository_id": repository_id,
        "commit_sha": commit_sha,
        "priority": norm_priority,
        "queue": QUEUE_HIGH if norm_priority == "high" else QUEUE_DEFAULT,
    }


async def upsert_scip_index(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    repository_id: uuid.UUID,
    commit_sha: str,
    storage_uri: str,
    symbols_count: int,
    indexer_version: str = INDEXER_VERSION,
) -> ScipIndex:
    """Idempotently persist or update a `ScipIndex` row keyed by `(repository_id, commit_sha)`."""
    now = datetime.now(timezone.utc)
    stmt = (
        pg_insert(ScipIndex)
        .values(
            tenant_id=tenant_id,
            repository_id=repository_id,
            commit_sha=commit_sha,
            scip_protobuf_storage_uri=storage_uri,
            symbols_count=int(symbols_count),
            indexer_version=indexer_version,
            created_at=now,
        )
        .on_conflict_do_update(
            constraint="uq_repo_commit_scip",
            set_={
                "scip_protobuf_storage_uri": storage_uri,
                "symbols_count": int(symbols_count),
                "indexer_version": indexer_version,
                "created_at": now,
            },
        )
        .returning(ScipIndex)
    )
    result = await db.execute(stmt)
    return result.scalar_one()


def _scrub_git_secret(text: str, access_token: Optional[str]) -> str:
    if not text:
        return text
    cleaned = text
    if access_token:
        cleaned = cleaned.replace(access_token, "[REDACTED]")
        basic = base64.b64encode(f"x-access-token:{access_token}".encode("utf-8")).decode("ascii")
        cleaned = cleaned.replace(basic, "[REDACTED]")
    return cleaned


def _build_git_clone_env(remote_url: str, access_token: Optional[str]) -> dict[str, str]:
    """Build sanitized git subprocess environment passing auth strictly via GIT_CONFIG_* env."""
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    if access_token and access_token.strip():
        parsed = urlparse(remote_url)
        if parsed.scheme.lower() in ("http", "https") and parsed.netloc:
            basic = base64.b64encode(
                f"x-access-token:{access_token.strip()}".encode("utf-8")
            ).decode("ascii")
            origin_prefix = f"{parsed.scheme}://{parsed.netloc}/"
            env["GIT_CONFIG_COUNT"] = "1"
            env["GIT_CONFIG_KEY_0"] = f"http.{origin_prefix}.extraheader"
            env["GIT_CONFIG_VALUE_0"] = f"AUTHORIZATION: basic {basic}"
    return env


def _resolve_github_remote_url(repo_full_name: str, github_base_url: Optional[str] = None) -> str:
    if ".." in repo_full_name or not _GITHUB_FULL_NAME_RE.match(repo_full_name.strip()):
        raise ScipCloneError(f"Invalid GitHub repository full_name: {repo_full_name!r}")

    cleaned_name = repo_full_name.strip()
    base = (github_base_url or settings.SCIP_GITHUB_BASE_URL or "https://github.com").strip()
    if base.startswith(("http://", "https://")):
        return f"{base.rstrip('/')}/{cleaned_name}.git"
    if base.startswith("file://"):
        return base if base.endswith(".git") else f"{base.rstrip('/')}/{cleaned_name}.git"

    local_base = Path(base)
    if local_base.is_dir():
        if local_base.name.endswith(".git"):
            return str(local_base)
        dot_git = local_base / f"{cleaned_name}.git"
        if dot_git.exists():
            return str(dot_git)
        direct = local_base / cleaned_name
        if direct.exists():
            return str(direct)
    raise ScipCloneError(f"Unsupported GitHub base URL for shallow clone: {base!r}")


async def _run_git(
    args: list[str],
    *,
    cwd: Optional[Path] = None,
    env: dict[str, str],
    timeout_seconds: float,
    access_token: Optional[str] = None,
) -> str:
    proc = await asyncio.create_subprocess_exec(
        "git",
        *args,
        cwd=str(cwd) if cwd is not None else None,
        env=env,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout_b, stderr_b = await asyncio.wait_for(proc.communicate(), timeout=timeout_seconds)
    except asyncio.TimeoutError as exc:
        proc.kill()
        await proc.wait()
        raise ScipCloneError(f"git {args[0]} timed out after {timeout_seconds}s") from exc

    stdout = stdout_b.decode("utf-8", errors="replace").strip()
    stderr = stderr_b.decode("utf-8", errors="replace").strip()
    if proc.returncode != 0:
        safe_err = _scrub_git_secret(stderr or stdout, access_token)
        raise ScipCloneError(f"git {args[0]} failed (exit={proc.returncode}): {safe_err[:500]}")
    return stdout


@asynccontextmanager
async def shallow_clone_github_repository(
    *,
    repo_full_name: str,
    commit_sha: Optional[str] = None,
    default_branch: str = "main",
    access_token: Optional[str] = None,
    github_base_url: Optional[str] = None,
    timeout_seconds: Optional[float] = None,
    parent_dir: Path | str | None = None,
    world_readable: bool = False,
) -> AsyncIterator[tuple[Path, str]]:
    """
    Create an authenticated shallow (`--depth 1`) checkout of a GitHub repository in a temporary
    directory and yield `(clone_path, resolved_head_sha)`, always cleaning up on exit.
    """
    remote_url = _resolve_github_remote_url(repo_full_name, github_base_url=github_base_url)
    env = _build_git_clone_env(remote_url, access_token)
    timeout = float(
        timeout_seconds if timeout_seconds is not None else settings.SCIP_CLONE_TIMEOUT_SECONDS
    )
    norm_sha = normalize_commit_sha(commit_sha)
    has_target_sha = bool(
        norm_sha and norm_sha != ZERO_COMMIT_SHA and _COMMIT_SHA_RE.match(norm_sha)
    )
    branch = (default_branch or "main").strip() or "main"

    tmp_parent: Optional[str] = None
    if parent_dir is not None:
        parent_path = Path(parent_dir)
        parent_path.mkdir(parents=True, exist_ok=True)
        tmp_parent = str(parent_path)

    with tempfile.TemporaryDirectory(
        prefix="manta-scip-clone-",
        dir=tmp_parent,
        ignore_cleanup_errors=True,
    ) as tmp_dir:
        if world_readable:
            with suppress(OSError):
                os.chmod(tmp_dir, 0o755)
        clone_dir = Path(tmp_dir) / "repo"
        cloned_exact = False
        if has_target_sha and norm_sha is not None:
            clone_dir.mkdir(parents=True, exist_ok=True)
            try:
                await _run_git(
                    ["init"],
                    cwd=clone_dir,
                    env=env,
                    timeout_seconds=timeout,
                    access_token=access_token,
                )
                await _run_git(
                    ["remote", "add", "origin", remote_url],
                    cwd=clone_dir,
                    env=env,
                    timeout_seconds=timeout,
                    access_token=access_token,
                )
                await _run_git(
                    ["fetch", "--depth", "1", "--no-tags", "origin", norm_sha],
                    cwd=clone_dir,
                    env=env,
                    timeout_seconds=timeout,
                    access_token=access_token,
                )
                await _run_git(
                    ["checkout", "--detach", "FETCH_HEAD"],
                    cwd=clone_dir,
                    env=env,
                    timeout_seconds=timeout,
                    access_token=access_token,
                )
                cloned_exact = True
            except ScipCloneError:
                import shutil

                shutil.rmtree(clone_dir, ignore_errors=True)

        if not cloned_exact:
            try:
                await _run_git(
                    [
                        "clone",
                        "--depth",
                        "1",
                        "--no-tags",
                        "--single-branch",
                        "--branch",
                        branch,
                        remote_url,
                        str(clone_dir),
                    ],
                    env=env,
                    timeout_seconds=timeout,
                    access_token=access_token,
                )
            except ScipCloneError:
                import shutil

                shutil.rmtree(clone_dir, ignore_errors=True)
                await _run_git(
                    ["clone", "--depth", "1", "--no-tags", remote_url, str(clone_dir)],
                    env=env,
                    timeout_seconds=timeout,
                    access_token=access_token,
                )

        resolved_head = await _run_git(
            ["rev-parse", "HEAD"],
            cwd=clone_dir,
            env=env,
            timeout_seconds=timeout,
            access_token=access_token,
        )
        if world_readable:
            with suppress(OSError):
                os.chmod(clone_dir, 0o755)
            for root, dirs, files in os.walk(clone_dir):
                root_path = Path(root)
                for dirname in dirs:
                    target_dir = root_path / dirname
                    if not target_dir.is_symlink():
                        with suppress(OSError):
                            os.chmod(target_dir, target_dir.stat().st_mode | 0o555)
                for filename in files:
                    target_file = root_path / filename
                    if not target_file.is_symlink():
                        with suppress(OSError):
                            os.chmod(target_file, target_file.stat().st_mode | 0o444)
        yield clone_dir, (normalize_commit_sha(resolved_head) or norm_sha or ZERO_COMMIT_SHA)


async def _load_github_access_token(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    integration_id: Optional[uuid.UUID] = None,
) -> Optional[str]:
    rows = list(
        (
            await db.scalars(
                select(Integration).where(
                    Integration.tenant_id == tenant_id,
                    Integration.provider == "github",
                    Integration.is_active.is_(True),
                )
            )
        ).all()
    )
    if not rows:
        return None

    ordered: list[Integration] = []
    if integration_id is not None:
        ordered.extend(r for r in rows if r.id == integration_id)
    ordered.extend(r for r in rows if r.project_id == project_id and r not in ordered)
    ordered.extend(r for r in rows if r.project_id is None and r not in ordered)

    for row in ordered:
        creds = decrypt_integration_credentials(row)
        token = creds.get("access_token")
        if isinstance(token, str) and token.strip():
            return token.strip()
    return None


async def ingest_scip_index_for_repository(
    *,
    tenant_id: uuid.UUID,
    repository_id: uuid.UUID,
    commit_sha: str,
    raw_protobuf_bytes: Optional[bytes] = None,
    repo_path: Optional[Path | str] = None,
    repo_name: Optional[str] = None,
    indexer_version: str = INDEXER_VERSION,
    storage_dir: Optional[str] = None,
    load_into_ram: bool = True,
    registry: SymbolGraphRegistry = symbol_graph_registry,
    project_id: Optional[uuid.UUID] = None,
    record_code_analysis: bool = False,
) -> ScipIndex:
    """
    Generate (from `repo_path`) or accept raw `index.scip` protobuf bytes, persist the binary
    artifact, upsert `ScipIndex` in PostgreSQL under tenant RLS, optionally populate
    `CodeAnalysis.tech_debt_score`, and hydrate the RAM call graph.
    """
    if raw_protobuf_bytes is None:
        if repo_path is None:
            raise ValueError("Either raw_protobuf_bytes or repo_path must be supplied")
        resolved_name = repo_name or str(repository_id)
        raw_protobuf_bytes, symbols_count = generate_python_scip_index(
            repo_path,
            repo_name=resolved_name,
            commit_sha=commit_sha,
        )
        graph = InMemorySymbolGraph.from_protobuf_bytes(raw_protobuf_bytes, commit_sha=commit_sha)
    else:
        graph = InMemorySymbolGraph.from_protobuf_bytes(raw_protobuf_bytes, commit_sha=commit_sha)
        symbols_count = graph.symbol_count

    storage_uri = persist_scip_artifact(
        raw_protobuf_bytes,
        tenant_id=tenant_id,
        repository_id=repository_id,
        commit_sha=commit_sha,
        storage_dir=storage_dir,
    )

    tech_debt_score: Optional[float] = None
    if record_code_analysis:
        ast_symbols = extract_repo_treesitter_symbols(repo_path) if repo_path is not None else []
        max_fan_in, max_fan_out = get_graph_coupling_stats(graph)
        tech_debt_score = compute_tech_debt_score(
            ast_symbols=ast_symbols,
            symbols_count=graph.symbol_count,
            edges_count=graph.edge_count,
            max_fan_in=max_fan_in,
            max_fan_out=max_fan_out,
        )

    async with get_tenant_db_context(tenant_id) as db:
        row = await upsert_scip_index(
            db,
            tenant_id=tenant_id,
            repository_id=repository_id,
            commit_sha=commit_sha,
            storage_uri=storage_uri,
            symbols_count=symbols_count,
            indexer_version=indexer_version,
        )
        if record_code_analysis:
            resolved_project_id = project_id
            if resolved_project_id is None:
                repo_obj = (
                    await db.scalars(
                        select(Repository).where(
                            Repository.tenant_id == tenant_id,
                            Repository.id == repository_id,
                        )
                    )
                ).first()
                resolved_project_id = repo_obj.project_id if repo_obj is not None else None
            if resolved_project_id is not None and tech_debt_score is not None:
                await upsert_code_analysis(
                    db,
                    tenant_id=tenant_id,
                    project_id=resolved_project_id,
                    repository_id=repository_id,
                    commit_sha=commit_sha,
                    tech_debt_score=tech_debt_score,
                )

    if load_into_ram:
        registry.put(
            tenant_id=tenant_id,
            repository_id=repository_id,
            commit_sha=commit_sha,
            graph=graph,
        )

    return row


async def process_scip_index_job(parsed_payload: dict[str, Any]) -> dict[str, Any]:
    """Worker handler for `job_type == 'scip.index'` with authenticated shallow GitHub clone."""
    inner = (
        parsed_payload.get("payload")
        if isinstance(parsed_payload.get("payload"), dict)
        else parsed_payload
    )
    raw_tenant_id = parsed_payload.get("tenant_id") or inner.get("tenant_id")
    raw_repo_id = inner.get("repository_id") or parsed_payload.get("repository_id")
    if not raw_tenant_id or not raw_repo_id:
        raise ValueError("SCIP job payload missing required tenant_id or repository_id")

    tenant_id = uuid.UUID(str(raw_tenant_id))
    repository_id = uuid.UUID(str(raw_repo_id))
    commit_sha = str(inner.get("commit_sha") or ZERO_COMMIT_SHA)[:40]

    raw_bytes: Optional[bytes] = None
    if inner.get("scip_protobuf_b64"):
        raw_bytes = base64.b64decode(str(inner["scip_protobuf_b64"]))

    repo_path = inner.get("repo_path")
    github_base_url = inner.get("github_base_url")
    storage_dir = inner.get("storage_dir")

    async with get_tenant_db_context(tenant_id) as db:
        repo = (
            await db.scalars(
                select(Repository).where(
                    Repository.tenant_id == tenant_id,
                    Repository.id == repository_id,
                )
            )
        ).first()
        if repo is None:
            raise LookupError(f"Repository {repository_id} not found for tenant {tenant_id}")
        repo_name = repo.full_name
        project_id = repo.project_id
        default_branch = getattr(repo, "default_branch", None) or "main"
        is_private = bool(getattr(repo, "is_private", False))
        access_token = await _load_github_access_token(
            db,
            tenant_id=tenant_id,
            project_id=project_id,
            integration_id=getattr(repo, "integration_id", None),
        )

        if commit_sha == ZERO_COMMIT_SHA:
            latest_commit = (
                await db.scalars(
                    select(Commit.sha)
                    .where(
                        Commit.tenant_id == tenant_id,
                        Commit.repository_id == repository_id,
                    )
                    .order_by(desc(Commit.committed_at))
                    .limit(1)
                )
            ).first()
            if latest_commit:
                commit_sha = latest_commit

    if raw_bytes is None and repo_path is None:
        if is_private and not access_token and not github_base_url:
            raise ScipCloneError(
                f"GitHub access_token is required for shallow clone of private repository {repo_name}"
            )
        async with shallow_clone_github_repository(
            repo_full_name=repo_name,
            commit_sha=commit_sha,
            default_branch=default_branch,
            access_token=access_token,
            github_base_url=str(github_base_url) if github_base_url else None,
        ) as (cloned_dir, cloned_sha):
            effective_sha = cloned_sha if commit_sha == ZERO_COMMIT_SHA else commit_sha
            scip_row = await ingest_scip_index_for_repository(
                tenant_id=tenant_id,
                repository_id=repository_id,
                commit_sha=effective_sha,
                repo_path=cloned_dir,
                repo_name=repo_name,
                storage_dir=str(storage_dir) if storage_dir else None,
                project_id=project_id,
                record_code_analysis=True,
            )
    else:
        scip_row = await ingest_scip_index_for_repository(
            tenant_id=tenant_id,
            repository_id=repository_id,
            commit_sha=commit_sha,
            raw_protobuf_bytes=raw_bytes,
            repo_path=repo_path,
            repo_name=repo_name,
            storage_dir=str(storage_dir) if storage_dir else None,
            project_id=project_id,
            record_code_analysis=True,
        )

    async with get_tenant_db_context(tenant_id) as db:
        analysis_row = (
            await db.scalars(
                select(CodeAnalysis)
                .where(
                    CodeAnalysis.tenant_id == tenant_id,
                    CodeAnalysis.project_id == project_id,
                    CodeAnalysis.repository_id == repository_id,
                    CodeAnalysis.commit_sha == scip_row.commit_sha,
                )
                .order_by(desc(CodeAnalysis.created_at))
                .limit(1)
            )
        ).first()
        recorded_debt = float(analysis_row.tech_debt_score) if analysis_row is not None else 0.0

    return {
        "status": "indexed",
        "scip_index_id": str(scip_row.id),
        "repository_id": str(repository_id),
        "commit_sha": scip_row.commit_sha,
        "symbols_count": scip_row.symbols_count,
        "tech_debt_score": recorded_debt,
    }


async def get_latest_scip_index(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    repository_id: uuid.UUID,
) -> Optional[ScipIndex]:
    """Return the most recently persisted `ScipIndex` record for a repository under tenant RLS."""
    return (
        await db.scalars(
            select(ScipIndex)
            .where(
                ScipIndex.tenant_id == tenant_id,
                ScipIndex.repository_id == repository_id,
            )
            .order_by(desc(ScipIndex.created_at))
            .limit(1)
        )
    ).first()


async def list_repository_scip_statuses(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    project_id: Optional[uuid.UUID] = None,
    registry: SymbolGraphRegistry = symbol_graph_registry,
) -> list[dict[str, Any]]:
    """List tenant repositories with latest SCIP index metadata, freshness, and RAM cache state."""
    repo_stmt = select(Repository).where(Repository.tenant_id == tenant_id)
    if project_id is not None:
        repo_stmt = repo_stmt.where(Repository.project_id == project_id)
    repo_stmt = repo_stmt.order_by(Repository.full_name.asc())
    repos = (await db.scalars(repo_stmt)).all()
    if not repos:
        return []

    repo_ids = [r.id for r in repos]

    scip_rows = (
        await db.scalars(
            select(ScipIndex)
            .where(
                ScipIndex.tenant_id == tenant_id,
                ScipIndex.repository_id.in_(repo_ids),
            )
            .order_by(ScipIndex.repository_id, desc(ScipIndex.created_at))
        )
    ).all()
    latest_scip_by_repo: dict[uuid.UUID, ScipIndex] = {}
    for row in scip_rows:
        latest_scip_by_repo.setdefault(row.repository_id, row)

    commit_rows = (
        await db.execute(
            select(Commit.repository_id, Commit.sha)
            .where(
                Commit.tenant_id == tenant_id,
                Commit.repository_id.in_(repo_ids),
            )
            .order_by(Commit.repository_id, desc(Commit.committed_at))
        )
    ).all()
    latest_commit_by_repo: dict[uuid.UUID, str] = {}
    for repo_id_val, sha_val in commit_rows:
        latest_commit_by_repo.setdefault(repo_id_val, sha_val)

    items: list[dict[str, Any]] = []
    for repo in repos:
        latest_scip = latest_scip_by_repo.get(repo.id)
        latest_commit_sha = latest_commit_by_repo.get(repo.id)
        if latest_scip is None:
            freshness = "MISSING"
            indexed_sha = None
            symbols_count = 0
            indexer_version = None
            indexed_at = None
            storage_uri = None
            loaded_in_ram = False
        else:
            indexed_sha = latest_scip.commit_sha
            if latest_commit_sha and latest_commit_sha != indexed_sha:
                freshness = "STALE"
            else:
                freshness = "FRESH"
            symbols_count = latest_scip.symbols_count
            indexer_version = latest_scip.indexer_version
            indexed_at = latest_scip.created_at
            storage_uri = latest_scip.scip_protobuf_storage_uri
            loaded_in_ram = registry.is_loaded(
                tenant_id=tenant_id,
                repository_id=repo.id,
                commit_sha=indexed_sha,
            )

        items.append(
            {
                "repository_id": repo.id,
                "project_id": repo.project_id,
                "full_name": repo.full_name,
                "default_branch": repo.default_branch,
                "commit_sha": indexed_sha,
                "latest_commit_sha": latest_commit_sha,
                "freshness": freshness,
                "symbols_count": symbols_count,
                "indexer_version": indexer_version,
                "indexed_at": indexed_at,
                "graph_loaded_in_ram": loaded_in_ram,
                "scip_protobuf_storage_uri": storage_uri,
            }
        )

    return items


async def get_scip_index_for_commit(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    repository_id: uuid.UUID,
    commit_sha: str,
) -> Optional[ScipIndex]:
    """Return a `ScipIndex` row matching `(repository_id, commit_sha)` under tenant RLS."""
    normalized = normalize_commit_sha(commit_sha)
    if not normalized:
        return None
    return (
        await db.scalars(
            select(ScipIndex)
            .where(
                ScipIndex.tenant_id == tenant_id,
                ScipIndex.repository_id == repository_id,
                func.lower(ScipIndex.commit_sha) == normalized,
            )
            .order_by(desc(ScipIndex.created_at))
            .limit(1)
        )
    ).first()


async def resolve_repository_head_sha(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    repository_id: uuid.UUID,
    explicit_head_sha: Optional[str] = None,
    pr_head_sha: Optional[str] = None,
) -> Optional[str]:
    """
    Resolve the authoritative `repository_head_sha` for a repository.

    Priority order:
    1. Explicit `head_sha` passed by caller
    2. Explicit `pull_request_id`'s `PullRequest.head_sha`
    3. Most recent `Commit.sha` for the repository (`committed_at DESC, created_at DESC`)
    4. Fallback to most recent `PullRequest.head_sha` (`updated_at DESC, created_at DESC`)
    """
    explicit = normalize_commit_sha(explicit_head_sha)
    if explicit:
        return explicit

    pr_sha = normalize_commit_sha(pr_head_sha)
    if pr_sha:
        return pr_sha

    latest_commit_sha = (
        await db.scalars(
            select(Commit.sha)
            .where(
                Commit.tenant_id == tenant_id,
                Commit.repository_id == repository_id,
            )
            .order_by(desc(Commit.committed_at), desc(Commit.created_at))
            .limit(1)
        )
    ).first()
    if latest_commit_sha:
        return normalize_commit_sha(latest_commit_sha)

    latest_pr_sha = (
        await db.scalars(
            select(PullRequest.head_sha)
            .where(
                PullRequest.tenant_id == tenant_id,
                PullRequest.repository_id == repository_id,
            )
            .order_by(desc(PullRequest.updated_at), desc(PullRequest.created_at))
            .limit(1)
        )
    ).first()
    return normalize_commit_sha(latest_pr_sha)


async def evaluate_project_scip_parity(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    repository_id: Optional[uuid.UUID] = None,
    requested_head_sha: Optional[str] = None,
    pull_request_id: Optional[uuid.UUID] = None,
) -> list[RepositoryScipParity]:
    """
    Evaluate `repository_head_sha == scip_index_metadata_sha` parity for target repositories
    of a project under tenant RLS.
    """
    target_repo_id = repository_id
    pr_head_sha: Optional[str] = None

    if pull_request_id is not None:
        pr = (
            await db.scalars(
                select(PullRequest).where(
                    PullRequest.tenant_id == tenant_id,
                    PullRequest.project_id == project_id,
                    PullRequest.id == pull_request_id,
                )
            )
        ).first()
        if pr is None:
            raise LookupError(f"Pull request {pull_request_id} not found in project {project_id}")
        if target_repo_id is not None and pr.repository_id != target_repo_id:
            raise LookupError(
                f"Pull request {pull_request_id} does not belong to repository {target_repo_id}"
            )
        target_repo_id = pr.repository_id
        pr_head_sha = pr.head_sha

    repo_stmt = select(Repository).where(
        Repository.tenant_id == tenant_id,
        Repository.project_id == project_id,
    )
    if target_repo_id is not None:
        repo_stmt = repo_stmt.where(Repository.id == target_repo_id)
    repo_stmt = repo_stmt.order_by(Repository.full_name.asc())
    repos = (await db.scalars(repo_stmt)).all()

    if not repos:
        if target_repo_id is not None:
            raise LookupError(f"Repository {target_repo_id} not found in project {project_id}")
        raise LookupError(f"No repositories linked to project {project_id}")

    parity_entries: list[RepositoryScipParity] = []
    for repo in repos:
        resolved_head = await resolve_repository_head_sha(
            db,
            tenant_id=tenant_id,
            repository_id=repo.id,
            explicit_head_sha=requested_head_sha,
            pr_head_sha=pr_head_sha,
        )

        if resolved_head is not None:
            matched_scip = await get_scip_index_for_commit(
                db,
                tenant_id=tenant_id,
                repository_id=repo.id,
                commit_sha=resolved_head,
            )
            if matched_scip is not None:
                scip_row = matched_scip
                scip_sha = normalize_commit_sha(matched_scip.commit_sha)
            else:
                scip_row = await get_latest_scip_index(
                    db,
                    tenant_id=tenant_id,
                    repository_id=repo.id,
                )
                scip_sha = (
                    normalize_commit_sha(scip_row.commit_sha) if scip_row is not None else None
                )
            head_sha = resolved_head
        else:
            scip_row = await get_latest_scip_index(
                db,
                tenant_id=tenant_id,
                repository_id=repo.id,
            )
            if scip_row is not None:
                scip_sha = normalize_commit_sha(scip_row.commit_sha)
                head_sha = scip_sha or ZERO_COMMIT_SHA
            else:
                scip_sha = None
                head_sha = ZERO_COMMIT_SHA

        if scip_sha is None:
            freshness = "MISSING"
        elif head_sha != scip_sha:
            freshness = "STALE"
        else:
            freshness = "FRESH"

        parity_entries.append(
            RepositoryScipParity(
                repository_id=repo.id,
                project_id=repo.project_id,
                full_name=repo.full_name,
                repository_head_sha=head_sha,
                scip_index_metadata_sha=scip_sha,
                scip_index_id=scip_row.id if scip_row is not None else None,
                scip_storage_uri=scip_row.scip_protobuf_storage_uri
                if scip_row is not None
                else None,
                symbols_count=scip_row.symbols_count if scip_row is not None else 0,
                freshness=freshness,
            )
        )

    return parity_entries


def suggestion_to_schema(
    suggestion: RefactoringSuggestion,
    *,
    tech_debt_score: Optional[float] = None,
    commit_sha: Optional[str] = None,
) -> RefactoringSuggestionItem:
    return RefactoringSuggestionItem(
        id=suggestion.id,
        tenant_id=suggestion.tenant_id,
        analysis_id=suggestion.analysis_id,
        project_id=suggestion.project_id,
        repository_id=suggestion.repository_id,
        pull_request_id=suggestion.pull_request_id,
        reviewed_by=suggestion.reviewed_by,
        status=suggestion.status,
        proposed_diff=suggestion.proposed_diff,
        generated_unit_tests=suggestion.generated_unit_tests,
        tech_debt_score=tech_debt_score,
        commit_sha=commit_sha,
        created_at=suggestion.created_at,
    )


async def execute_refactoring_analysis(
    *,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    parity_entries: list[RepositoryScipParity],
    target_symbol: Optional[str] = None,
    repo_path: Optional[str] = None,
    pull_request_id: Optional[uuid.UUID] = None,
    requested_ai_mode: Optional[str] = None,
    max_context_tokens: Optional[int] = None,
    ai_client: Optional[BaseAIClient] = None,
    github_base_url: Optional[str] = None,
    registry: SymbolGraphRegistry = symbol_graph_registry,
) -> RefactoringAnalysisResponse:
    """
    Execute SCIP + Tree-sitter static analysis, persist `CodeAnalysis.tech_debt_score`,
    and synthesize policy-enforced `RefactoringSuggestion(status='UNVERIFIED')` rows under RLS.

    Defense-in-depth: asserts that every entry passed `repository_head_sha == scip_index_metadata_sha`.
    """
    if not parity_entries:
        raise ValueError("Cannot execute refactoring analysis without target repositories")

    for entry in parity_entries:
        if not entry.is_parity_valid or entry.scip_index_id is None:
            raise RuntimeError(
                f"SCIP parity invariant violated for repository {entry.repository_id}: "
                f"head_sha={entry.repository_head_sha!r} != scip_sha={entry.scip_index_metadata_sha!r}"
            )

    items: list[RepositoryAnalysisResultItem] = []
    suggestions_out: list[RefactoringSuggestionItem] = []
    effective_mode_out: Optional[str] = None
    total_chunks = 0
    all_rejected_files: list[str] = []

    async with get_tenant_db_context(tenant_id) as db:
        for entry in parity_entries:
            graph = registry.get(
                tenant_id=tenant_id,
                repository_id=entry.repository_id,
                commit_sha=entry.repository_head_sha,
            )
            if graph is None and entry.scip_storage_uri:
                try:
                    graph = registry.get_or_load(
                        tenant_id=tenant_id,
                        repository_id=entry.repository_id,
                        commit_sha=entry.repository_head_sha,
                        storage_uri=entry.scip_storage_uri,
                    )
                except (FileNotFoundError, OSError, ValueError):
                    graph = None

            graph_loaded = graph is not None
            symbols_count = graph.symbol_count if graph is not None else entry.symbols_count
            edges_count = graph.edge_count if graph is not None else 0
            callers_count = (
                len(graph.get_callers(target_symbol))
                if (graph is not None and target_symbol)
                else None
            )
            callees_count = (
                len(graph.get_callees(target_symbol))
                if (graph is not None and target_symbol)
                else None
            )

            explicit_repo_dir = Path(repo_path).resolve() if repo_path else None
            if explicit_repo_dir is not None and explicit_repo_dir.is_dir():
                (
                    analysis_row,
                    suggestion_row,
                    tech_debt_score,
                    eff_mode,
                    chunks_used,
                    rejected_files,
                ) = await generate_and_persist_refactoring_proposal(
                    db,
                    tenant_id=tenant_id,
                    project_id=project_id,
                    repository_id=entry.repository_id,
                    repo_full_name=entry.full_name,
                    commit_sha=entry.repository_head_sha,
                    graph=graph,
                    repo_path=explicit_repo_dir,
                    target_symbol=target_symbol,
                    pull_request_id=pull_request_id,
                    requested_ai_mode=requested_ai_mode,
                    max_context_tokens=max_context_tokens,
                    ai_client=ai_client,
                    fallback_symbols_count=symbols_count,
                )
            else:
                repo_obj = (
                    await db.scalars(
                        select(Repository).where(
                            Repository.tenant_id == tenant_id,
                            Repository.id == entry.repository_id,
                        )
                    )
                ).first()
                access_token = (
                    await _load_github_access_token(
                        db,
                        tenant_id=tenant_id,
                        project_id=project_id,
                        integration_id=getattr(repo_obj, "integration_id", None),
                    )
                    if repo_obj is not None
                    else None
                )
                if repo_obj is not None and (access_token or github_base_url):
                    try:
                        async with shallow_clone_github_repository(
                            repo_full_name=entry.full_name,
                            commit_sha=entry.repository_head_sha,
                            default_branch=getattr(repo_obj, "default_branch", None) or "main",
                            access_token=access_token,
                            github_base_url=github_base_url,
                        ) as (cloned_dir, _):
                            (
                                analysis_row,
                                suggestion_row,
                                tech_debt_score,
                                eff_mode,
                                chunks_used,
                                rejected_files,
                            ) = await generate_and_persist_refactoring_proposal(
                                db,
                                tenant_id=tenant_id,
                                project_id=project_id,
                                repository_id=entry.repository_id,
                                repo_full_name=entry.full_name,
                                commit_sha=entry.repository_head_sha,
                                graph=graph,
                                repo_path=cloned_dir,
                                target_symbol=target_symbol,
                                pull_request_id=pull_request_id,
                                requested_ai_mode=requested_ai_mode,
                                max_context_tokens=max_context_tokens,
                                ai_client=ai_client,
                                fallback_symbols_count=symbols_count,
                            )
                    except ScipCloneError as exc:
                        logger.warning(
                            "Shallow clone unavailable during /analyze for %s (%s); "
                            "falling back to SCIP metadata context.",
                            entry.full_name,
                            exc,
                        )
                        (
                            analysis_row,
                            suggestion_row,
                            tech_debt_score,
                            eff_mode,
                            chunks_used,
                            rejected_files,
                        ) = await generate_and_persist_refactoring_proposal(
                            db,
                            tenant_id=tenant_id,
                            project_id=project_id,
                            repository_id=entry.repository_id,
                            repo_full_name=entry.full_name,
                            commit_sha=entry.repository_head_sha,
                            graph=graph,
                            repo_path=None,
                            target_symbol=target_symbol,
                            pull_request_id=pull_request_id,
                            requested_ai_mode=requested_ai_mode,
                            max_context_tokens=max_context_tokens,
                            ai_client=ai_client,
                            fallback_symbols_count=symbols_count,
                        )
                else:
                    (
                        analysis_row,
                        suggestion_row,
                        tech_debt_score,
                        eff_mode,
                        chunks_used,
                        rejected_files,
                    ) = await generate_and_persist_refactoring_proposal(
                        db,
                        tenant_id=tenant_id,
                        project_id=project_id,
                        repository_id=entry.repository_id,
                        repo_full_name=entry.full_name,
                        commit_sha=entry.repository_head_sha,
                        graph=graph,
                        repo_path=None,
                        target_symbol=target_symbol,
                        pull_request_id=pull_request_id,
                        requested_ai_mode=requested_ai_mode,
                        max_context_tokens=max_context_tokens,
                        ai_client=ai_client,
                        fallback_symbols_count=symbols_count,
                    )

            effective_mode_out = eff_mode
            total_chunks += chunks_used
            all_rejected_files.extend(rejected_files)

            assert entry.scip_index_id is not None
            assert entry.scip_index_metadata_sha is not None
            items.append(
                RepositoryAnalysisResultItem(
                    analysis_id=analysis_row.id,
                    repository_id=entry.repository_id,
                    full_name=entry.full_name,
                    commit_sha=analysis_row.commit_sha,
                    scip_index_id=entry.scip_index_id,
                    scip_index_metadata_sha=entry.scip_index_metadata_sha,
                    repository_head_sha=entry.repository_head_sha,
                    symbols_count=symbols_count,
                    edges_count=edges_count,
                    graph_loaded_in_ram=graph_loaded,
                    tech_debt_score=float(tech_debt_score),
                    callers_count=callers_count,
                    callees_count=callees_count,
                    created_at=analysis_row.created_at,
                )
            )
            suggestions_out.append(
                suggestion_to_schema(
                    suggestion_row,
                    tech_debt_score=float(tech_debt_score),
                    commit_sha=analysis_row.commit_sha,
                )
            )

    primary = items[0]
    avg_tech_debt = round(sum(item.tech_debt_score for item in items) / len(items), 2)
    return RefactoringAnalysisResponse(
        analysis_id=primary.analysis_id,
        project_id=project_id,
        repository_id=primary.repository_id,
        commit_sha=primary.commit_sha,
        repository_head_sha=primary.repository_head_sha,
        scip_index_metadata_sha=primary.scip_index_metadata_sha,
        scip_index_id=primary.scip_index_id,
        parity_verified=True,
        status="completed",
        symbols_count=sum(item.symbols_count for item in items),
        edges_count=sum(item.edges_count for item in items),
        graph_loaded_in_ram=all(item.graph_loaded_in_ram for item in items),
        tech_debt_score=avg_tech_debt,
        target_symbol=target_symbol,
        callers_count=primary.callers_count,
        callees_count=primary.callees_count,
        ai_processing_mode=effective_mode_out,
        chunks_processed=total_chunks,
        rejected_files=all_rejected_files,
        suggestions=suggestions_out,
        analyses=items,
        created_at=primary.created_at,
    )
