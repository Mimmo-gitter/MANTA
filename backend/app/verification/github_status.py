"""GitHub `manta/verification` commit status + verified PR creation (TASK-412-2 / US-58).

The GitHub token is the one stored (AES-256-GCM encrypted) by the GitHub integration (US-13)
and is read through `app.integrations.credentials.load_provider_credentials`.

Everything here is best-effort: GitHub problems are logged and never fail a verification run.
"""

from __future__ import annotations

from dataclasses import dataclass
import logging
import re
from typing import Any, Optional
import uuid

import httpx
from sqlalchemy import select

from app.config import settings
from app.db.models.models import Repository
from app.integrations.credentials import load_provider_credentials
from app.verification.schemas import VerificationVerdict

logger = logging.getLogger("app.verification.github_status")

GITHUB_API_BASE_URL = "https://api.github.com"
STATUS_CONTEXT = "manta/verification"
STATUS_DESCRIPTION_MAX = 140
HTTP_TIMEOUT_SECONDS = 15.0

STATE_PENDING = "pending"
STATE_SUCCESS = "success"
STATE_FAILURE = "failure"


class GithubPublishError(Exception):
    """Raised for GitHub API failures inside this module (caught by the public helpers)."""


@dataclass(frozen=True)
class GithubTarget:
    full_name: str
    default_branch: str
    token: str


@dataclass(frozen=True)
class VerifiedPullRequest:
    number: int
    url: str
    branch: str
    head_sha: Optional[str] = None


def build_target_url(run_id: uuid.UUID) -> str:
    base = (settings.WEB_BASE_URL or "").rstrip("/")
    return f"{base}/verification/{run_id}"


def state_for_verdict(verdict: VerificationVerdict) -> str:
    if verdict == VerificationVerdict.VERIFIED_AGAINST_DEFINED_CHECKS:
        return STATE_SUCCESS
    if verdict == VerificationVerdict.UNVERIFIED:
        return STATE_PENDING
    return STATE_FAILURE


def _status_description(text: str) -> str:
    clean = " ".join(text.split())
    if len(clean) <= STATUS_DESCRIPTION_MAX:
        return clean
    return clean[: STATUS_DESCRIPTION_MAX - 3] + "..."


def _headers(token: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "User-Agent": "MANTA-Engineering-Intelligence/1.0",
        "X-GitHub-Api-Version": "2022-11-28",
    }


async def resolve_github_target(
    db: Any,
    *,
    tenant_id: uuid.UUID,
    repository_id: uuid.UUID,
    project_id: Optional[uuid.UUID],
) -> Optional[GithubTarget]:
    """Load repo + decrypted token inside a tenant session. None when not configured."""
    repo = await db.scalar(
        select(Repository).where(Repository.tenant_id == tenant_id, Repository.id == repository_id)
    )
    if repo is None:
        return None
    token = await load_provider_credentials(
        db,
        tenant_id=tenant_id,
        provider="github",
        key="access_token",
        project_id=project_id or repo.project_id,
        integration_id=repo.integration_id,
    )
    if not token:
        return None
    return GithubTarget(
        full_name=repo.full_name,
        default_branch=repo.default_branch or "main",
        token=token,
    )


async def _request(
    client: httpx.AsyncClient,
    method: str,
    url: str,
    token: str,
    *,
    ok: tuple[int, ...] = (200, 201),
    **kwargs: Any,
) -> httpx.Response:
    try:
        resp = await client.request(
            method, url, headers=_headers(token), timeout=HTTP_TIMEOUT_SECONDS, **kwargs
        )
    except httpx.RequestError as exc:
        raise GithubPublishError(f"GitHub unreachable: {type(exc).__name__}") from exc
    if resp.status_code not in ok:
        raise GithubPublishError(f"GitHub {method} {url} returned {resp.status_code}")
    return resp


async def post_commit_status(
    target: GithubTarget,
    *,
    commit_sha: str,
    state: str,
    description: str,
    run_id: uuid.UUID,
    client: Optional[httpx.AsyncClient] = None,
) -> bool:
    """POST /repos/{repo}/statuses/{sha} with context `manta/verification`."""
    url = f"{GITHUB_API_BASE_URL}/repos/{target.full_name}/statuses/{commit_sha}"
    body = {
        "state": state,
        "context": STATUS_CONTEXT,
        "description": _status_description(description),
        "target_url": build_target_url(run_id),
    }
    try:
        if client is not None:
            await _request(client, "POST", url, target.token, json=body)
        else:
            async with httpx.AsyncClient() as own:
                await _request(own, "POST", url, target.token, json=body)
    except GithubPublishError as exc:
        logger.warning("Commit status publish failed for run %s: %s", run_id, exc)
        return False
    return True


# ----------------------------------------------------------------------------------------
# Unified diff application (modifications of existing text files only)
# ----------------------------------------------------------------------------------------

_HUNK_RE = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")


def _strip_prefix(path: str) -> str:
    path = path.split("\t")[0].strip()
    if path.startswith(("a/", "b/")):
        return path[2:]
    return path


def parse_unified_diff(diff: str) -> dict[str, list[list[str]]]:
    """Return {path: [hunk_lines, ...]}; each hunk is the raw lines after its @@ header."""
    files: dict[str, list[list[str]]] = {}
    current_path: Optional[str] = None
    current_hunk: Optional[list[str]] = None
    old_path: Optional[str] = None
    for line in diff.splitlines():
        if line.startswith("--- "):
            old_path = _strip_prefix(line[4:])
            current_hunk = None
            continue
        if line.startswith("+++ "):
            new_path = _strip_prefix(line[4:])
            if old_path == "/dev/null" or new_path == "/dev/null":
                raise GithubPublishError("Diff creates or deletes files; unsupported.")
            current_path = new_path
            files.setdefault(current_path, [])
            current_hunk = None
            continue
        if line.startswith("@@") and current_path is not None:
            if _HUNK_RE.match(line) is None:
                raise GithubPublishError("Malformed hunk header.")
            current_hunk = []
            files[current_path].append(current_hunk)
            continue
        if current_hunk is not None and line[:1] in (" ", "+", "-"):
            current_hunk.append(line)
        elif current_hunk is not None and line.startswith("\\"):
            continue
    return files


def apply_hunks(original: str, hunks: list[list[str]]) -> str:
    """Apply hunks (context verified) to `original`. Raises GithubPublishError on mismatch."""
    source_lines = original.split("\n")
    trailing_newline = original.endswith("\n")
    if trailing_newline:
        source_lines = source_lines[:-1]

    result: list[str] = []
    cursor = 0
    for hunk in hunks:
        old_block: list[str] = []
        new_block: list[str] = []
        for line in hunk:
            marker, text = line[:1], line[1:]
            if marker == " ":
                old_block.append(text)
                new_block.append(text)
            elif marker == "-":
                old_block.append(text)
            elif marker == "+":
                new_block.append(text)

        start = -1
        for index in range(cursor, len(source_lines) - len(old_block) + 1):
            if source_lines[index : index + len(old_block)] == old_block:
                start = index
                break
        if start < 0:
            raise GithubPublishError("Diff hunk does not match the base commit.")
        result.extend(source_lines[cursor:start])
        result.extend(new_block)
        cursor = start + len(old_block)

    result.extend(source_lines[cursor:])
    text = "\n".join(result)
    if trailing_newline:
        text += "\n"
    return text


def branch_name_for_suggestion(suggestion_id: uuid.UUID) -> str:
    return f"manta/refactor-{str(suggestion_id)[:8]}"


async def create_verified_pull_request(
    target: GithubTarget,
    *,
    verdict: VerificationVerdict,
    suggestion_id: Optional[uuid.UUID],
    unified_diff: str,
    run_id: uuid.UUID,
    commit_sha: Optional[str],
    summary: str,
    client: Optional[httpx.AsyncClient] = None,
) -> Optional[VerifiedPullRequest]:
    """Open a PR with the verified refactoring diff.

    Strict gate: returns None unless `verdict == VERIFIED_AGAINST_DEFINED_CHECKS`.
    """
    if verdict != VerificationVerdict.VERIFIED_AGAINST_DEFINED_CHECKS:
        return None
    if suggestion_id is None or not unified_diff.strip():
        return None

    own_client = client is None
    http = client or httpx.AsyncClient()
    try:
        return await _create_pr(
            http,
            target,
            suggestion_id=suggestion_id,
            unified_diff=unified_diff,
            run_id=run_id,
            commit_sha=commit_sha,
            summary=summary,
        )
    except GithubPublishError as exc:
        logger.warning("Verified PR creation failed for run %s: %s", run_id, exc)
        return None
    finally:
        if own_client:
            await http.aclose()


async def _create_pr(
    http: httpx.AsyncClient,
    target: GithubTarget,
    *,
    suggestion_id: uuid.UUID,
    unified_diff: str,
    run_id: uuid.UUID,
    commit_sha: Optional[str],
    summary: str,
) -> VerifiedPullRequest:
    repo_url = f"{GITHUB_API_BASE_URL}/repos/{target.full_name}"
    token = target.token
    branch = branch_name_for_suggestion(suggestion_id)

    if commit_sha:
        base_sha = commit_sha
    else:
        ref_resp = await _request(
            http, "GET", f"{repo_url}/git/ref/heads/{target.default_branch}", token
        )
        base_sha = ref_resp.json()["object"]["sha"]

    file_hunks = parse_unified_diff(unified_diff)
    if not file_hunks:
        raise GithubPublishError("Diff has no file changes.")

    tree_entries: list[dict[str, str]] = []
    for path, hunks in file_hunks.items():
        original = await _fetch_raw_file(http, repo_url, path, base_sha, token)
        new_text = apply_hunks(original, hunks)
        blob = await _request(
            http,
            "POST",
            f"{repo_url}/git/blobs",
            token,
            json={"content": new_text, "encoding": "utf-8"},
        )
        tree_entries.append(
            {"path": path, "mode": "100644", "type": "blob", "sha": blob.json()["sha"]}
        )

    commit_resp = await _request(http, "GET", f"{repo_url}/git/commits/{base_sha}", token)
    base_tree = commit_resp.json()["tree"]["sha"]
    tree_resp = await _request(
        http,
        "POST",
        f"{repo_url}/git/trees",
        token,
        json={"base_tree": base_tree, "tree": tree_entries},
    )
    new_commit = await _request(
        http,
        "POST",
        f"{repo_url}/git/commits",
        token,
        json={
            "message": f"refactor: MANTA verified suggestion {str(suggestion_id)[:8]}\n\n"
            f"Verification run: {run_id}",
            "tree": tree_resp.json()["sha"],
            "parents": [base_sha],
        },
    )
    new_sha = new_commit.json()["sha"]

    ref_create = await _raw_request(
        http,
        "POST",
        f"{repo_url}/git/refs",
        token,
        json={"ref": f"refs/heads/{branch}", "sha": new_sha},
    )
    if ref_create.status_code == 422:
        await _request(
            http,
            "PATCH",
            f"{repo_url}/git/refs/heads/{branch}",
            token,
            json={"sha": new_sha, "force": True},
        )
    elif ref_create.status_code not in (200, 201):
        raise GithubPublishError(f"GitHub create ref returned {ref_create.status_code}")

    body = (
        "Automated refactoring proposed by M.A.N.T.A.\n\n"
        f"- Verdict: `{VerificationVerdict.VERIFIED_AGAINST_DEFINED_CHECKS.value}`\n"
        f"- Verification run: {build_target_url(run_id)}\n"
        f"- Summary: {summary}\n"
    )
    pr_resp = await _raw_request(
        http,
        "POST",
        f"{repo_url}/pulls",
        token,
        json={
            "title": f"[MANTA] Verified refactoring {str(suggestion_id)[:8]}",
            "head": branch,
            "base": target.default_branch,
            "body": body,
        },
    )
    if pr_resp.status_code == 201:
        data = pr_resp.json()
        return VerifiedPullRequest(
            number=int(data["number"]),
            url=str(data["html_url"]),
            branch=branch,
            head_sha=new_sha,
        )
    if pr_resp.status_code == 422:
        owner = target.full_name.split("/")[0]
        existing = await _request(
            http,
            "GET",
            f"{repo_url}/pulls",
            token,
            params={"head": f"{owner}:{branch}", "state": "open"},
        )
        items = existing.json()
        if items:
            return VerifiedPullRequest(
                number=int(items[0]["number"]),
                url=str(items[0]["html_url"]),
                branch=branch,
                head_sha=new_sha,
            )
    raise GithubPublishError(f"GitHub create PR returned {pr_resp.status_code}")


async def _raw_request(
    client: httpx.AsyncClient, method: str, url: str, token: str, **kwargs: Any
) -> httpx.Response:
    try:
        return await client.request(
            method, url, headers=_headers(token), timeout=HTTP_TIMEOUT_SECONDS, **kwargs
        )
    except httpx.RequestError as exc:
        raise GithubPublishError(f"GitHub unreachable: {type(exc).__name__}") from exc


async def _fetch_raw_file(
    http: httpx.AsyncClient, repo_url: str, path: str, ref: str, token: str
) -> str:
    headers = _headers(token)
    headers["Accept"] = "application/vnd.github.raw+json"
    try:
        resp = await http.get(
            f"{repo_url}/contents/{path}",
            headers=headers,
            params={"ref": ref},
            timeout=HTTP_TIMEOUT_SECONDS,
        )
    except httpx.RequestError as exc:
        raise GithubPublishError(f"GitHub unreachable: {type(exc).__name__}") from exc
    if resp.status_code != 200:
        raise GithubPublishError(f"GitHub contents {path} returned {resp.status_code}")
    return resp.text


# ----------------------------------------------------------------------------------------
# Hooks used by the verification pipeline
# ----------------------------------------------------------------------------------------


def _publishing_enabled() -> bool:
    return bool(getattr(settings, "VERIFICATION_GITHUB_PUBLISH_ENABLED", True))


async def publish_pending_status(
    *,
    tenant_id: uuid.UUID,
    repository_id: uuid.UUID,
    project_id: Optional[uuid.UUID],
    commit_sha: Optional[str],
    run_id: uuid.UUID,
    tenant_session_factory: Any,
) -> bool:
    """Post `pending` when a run starts. Never raises."""
    if not commit_sha or not _publishing_enabled():
        return False
    try:
        async with tenant_session_factory(tenant_id) as db:
            target = await resolve_github_target(
                db, tenant_id=tenant_id, repository_id=repository_id, project_id=project_id
            )
        if target is None:
            return False
        return await post_commit_status(
            target,
            commit_sha=commit_sha,
            state=STATE_PENDING,
            description="MANTA verification is running.",
            run_id=run_id,
        )
    except Exception as exc:  # noqa: BLE001 - best effort
        logger.warning("Pending status hook failed: %s", type(exc).__name__)
        return False


async def publish_final_status_and_pr(
    *,
    tenant_id: uuid.UUID,
    repository_id: uuid.UUID,
    project_id: Optional[uuid.UUID],
    commit_sha: Optional[str],
    run_id: uuid.UUID,
    verdict: VerificationVerdict,
    summary: str,
    suggestion_id: Optional[uuid.UUID],
    unified_diff: str,
    tenant_session_factory: Any,
) -> Optional[VerifiedPullRequest]:
    """Post `success`/`failure`, then open a PR only for a VERIFIED verdict. Never raises."""
    if not _publishing_enabled():
        return None
    try:
        async with tenant_session_factory(tenant_id) as db:
            target = await resolve_github_target(
                db, tenant_id=tenant_id, repository_id=repository_id, project_id=project_id
            )
        if target is None:
            return None
        if commit_sha:
            await post_commit_status(
                target,
                commit_sha=commit_sha,
                state=state_for_verdict(verdict),
                description=summary,
                run_id=run_id,
            )
        pr = await create_verified_pull_request(
            target,
            verdict=verdict,
            suggestion_id=suggestion_id,
            unified_diff=unified_diff,
            run_id=run_id,
            commit_sha=commit_sha,
            summary=summary,
        )
        if pr is not None and pr.head_sha and pr.head_sha != commit_sha:
            await post_commit_status(
                target,
                commit_sha=pr.head_sha,
                state=STATE_SUCCESS,
                description=summary,
                run_id=run_id,
            )
        return pr
    except Exception as exc:  # noqa: BLE001 - best effort
        logger.warning("Final status hook failed: %s", type(exc).__name__)
        return None


__all__ = [
    "STATUS_CONTEXT",
    "GithubTarget",
    "VerifiedPullRequest",
    "apply_hunks",
    "build_target_url",
    "create_verified_pull_request",
    "parse_unified_diff",
    "post_commit_status",
    "publish_final_status_and_pr",
    "publish_pending_status",
    "state_for_verdict",
]
