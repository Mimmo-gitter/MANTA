from __future__ import annotations

import base64
import hashlib
import json
import logging
import re
import uuid
from typing import Any

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.models import (
    ADRSource,
    AnonymizedADR,
    Integration,
    Repository,
)
from app.integrations.crypto import encryption_service

logger = logging.getLogger("app.adr.ingestion")

GITHUB_API = "https://api.github.com"
ADR_DIRECTORY = "docs/adr/"


def _get_commit_sha(payload: dict[str, Any]) -> str | None:
    head_commit = payload.get("head_commit")
    if isinstance(head_commit, dict) and head_commit.get("id"):
        return str(head_commit["id"])

    after = payload.get("after")
    if isinstance(after, str) and after and set(after) != {"0"}:
        return after

    return None


def _extract_title(file_path: str, markdown: str) -> str:
    for line in markdown.splitlines():
        match = re.match(r"^\s*#\s+(.+?)\s*#*\s*$", line)
        if match:
            return match.group(1).strip()[:300]

    filename = file_path.rsplit("/", 1)[-1]
    return filename.removesuffix(".md").replace("-", " ").replace("_", " ").title()[:300]


async def _github_get(
    client: httpx.AsyncClient,
    url: str,
) -> dict[str, Any]:
    response = await client.get(url)

    if response.is_error:
        logger.error(
            "GitHub API error: status=%s, message=%s, "
            "rate_limit_remaining=%s, rate_limit_reset=%s, "
            "documentation_url=%s",
            response.status_code,
            response.text[:2000],
            response.headers.get("X-RateLimit-Remaining"),
            response.headers.get("X-RateLimit-Reset"),
            response.headers.get("X-GitHub-Request-Id"),
        )
        response.raise_for_status()

    result = response.json()

    if not isinstance(result, dict):
        raise ValueError(f"Unexpected GitHub API response from {url}")

    return result



async def import_github_adrs(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    integration_id: uuid.UUID,
    payload: dict[str, Any],
) -> list[uuid.UUID]:
    """
    Import Markdown ADR files from docs/adr at the pushed commit.

    This function persists ADR records and returns their IDs.
    The caller must commit the transaction before enqueueing generalization jobs.
    """
    repository_payload = payload.get("repository")
    if not isinstance(repository_payload, dict):
        logger.warning("GitHub push has no repository payload")
        return []

    full_name = repository_payload.get("full_name")
    commit_sha = _get_commit_sha(payload)

    if not isinstance(full_name, str) or "/" not in full_name or not commit_sha:
        logger.warning("GitHub push is missing repository name or commit SHA")
        return []

    integration = await db.scalar(
        select(Integration).where(
            Integration.id == integration_id,
            Integration.tenant_id == tenant_id,
            Integration.provider == "github",
            Integration.is_active.is_(True),
        )
    )
    if integration is None or not integration.api_credentials_vault_ref:
        logger.warning("GitHub integration credentials are unavailable")
        return []

    credentials_json = encryption_service.decrypt(
        integration.api_credentials_vault_ref
    )
    credentials = json.loads(credentials_json or "{}")
    access_token = credentials.get("access_token")

    if not isinstance(access_token, str) or not access_token:
        logger.warning("GitHub integration has no access token")
        return []

    repository = await db.scalar(
        select(Repository).where(
            Repository.tenant_id == tenant_id,
            Repository.full_name == full_name,
        )
    )
    if repository is None:
        logger.info("Skipping ADR import for unlinked repository %s", full_name)
        return []

    if repository.project_id is None:
        logger.warning("Repository %s has no linked project", full_name)
        return []

    owner, repo_name = full_name.split("/", 1)
    headers = {
        "Accept": "application/vnd.github+json",
        "Authorization": f"Bearer {access_token}",
        "X-GitHub-Api-Version": "2022-11-28",
    }

    created_or_updated: list[uuid.UUID] = []

    async with httpx.AsyncClient(
        headers=headers,
        timeout=httpx.Timeout(30.0),
    ) as client:
        tree_url = (
            f"{GITHUB_API}/repos/{owner}/{repo_name}"
            f"/git/trees/{commit_sha}?recursive=1"
        )
        tree_data = await _github_get(client, tree_url)

        if tree_data.get("truncated"):
            raise RuntimeError(
                f"GitHub tree for {full_name}@{commit_sha} is truncated"
            )

        tree = tree_data.get("tree", [])
        adr_files = [
            item
            for item in tree
            if isinstance(item, dict)
            and item.get("type") == "blob"
            and isinstance(item.get("path"), str)
            and item["path"].startswith(ADR_DIRECTORY)
            and item["path"].lower().endswith(".md")
        ]

        for item in adr_files:
            file_path = item["path"]
            blob_sha = item.get("sha")
            if not blob_sha:
                continue

            blob_data = await _github_get(
                client,
                f"{GITHUB_API}/repos/{owner}/{repo_name}/git/blobs/{blob_sha}",
            )

            if blob_data.get("encoding") != "base64":
                logger.warning("Unsupported GitHub blob encoding for %s", file_path)
                continue

            raw_content = blob_data.get("content", "")
            markdown = base64.b64decode(raw_content).decode("utf-8", errors="replace")
            if not markdown.strip():
                continue

            content_hash = hashlib.sha256(markdown.encode("utf-8")).hexdigest()
            title = _extract_title(file_path, markdown)

            source = await db.scalar(
                select(ADRSource).where(
                    ADRSource.tenant_id == tenant_id,
                    ADRSource.repository_id == repository.id,
                    ADRSource.file_path == file_path,
                )
            )

            if source is not None:
                adr = await db.scalar(
                    select(AnonymizedADR).where(
                        AnonymizedADR.tenant_id == tenant_id,
                        AnonymizedADR.id == source.adr_id,
                    )
                )

                if adr is None:
                    logger.error(
                        "ADR source %s points to missing ADR %s",
                        file_path,
                        source.adr_id,
                    )
                    continue

                if source.content_hash == content_hash:
                    continue

                # Never silently replace an already approved decision.
                if adr.status == "approved":
                    logger.warning(
                        "Skipping changed source for approved ADR %s (%s)",
                        adr.id,
                        file_path,
                    )
                    continue

                source.raw_markdown = markdown
                source.content_hash = content_hash
                source.commit_sha = commit_sha

                adr.title = title
                adr.source_commit_sha = commit_sha
                adr.source_content_hash = content_hash
                adr.status = "draft"
                adr.sanitization_verified = False

                created_or_updated.append(adr.id)
                continue

            adr = AnonymizedADR(
                tenant_id=tenant_id,
                project_id=repository.project_id,
                source_repository_id=repository.id,
                source_commit_sha=commit_sha,
                source_content_hash=content_hash,
                title=title,
                status="draft",
                sanitization_verified=False,
            )
            db.add(adr)
            await db.flush()

            source = ADRSource(
                tenant_id=tenant_id,
                project_id=repository.project_id,
                repository_id=repository.id,
                adr_id=adr.id,
                file_path=file_path,
                commit_sha=commit_sha,
                raw_markdown=markdown,
                content_hash=content_hash,
            )
            db.add(source)

            created_or_updated.append(adr.id)

    await db.flush()

    logger.info(
        "Imported %s ADR source(s) from %s at %s",
        len(created_or_updated),
        full_name,
        commit_sha,
    )
    return created_or_updated