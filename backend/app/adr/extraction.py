"""TASK-314-2: extract `docs/adr/*.md` from a Git repository into draft ADR records.

Rules:
- Raw Markdown and file paths are stored ONLY in `adr_sources`.
- `anonymized_adrs` receives a `draft` row that carries no raw text and no path
  (only source repository id, commit sha, content hash, and neutral draft title).
- Idempotent: the same file with the same content hash is skipped on every re-run.
"""

import base64
from datetime import datetime, timezone
import hashlib
import logging
import re
from typing import Any, Mapping, Optional
from urllib.parse import quote
import uuid

import httpx
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.models import ADRSource, AnonymizedADR, Repository
from app.db.session import get_tenant_db_context
from app.integrations.credentials import load_provider_credentials
from app.observability.tracing import inject_trace_carrier
from app.webhooks.enqueue import get_redis
from workers.worker import QUEUE_DEFAULT, QUEUE_HIGH, enqueue_job, serialize_job_payload

logger = logging.getLogger("app.adr.extraction")

ADR_EXTRACT_JOB_TYPE = "adr.extract"
GITHUB_API_BASE_URL = "https://api.github.com"
GITHUB_TIMEOUT_SECONDS = 15.0
MAX_ADR_FILE_BYTES = 512_000
MAX_ADR_FILES_PER_RUN = 200

ADR_PATH_RE = re.compile(r"^docs/adr/[^/]+\.md$", re.IGNORECASE)
IGNORED_FILE_NAMES = frozenset({"readme.md", "template.md"})
COMMIT_SHA_RE = re.compile(r"^[0-9a-fA-F]{40}$")
ZERO_SHA = "0" * 40


def is_adr_path(path: str) -> bool:
    """True for `docs/adr/<name>.md` (top level only), excluding README/template files."""
    if not ADR_PATH_RE.match(path):
        return False
    file_name = path.rsplit("/", 1)[-1].lower()
    return file_name not in IGNORED_FILE_NAMES


def normalize_commit_sha(value: Any) -> Optional[str]:
    """Return a normalized lowercase 40-char Git SHA, or None if invalid/zero."""
    if not isinstance(value, str):
        return None
    cleaned = value.strip().lower()
    if cleaned == ZERO_SHA or not COMMIT_SHA_RE.match(cleaned):
        return None
    return cleaned


def extract_push_metadata(payload: Mapping[str, Any]) -> tuple[Optional[str], Optional[str]]:
    """Extract (branch, commit_sha) from a GitHub push webhook payload."""
    branch: Optional[str] = None
    ref = payload.get("ref")
    if isinstance(ref, str):
        ref_clean = ref.strip()
        if ref_clean.startswith("refs/heads/"):
            branch = ref_clean[len("refs/heads/") :].strip() or None

    commit_sha = normalize_commit_sha(payload.get("after"))
    if commit_sha is None:
        head_commit = payload.get("head_commit")
        if isinstance(head_commit, Mapping):
            commit_sha = normalize_commit_sha(head_commit.get("id") or head_commit.get("sha"))

    return branch, commit_sha


def push_touches_adr_files(payload: Mapping[str, Any]) -> bool:
    """Check a GitHub push webhook payload for added/modified ADR files."""
    if payload.get("deleted") is True:
        return False

    ref = payload.get("ref")
    if isinstance(ref, str):
        ref_clean = ref.strip()
        if ref_clean.startswith("refs/") and not ref_clean.startswith("refs/heads/"):
            return False

    candidate_commits: list[Mapping[str, Any]] = []
    commits = payload.get("commits")
    if isinstance(commits, list):
        candidate_commits.extend(c for c in commits if isinstance(c, Mapping))

    head_commit = payload.get("head_commit")
    if isinstance(head_commit, Mapping):
        candidate_commits.append(head_commit)

    for commit in candidate_commits:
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


def queue_name_for_priority(priority: str) -> str:
    norm = priority.strip().lower() if isinstance(priority, str) else "default"
    return QUEUE_HIGH if norm == "high" else QUEUE_DEFAULT


async def enqueue_adr_extract_job(
    *,
    tenant_id: uuid.UUID,
    repository_id: uuid.UUID,
    trigger: str,
    priority: str = "default",
    commit_sha: Optional[str] = None,
    branch: Optional[str] = None,
    integration_id: Optional[uuid.UUID] = None,
    enqueue_generalize: bool = True,
    redis_client: Optional[Any] = None,
) -> str:
    """Put an `adr.extract` job on the FIFO queue. Returns the job id."""
    norm_priority = priority.strip().lower() if isinstance(priority, str) else "default"
    job_id = str(uuid.uuid4())
    carrier = inject_trace_carrier()

    job_payload: dict[str, Any] = {
        "repository_id": str(repository_id),
        "trigger": trigger,
        "enqueue_generalize": bool(enqueue_generalize),
    }
    clean_sha = normalize_commit_sha(commit_sha)
    if clean_sha is not None:
        job_payload["commit_sha"] = clean_sha
    if isinstance(branch, str) and branch.strip():
        job_payload["branch"] = branch.strip()
    if integration_id is not None:
        job_payload["integration_id"] = str(integration_id)

    envelope = serialize_job_payload(
        job_id=job_id,
        tenant_id=str(tenant_id),
        priority=norm_priority,
        job_type=ADR_EXTRACT_JOB_TYPE,
        payload=job_payload,
        provider="internal",
        traceparent=carrier.get("traceparent"),
        tracestate=carrier.get("tracestate"),
    )
    await enqueue_job(redis_client or get_redis(), envelope, priority=norm_priority)
    return job_id


async def enqueue_adr_extract_best_effort(
    *,
    tenant_id: uuid.UUID,
    repository_id: uuid.UUID,
    trigger: str,
    priority: str = "default",
    commit_sha: Optional[str] = None,
    branch: Optional[str] = None,
    integration_id: Optional[uuid.UUID] = None,
    enqueue_generalize: bool = True,
    redis_client: Optional[Any] = None,
) -> bool:
    """Used by the push webhook: a Redis problem must never fail webhook processing."""
    try:
        await enqueue_adr_extract_job(
            tenant_id=tenant_id,
            repository_id=repository_id,
            trigger=trigger,
            priority=priority,
            commit_sha=commit_sha,
            branch=branch,
            integration_id=integration_id,
            enqueue_generalize=enqueue_generalize,
            redis_client=redis_client,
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


async def _discover_adr_paths_via_contents_fallback(
    client: httpx.AsyncClient,
    *,
    base: str,
    head_sha: str,
    headers: dict[str, str],
) -> list[str]:
    """Fallback for truncated Git trees: inspect `docs/adr` directly via Contents API."""
    url = f"{base}/contents/docs/adr?ref={head_sha}"
    response = await client.get(url, headers=headers)
    if response.status_code == 404:
        return []
    if response.status_code >= 400:
        raise RuntimeError(f"GitHub GET {url} failed with {response.status_code}")

    entries = response.json()
    if not isinstance(entries, list):
        return []

    adr_paths: list[str] = []
    for entry in entries:
        if not isinstance(entry, dict) or entry.get("type") != "file":
            continue
        path = str(entry.get("path", ""))
        size = int(entry.get("size") or 0)
        if is_adr_path(path) and size <= MAX_ADR_FILE_BYTES:
            adr_paths.append(path)
    adr_paths.sort()
    return adr_paths


async def fetch_adr_files_from_github(
    *,
    token: str,
    repo_full_name: str,
    branch: str,
    commit_sha: Optional[str] = None,
    http_client: Optional[httpx.AsyncClient] = None,
) -> tuple[str, list[tuple[str, str]]]:
    """Return (head_commit_sha, [(path, markdown), ...]) for ADR files at the target ref/SHA."""
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    owns_client = http_client is None
    client = http_client or httpx.AsyncClient(timeout=GITHUB_TIMEOUT_SECONDS)
    try:
        base = f"{GITHUB_API_BASE_URL}/repos/{repo_full_name}"
        head_sha = normalize_commit_sha(commit_sha)
        if head_sha is None:
            encoded_branch = quote(branch, safe="")
            commit = (await _github_get(client, f"{base}/commits/{encoded_branch}", headers)).json()
            head_sha = str(commit["sha"])

        tree = (
            await _github_get(client, f"{base}/git/trees/{head_sha}?recursive=1", headers)
        ).json()

        if tree.get("truncated"):
            adr_paths = await _discover_adr_paths_via_contents_fallback(
                client, base=base, head_sha=head_sha, headers=headers
            )
        else:
            adr_paths = []
            for node in tree.get("tree", []):
                if not isinstance(node, dict) or node.get("type") != "blob":
                    continue
                path = str(node.get("path", ""))
                size = int(node.get("size") or 0)
                if is_adr_path(path) and size <= MAX_ADR_FILE_BYTES:
                    adr_paths.append(path)
            adr_paths.sort()

        files: list[tuple[str, str]] = []
        for path in adr_paths[:MAX_ADR_FILES_PER_RUN]:
            encoded_path = quote(path, safe="/")
            content = (
                await _github_get(client, f"{base}/contents/{encoded_path}?ref={head_sha}", headers)
            ).json()
            if content.get("encoding") != "base64":
                continue
            markdown = base64.b64decode(content.get("content", "")).decode(
                "utf-8", errors="replace"
            )
            if not markdown.strip():
                continue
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
    changed_adr_ids: Optional[list[uuid.UUID]] = None,
) -> dict[str, int]:
    """Persist extracted files idempotently. Must run inside a tenant RLS session."""
    stats = {"created": 0, "updated": 0, "unchanged": 0}
    now = datetime.now(timezone.utc)

    for path, markdown in files:
        if not is_adr_path(path) or not markdown or not markdown.strip():
            continue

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

            linked_adr = (
                await db.execute(
                    select(AnonymizedADR).where(
                        AnonymizedADR.tenant_id == tenant_id,
                        AnonymizedADR.id == existing.adr_id,
                    )
                )
            ).scalar_one_or_none()

            if linked_adr is not None and linked_adr.status == "approved":
                logger.warning(
                    "Skipping modified ADR source %s for already-approved ADR %s",
                    path,
                    linked_adr.id,
                )
                stats["unchanged"] += 1
                continue

            existing.raw_markdown = markdown
            existing.content_hash = content_hash
            existing.commit_sha = commit_sha
            existing.extracted_at = now
            existing.updated_at = now

            if linked_adr is None:
                db.add(
                    AnonymizedADR(
                        tenant_id=tenant_id,
                        id=existing.adr_id,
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
            else:
                linked_adr.source_repository_id = repository.id
                linked_adr.source_commit_sha = commit_sha
                linked_adr.source_content_hash = content_hash
                linked_adr.title = draft_title_for_hash(content_hash)
                linked_adr.updated_at = now
                if linked_adr.status != "draft":
                    linked_adr.status = "draft"
                    linked_adr.decision_summary = None
                    linked_adr.architecture_pattern = None
                    linked_adr.sanitization_verified = False
                    linked_adr.embedding_384 = None
                    linked_adr.embedding_1536 = None

            if changed_adr_ids is not None:
                changed_adr_ids.append(existing.adr_id)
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
        if changed_adr_ids is not None:
            changed_adr_ids.append(adr_id)
        stats["created"] += 1

    await db.flush()
    return stats


async def process_adr_extract_job(
    parsed_payload: Mapping[str, Any],
    *,
    http_client: Optional[httpx.AsyncClient] = None,
    redis_client: Optional[Any] = None,
    enqueue_generalize: Optional[bool] = None,
) -> dict[str, Any]:
    """Worker entrypoint for `adr.extract` jobs."""
    tenant_id = uuid.UUID(str(parsed_payload["tenant_id"]))
    inner = parsed_payload.get("payload")
    inner_dict = inner if isinstance(inner, Mapping) else {}
    repository_id = uuid.UUID(str(inner_dict["repository_id"]))

    requested_commit_sha = normalize_commit_sha(inner_dict.get("commit_sha"))
    raw_branch = inner_dict.get("branch")
    requested_branch = (
        raw_branch.strip() if isinstance(raw_branch, str) and raw_branch.strip() else None
    )
    raw_integration_id = inner_dict.get("integration_id")
    requested_integration_id = uuid.UUID(str(raw_integration_id)) if raw_integration_id else None
    if enqueue_generalize is not None:
        should_generalize = bool(enqueue_generalize)
    elif "enqueue_generalize" in inner_dict:
        should_generalize = bool(inner_dict["enqueue_generalize"])
    else:
        should_generalize = True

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
            integration_id=requested_integration_id or repo.integration_id,
        )
        if not token:
            logger.warning("adr.extract skipped: no GitHub token for repository %s", repository_id)
            return {"status": "no_github_token"}
        full_name = repo.full_name
        branch = requested_branch or repo.default_branch

    # GitHub calls happen strictly outside any PostgreSQL transaction.
    commit_sha, files = await fetch_adr_files_from_github(
        token=token,
        repo_full_name=full_name,
        branch=branch,
        commit_sha=requested_commit_sha,
        http_client=http_client,
    )

    changed_adr_ids: list[uuid.UUID] = []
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
        stats = await store_extracted_adrs(
            db,
            tenant_id=tenant_id,
            repository=repo,
            commit_sha=commit_sha,
            files=files,
            changed_adr_ids=changed_adr_ids,
        )

    generalize_enqueued = 0
    if should_generalize and changed_adr_ids:
        from app.adr.generalizer import enqueue_adr_generalize_job

        for adr_id in changed_adr_ids:
            try:
                await enqueue_adr_generalize_job(
                    tenant_id=tenant_id,
                    adr_id=adr_id,
                    priority="default",
                    redis_client=redis_client,
                )
                generalize_enqueued += 1
            except Exception as exc:
                logger.warning(
                    "adr.generalize enqueue failed after extraction for ADR %s: %s",
                    adr_id,
                    exc,
                )

    logger.info(
        "adr.extract repo=%s commit=%s stats=%s generalize_enqueued=%d",
        repository_id,
        commit_sha[:8],
        stats,
        generalize_enqueued,
    )
    return {
        "status": "ok",
        "commit_sha": commit_sha,
        "files_seen": len(files),
        "adr_ids": [str(aid) for aid in changed_adr_ids],
        "generalize_jobs_enqueued": generalize_enqueued,
        **stats,
    }
