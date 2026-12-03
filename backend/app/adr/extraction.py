"""TASK-314-2: extract `docs/adr/*.md` from a Git repository into draft ADR records.

Rules:
- Raw Markdown and file paths are stored ONLY in `adr_sources`.
- `anonymized_adrs` receives a `draft` row that carries no raw text and no path
  (only source repository id, commit sha and content hash).
- Idempotent: the same file with the same content hash is skipped on every re-run.
"""

import base64
from datetime import datetime, timezone
import hashlib
import logging
import re
from typing import Any, Mapping, Optional
import uuid

import httpx
from sqlalchemy import select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.models import ADRSource, AnonymizedADR, Repository
from app.db.session import get_tenant_db_context
from app.integrations.credentials import load_provider_credentials
from app.observability.tracing import inject_trace_carrier
from app.webhooks.enqueue import get_redis
from workers.worker import enqueue_job, serialize_job_payload

logger = logging.getLogger("app.adr.extraction")

ADR_EXTRACT_JOB_TYPE = "adr.extract"
GITHUB_API_BASE_URL = "https://api.github.com"
GITHUB_TIMEOUT_SECONDS = 15.0
MAX_ADR_FILE_BYTES = 512_000
MAX_ADR_FILES_PER_RUN = 200

ADR_PATH_RE = re.compile(r"^docs/adr/[^/]+\.md$", re.IGNORECASE)
IGNORED_FILE_NAMES = frozenset({"readme.md", "template.md"})


def is_adr_path(path: str) -> bool:
    """True for `docs/adr/<name>.md` (top level only), excluding README/template files."""
    if not ADR_PATH_RE.match(path):
        return False
    file_name = path.rsplit("/", 1)[-1].lower()
    return file_name not in IGNORED_FILE_NAMES


def push_touches_adr_files(payload: Mapping[str, Any]) -> bool:
    """Check a GitHub push webhook payload for added/modified ADR files."""
    commits = payload.get("commits")
    if not isinstance(commits, list):
        return False
    for commit in commits:
        if not isinstance(commit, dict):
            continue
        for key in ("added", "modified"):
            paths = commit.get(key)
            if not isinstance(paths, list):
                continue
            for path in paths:
                if isinstance(path, str) and is_adr_path(path):
                    return True
    return False


def compute_content_hash(markdown: str) -> str:
    return hashlib.sha256(markdown.encode("utf-8")).hexdigest()


def draft_title_for_hash(content_hash: str) -> str:
    """Neutral placeholder title: the real heading is raw source text and stays in adr_sources."""
    return f"Draft ADR {content_hash[:8]}"


async def enqueue_adr_extract_job(
    *,
    tenant_id: uuid.UUID,
    repository_id: uuid.UUID,
    trigger: str,
    priority: str = "default",
    redis_client: Optional[Any] = None,
) -> str:
    """Put an `adr.extract` job on the FIFO queue. Returns the job id."""
    job_id = str(uuid.uuid4())
    carrier = inject_trace_carrier()
    envelope = serialize_job_payload(
        job_id=job_id,
        tenant_id=str(tenant_id),
        priority=priority,
        job_type=ADR_EXTRACT_JOB_TYPE,
        payload={"repository_id": str(repository_id), "trigger": trigger},
        provider="internal",
        traceparent=carrier.get("traceparent"),
        tracestate=carrier.get("tracestate"),
    )
    await enqueue_job(redis_client or get_redis(), envelope, priority=priority)
    return job_id


async def enqueue_adr_extract_best_effort(
    *, tenant_id: uuid.UUID, repository_id: uuid.UUID, trigger: str
) -> bool:
    """Used by the push webhook: a Redis problem must never fail webhook processing."""
    try:
        await enqueue_adr_extract_job(
            tenant_id=tenant_id, repository_id=repository_id, trigger=trigger
        )
        return True
    except Exception as exc:
        logger.warning("adr.extract enqueue failed for repo %s: %s", repository_id, exc)
        return False


async def _github_get(
    client: httpx.AsyncClient, url: str, headers: dict[str, str]
) -> httpx.Response:
    response = await client.get(url, headers=headers)
    if response.status_code >= 400:
        raise RuntimeError(f"GitHub GET {url} failed with {response.status_code}")
    return response


async def fetch_adr_files_from_github(
    *,
    token: str,
    repo_full_name: str,
    branch: str,
    http_client: Optional[httpx.AsyncClient] = None,
) -> tuple[str, list[tuple[str, str]]]:
    """Return (head_commit_sha, [(path, markdown), ...]) for ADR files on the branch head."""
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    owns_client = http_client is None
    client = http_client or httpx.AsyncClient(timeout=GITHUB_TIMEOUT_SECONDS)
    try:
        base = f"{GITHUB_API_BASE_URL}/repos/{repo_full_name}"
        commit = (await _github_get(client, f"{base}/commits/{branch}", headers)).json()
        head_sha = str(commit["sha"])
        tree = (
            await _github_get(
                client, f"{base}/git/trees/{head_sha}?recursive=1", headers
            )
        ).json()

        adr_paths: list[str] = []
        for node in tree.get("tree", []):
            if node.get("type") != "blob":
                continue
            path = str(node.get("path", ""))
            size = int(node.get("size") or 0)
            if is_adr_path(path) and size <= MAX_ADR_FILE_BYTES:
                adr_paths.append(path)
        adr_paths.sort()

        files: list[tuple[str, str]] = []
        for path in adr_paths[:MAX_ADR_FILES_PER_RUN]:
            content = (
                await _github_get(
                    client, f"{base}/contents/{path}?ref={head_sha}", headers
                )
            ).json()
            if content.get("encoding") != "base64":
                continue
            markdown = base64.b64decode(content.get("content", "")).decode(
                "utf-8", errors="replace"
            )
            files.append((path, markdown))
        return head_sha, files
    finally:
        if owns_client:
            await client.aclose()


async def store_extracted_adrs(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    repository: Repository,
    commit_sha: str,
    files: list[tuple[str, str]],
) -> dict[str, int]:
    """Persist extracted files idempotently. Must run inside a tenant RLS session."""
    stats = {"created": 0, "updated": 0, "unchanged": 0}
    now = datetime.now(timezone.utc)

    for path, markdown in files:
        content_hash = compute_content_hash(markdown)

        existing = (
            await db.execute(
                select(ADRSource).where(
                    ADRSource.tenant_id == tenant_id,
                    ADRSource.repository_id == repository.id,
                    ADRSource.file_path == path,
                )
            )
        ).scalar_one_or_none()

        if existing is not None:
            if existing.content_hash == content_hash:
                stats["unchanged"] += 1
                continue
            existing.raw_markdown = markdown
            existing.content_hash = content_hash
            existing.commit_sha = commit_sha
            existing.extracted_at = now
            existing.updated_at = now
            # Refresh only metadata of a draft that nobody reviewed yet.
            await db.execute(
                update(AnonymizedADR)
                .where(
                    AnonymizedADR.tenant_id == tenant_id,
                    AnonymizedADR.id == existing.adr_id,
                    AnonymizedADR.status == "draft",
                )
                .values(
                    source_commit_sha=commit_sha,
                    source_content_hash=content_hash,
                    title=draft_title_for_hash(content_hash),
                    updated_at=now,
                )
            )
            stats["updated"] += 1
            continue

        adr_id = uuid.uuid4()
        insert_source = (
            pg_insert(ADRSource)
            .values(
                id=uuid.uuid4(),
                tenant_id=tenant_id,
                project_id=repository.project_id,
                repository_id=repository.id,
                adr_id=adr_id,
                file_path=path,
                commit_sha=commit_sha,
                raw_markdown=markdown,
                content_hash=content_hash,
                extracted_at=now,
                created_at=now,
                updated_at=now,
            )
            .on_conflict_do_nothing(constraint="uq_adr_sources_tenant_repo_path")
            .returning(ADRSource.id)
        )
        inserted = (await db.execute(insert_source)).scalar_one_or_none()
        if inserted is None:
            # A concurrent job inserted the same file first.
            stats["unchanged"] += 1
            continue

        db.add(
            AnonymizedADR(
                tenant_id=tenant_id,
                id=adr_id,
                project_id=repository.project_id,
                source_repository_id=repository.id,
                source_commit_sha=commit_sha,
                source_content_hash=content_hash,
                title=draft_title_for_hash(content_hash),
                decision_summary=None,
                status="draft",
                visibility="TENANT_PRIVATE",
                sanitization_verified=False,
            )
        )
        stats["created"] += 1

    await db.flush()
    return stats


async def process_adr_extract_job(
    parsed_payload: Mapping[str, Any],
    *,
    http_client: Optional[httpx.AsyncClient] = None,
) -> dict[str, Any]:
    """Worker entrypoint for `adr.extract` jobs."""
    tenant_id = uuid.UUID(str(parsed_payload["tenant_id"]))
    inner = parsed_payload.get("payload")
    inner = inner if isinstance(inner, dict) else {}
    repository_id = uuid.UUID(str(inner["repository_id"]))

    async with get_tenant_db_context(tenant_id) as db:
        repo = (
            await db.execute(
                select(Repository).where(
                    Repository.id == repository_id, Repository.tenant_id == tenant_id
                )
            )
        ).scalar_one_or_none()
        if repo is None:
            return {"status": "repository_not_found"}

        token = await load_provider_credentials(
            db,
            tenant_id=tenant_id,
            provider="github",
            key="access_token",
            project_id=repo.project_id,
            integration_id=repo.integration_id,
        )
        if not token:
            logger.warning(
                "adr.extract skipped: no GitHub token for repository %s", repository_id
            )
            return {"status": "no_github_token"}
        full_name = repo.full_name
        branch = repo.default_branch

    # GitHub calls happen outside the DB transaction.
    commit_sha, files = await fetch_adr_files_from_github(
        token=token, repo_full_name=full_name, branch=branch, http_client=http_client
    )

    async with get_tenant_db_context(tenant_id) as db:
        repo = (
            await db.execute(
                select(Repository).where(
                    Repository.id == repository_id, Repository.tenant_id == tenant_id
                )
            )
        ).scalar_one()
        stats = await store_extracted_adrs(
            db, tenant_id=tenant_id, repository=repo, commit_sha=commit_sha, files=files
        )

    logger.info(
        "adr.extract repo=%s commit=%s stats=%s", repository_id, commit_sha[:8], stats
    )
    return {"status": "ok", "commit_sha": commit_sha, "files_seen": len(files), **stats}
