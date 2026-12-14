"""TASK-312-1 / TASK-425-1: GitHub reviewer reassignment, Slack nudge & Discord nudge for PRs."""

from datetime import datetime, timezone
import logging
from typing import Optional
import uuid

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.models import Project, PullRequest, Repository
from app.discord_mappings.discord_client import (
    DiscordApiUpstreamError,
    DiscordDmFallbackUnavailableError,
    send_discord_user_nudge,
)
from app.discord_mappings.service import (
    find_mapping_by_login as find_discord_mapping_by_login,
    load_discord_guild_credentials,
)
from app.integrations.credentials import load_provider_credentials
from app.notifications.slack_alerts import (
    SlackPermanentError,
    SlackTransientError,
    post_slack_message,
)
from app.slack_mappings.service import find_mapping_by_login

logger = logging.getLogger("app.pull_requests.service")

GITHUB_API_BASE_URL = "https://api.github.com"
GITHUB_TIMEOUT_SECONDS = 10.0


class PullRequestNotFoundError(Exception):
    pass


class MissingIntegrationError(Exception):
    """The tenant has no usable GitHub or Slack credentials."""


class UnmappedGithubHandleError(Exception):
    def __init__(self, github_login: str) -> None:
        super().__init__(github_login)
        self.github_login = github_login


class GithubApiError(Exception):
    def __init__(self, message: str, status_code: Optional[int] = None) -> None:
        super().__init__(message)
        self.status_code = status_code


class SlackApiError(Exception):
    pass


class DiscordApiError(Exception):
    pass


async def get_pull_request_context(
    db: AsyncSession, tenant_id: uuid.UUID, pr_id: uuid.UUID
) -> tuple[PullRequest, Repository]:
    pr = (
        await db.execute(
            select(PullRequest).where(PullRequest.id == pr_id, PullRequest.tenant_id == tenant_id)
        )
    ).scalar_one_or_none()
    if pr is None:
        raise PullRequestNotFoundError()
    repo = (
        await db.execute(
            select(Repository).where(
                Repository.id == pr.repository_id, Repository.tenant_id == tenant_id
            )
        )
    ).scalar_one_or_none()
    if repo is None:
        raise PullRequestNotFoundError()
    return pr, repo


def github_pr_url(repo: Repository, pr: PullRequest) -> str:
    return f"https://github.com/{repo.full_name}/pull/{pr.external_pr_number}"


async def reassign_reviewer(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    pr_id: uuid.UUID,
    new_reviewer: str,
    remove_reviewer: Optional[str] = None,
    http_client: Optional[httpx.AsyncClient] = None,
) -> tuple[PullRequest, str, Optional[str]]:
    """Request a new reviewer (and optionally drop the old one) on GitHub."""
    pr, repo = await get_pull_request_context(db, tenant_id, pr_id)

    token = await load_provider_credentials(
        db,
        tenant_id=tenant_id,
        provider="github",
        key="access_token",
        project_id=pr.project_id,
        integration_id=pr.integration_id or repo.integration_id,
    )
    if not token:
        raise MissingIntegrationError("No active GitHub integration with a token for this tenant.")

    url = f"{GITHUB_API_BASE_URL}/repos/{repo.full_name}/pulls/{pr.external_pr_number}/requested_reviewers"
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
    }

    owns_client = http_client is None
    client = http_client or httpx.AsyncClient(timeout=GITHUB_TIMEOUT_SECONDS)
    try:
        add_response = await client.post(url, json={"reviewers": [new_reviewer]}, headers=headers)
        if add_response.status_code >= 300:
            raise GithubApiError(
                f"GitHub rejected the reviewer request ({add_response.status_code}).",
                add_response.status_code,
            )
        removed: Optional[str] = None
        if remove_reviewer and remove_reviewer != new_reviewer:
            remove_response = await client.request(
                "DELETE", url, json={"reviewers": [remove_reviewer]}, headers=headers
            )
            if remove_response.status_code >= 300:
                raise GithubApiError(
                    f"GitHub could not remove the old reviewer ({remove_response.status_code}).",
                    remove_response.status_code,
                )
            removed = remove_reviewer
    except httpx.HTTPError as exc:
        raise GithubApiError(f"GitHub is unreachable: {type(exc).__name__}") from exc
    finally:
        if owns_client:
            await client.aclose()

    pr.review_requested_at = datetime.now(timezone.utc)
    await db.flush()
    return pr, new_reviewer, removed


async def nudge_reviewer_in_slack(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    pr_id: uuid.UUID,
    reviewer_login: str,
    message: Optional[str] = None,
    http_client: Optional[httpx.AsyncClient] = None,
) -> tuple[PullRequest, str]:
    """DM the reviewer in Slack. Fails BEFORE any Slack call when the handle is unmapped."""
    pr, repo = await get_pull_request_context(db, tenant_id, pr_id)

    mapping = await find_mapping_by_login(db, tenant_id, reviewer_login)
    if mapping is None:
        raise UnmappedGithubHandleError(reviewer_login)

    bot_token = await load_provider_credentials(
        db,
        tenant_id=tenant_id,
        provider="slack",
        key="bot_token",
        project_id=pr.project_id,
    )
    if not bot_token:
        raise MissingIntegrationError(
            "No active Slack integration with a bot token for this tenant."
        )

    pr_link = github_pr_url(repo, pr)
    text = message or "Friendly nudge: this pull request is waiting for your review."
    full_text = f"{text}\n<{pr_link}|#{pr.external_pr_number} {pr.title}>"
    try:
        await post_slack_message(
            bot_token=bot_token,
            channel=mapping.slack_user_id,
            text=full_text,
            client=http_client,
        )
    except (SlackPermanentError, SlackTransientError) as exc:
        raise SlackApiError(str(exc)) from exc
    return pr, mapping.slack_user_id


async def nudge_reviewer_in_discord(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    pr_id: uuid.UUID,
    reviewer_login: str,
    message: Optional[str] = None,
    http_client: Optional[httpx.AsyncClient] = None,
) -> tuple[PullRequest, str, str, str, str]:
    """Send a Discord Bot DM to the reviewer, falling back to `<@user_id>` channel mention on 50007.

    Fails with `UnmappedGithubHandleError` BEFORE any Discord API call when the handle is unmapped.
    Returns `(pr, discord_user_id, delivery_mode, channel_id, message_id)`.
    """
    pr, repo = await get_pull_request_context(db, tenant_id, pr_id)

    mapping = await find_discord_mapping_by_login(db, tenant_id, reviewer_login)
    if mapping is None:
        raise UnmappedGithubHandleError(reviewer_login)

    bot_token: Optional[str] = None
    creds = await load_discord_guild_credentials(db, tenant_id=tenant_id)
    if creds is not None:
        bot_token = creds[0]
    else:
        bot_token = await load_provider_credentials(
            db,
            tenant_id=tenant_id,
            provider="discord",
            key="bot_token",
            project_id=pr.project_id,
        )
    if not bot_token:
        raise MissingIntegrationError(
            "No active Discord integration with a bot token for this tenant."
        )

    project = (
        await db.execute(
            select(Project).where(Project.id == pr.project_id, Project.tenant_id == tenant_id)
        )
    ).scalar_one_or_none()
    fallback_channel_id = (
        getattr(project, "discord_channel_id", None) if project is not None else None
    )
    project_name = getattr(project, "name", "Project") if project is not None else "Project"

    pr_link = github_pr_url(repo, pr)
    text = message or "Friendly nudge: this pull request is waiting for your review."
    content = f"{text}\nPR #{pr.external_pr_number}: {pr.title} ({pr_link})"
    embed = {
        "title": f"PR #{pr.external_pr_number}: {pr.title}"[:256],
        "description": text[:4096],
        "url": pr_link,
        "color": 0x5865F2,
        "fields": [
            {"name": "Project", "value": str(project_name)[:256], "inline": True},
            {"name": "Repository", "value": str(repo.full_name)[:256], "inline": True},
        ],
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "footer": {"text": "M.A.N.T.A. Reviewer Nudge"},
    }
    try:
        delivery_mode, channel_id, message_id = await send_discord_user_nudge(
            bot_token=bot_token,
            discord_user_id=mapping.discord_user_id,
            content=content,
            fallback_channel_id=fallback_channel_id,
            embed=embed,
            client=http_client,
        )
    except DiscordDmFallbackUnavailableError as exc:
        raise MissingIntegrationError(exc.message) from exc
    except DiscordApiUpstreamError as exc:
        raise DiscordApiError(exc.message) from exc
    return pr, mapping.discord_user_id, delivery_mode, channel_id, message_id
