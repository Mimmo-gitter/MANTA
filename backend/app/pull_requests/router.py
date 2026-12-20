"""TASK-312-1 / TASK-425-1: privileged PR reviewer actions (SCRUM_MASTER, DELIVERY_DIRECTOR, TENANT_ADMIN).

All routes need REASSIGN_PR_REVIEWER_MOBILE, so a DEVELOPER receives 403.
"""

import uuid

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.permissions import Permission, require_permission
from app.auth.schemas import TokenClaims
from app.db.session import get_tenant_db
from app.pull_requests.schemas import (
    NudgeDiscordRequest,
    NudgeDiscordResponse,
    NudgeSlackRequest,
    NudgeSlackResponse,
    ReassignReviewerRequest,
    ReassignReviewerResponse,
)
from app.pull_requests.service import (
    DiscordApiError,
    GithubApiError,
    MissingIntegrationError,
    PullRequestNotFoundError,
    SlackApiError,
    UnmappedGithubHandleError,
    nudge_reviewer_in_discord,
    nudge_reviewer_in_slack,
    reassign_reviewer,
)

router = APIRouter(prefix="/api/v1/pull-requests", tags=["Pull Requests"])

require_reviewer_actions = require_permission(Permission.REASSIGN_PR_REVIEWER_MOBILE)


@router.post("/{pr_id}/reassign-reviewer", response_model=ReassignReviewerResponse)
async def reassign_pull_request_reviewer(
    pr_id: uuid.UUID,
    payload: ReassignReviewerRequest,
    user: TokenClaims = Depends(require_reviewer_actions),
    db: AsyncSession = Depends(get_tenant_db),
) -> ReassignReviewerResponse:
    try:
        pr, requested, removed = await reassign_reviewer(
            db,
            tenant_id=user.tenant_uuid,
            pr_id=pr_id,
            new_reviewer=payload.new_reviewer_github_login,
            remove_reviewer=payload.remove_reviewer_github_login,
        )
    except PullRequestNotFoundError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Pull request not found.") from exc
    except MissingIntegrationError as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except GithubApiError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    return ReassignReviewerResponse(
        pull_request_id=pr.id, requested_reviewer=requested, removed_reviewer=removed
    )


@router.post("/{pr_id}/nudge-slack", response_model=NudgeSlackResponse)
async def nudge_pull_request_reviewer_in_slack(
    pr_id: uuid.UUID,
    payload: NudgeSlackRequest,
    user: TokenClaims = Depends(require_reviewer_actions),
    db: AsyncSession = Depends(get_tenant_db),
) -> NudgeSlackResponse:
    try:
        pr, slack_user_id = await nudge_reviewer_in_slack(
            db,
            tenant_id=user.tenant_uuid,
            pr_id=pr_id,
            reviewer_login=payload.reviewer_github_login,
            message=payload.message,
        )
    except PullRequestNotFoundError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Pull request not found.") from exc
    except UnmappedGithubHandleError as exc:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail={
                "code": "GITHUB_HANDLE_UNMAPPED",
                "github_login": exc.github_login,
                "message": (
                    f"GitHub handle '{exc.github_login}' has no Slack mapping. "
                    "Ask a Tenant Admin to add it under Slack mappings. No Slack message was sent."
                ),
            },
        ) from exc
    except MissingIntegrationError as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except SlackApiError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    return NudgeSlackResponse(
        pull_request_id=pr.id,
        reviewer_github_login=payload.reviewer_github_login,
        slack_user_id=slack_user_id,
    )


@router.post("/{pr_id}/nudge-discord", response_model=NudgeDiscordResponse)
async def nudge_pull_request_reviewer_in_discord(
    pr_id: uuid.UUID,
    payload: NudgeDiscordRequest,
    user: TokenClaims = Depends(require_reviewer_actions),
    db: AsyncSession = Depends(get_tenant_db),
) -> NudgeDiscordResponse:
    try:
        (
            pr,
            discord_user_id,
            delivery_mode,
            channel_id,
            message_id,
        ) = await nudge_reviewer_in_discord(
            db,
            tenant_id=user.tenant_uuid,
            pr_id=pr_id,
            reviewer_login=payload.reviewer_github_login,
            message=payload.message,
        )
    except PullRequestNotFoundError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, detail="Pull request not found.") from exc
    except UnmappedGithubHandleError as exc:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            detail={
                "code": "GITHUB_HANDLE_UNMAPPED",
                "github_login": exc.github_login,
                "message": (
                    f"GitHub handle '{exc.github_login}' has no Discord mapping. "
                    "Ask a Tenant Admin to add it under Discord mappings. No Discord message was sent."
                ),
            },
        ) from exc
    except MissingIntegrationError as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except DiscordApiError as exc:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, detail=str(exc)) from exc
    return NudgeDiscordResponse(
        pull_request_id=pr.id,
        reviewer_github_login=payload.reviewer_github_login,
        discord_user_id=discord_user_id,
        delivery_mode=delivery_mode,
        channel_id=channel_id,
        message_id=message_id or None,
    )
