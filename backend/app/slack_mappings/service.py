"""TASK-306-1: tenant-scoped CRUD for GitHub -> Slack mappings and project Slack channel."""

import uuid

from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.models import GithubSlackMapping, Project


class MappingConflictError(Exception):
    pass


class MappingNotFoundError(Exception):
    pass


class ProjectNotFoundError(Exception):
    pass


async def list_mappings(db: AsyncSession, tenant_id: uuid.UUID) -> list[GithubSlackMapping]:
    stmt = (
        select(GithubSlackMapping)
        .where(GithubSlackMapping.tenant_id == tenant_id)
        .order_by(GithubSlackMapping.github_login)
    )
    result = await db.execute(stmt)
    return list(result.scalars().all())


async def create_mapping(
    db: AsyncSession, tenant_id: uuid.UUID, github_login: str, slack_user_id: str
) -> GithubSlackMapping:
    existing = await find_mapping_by_login(db, tenant_id, github_login)
    if existing is not None:
        raise MappingConflictError(f"GitHub login '{github_login}' is already mapped.")

    mapping = GithubSlackMapping(
        tenant_id=tenant_id, github_login=github_login, slack_user_id=slack_user_id
    )
    db.add(mapping)
    try:
        await db.flush()
    except IntegrityError as exc:
        raise MappingConflictError(f"GitHub login '{github_login}' is already mapped.") from exc
    await db.refresh(mapping)
    return mapping


async def update_mapping(
    db: AsyncSession,
    tenant_id: uuid.UUID,
    mapping_id: uuid.UUID,
    github_login: str,
    slack_user_id: str,
) -> GithubSlackMapping:
    stmt = select(GithubSlackMapping).where(
        GithubSlackMapping.id == mapping_id, GithubSlackMapping.tenant_id == tenant_id
    )
    mapping = (await db.execute(stmt)).scalar_one_or_none()
    if mapping is None:
        raise MappingNotFoundError()

    other = await find_mapping_by_login(db, tenant_id, github_login)
    if other is not None and other.id != mapping.id:
        raise MappingConflictError(f"GitHub login '{github_login}' is already mapped.")

    mapping.github_login = github_login
    mapping.slack_user_id = slack_user_id
    await db.flush()
    await db.refresh(mapping)
    return mapping


async def delete_mapping(db: AsyncSession, tenant_id: uuid.UUID, mapping_id: uuid.UUID) -> None:
    stmt = delete(GithubSlackMapping).where(
        GithubSlackMapping.id == mapping_id, GithubSlackMapping.tenant_id == tenant_id
    )
    result = await db.execute(stmt)
    if result.rowcount == 0:
        raise MappingNotFoundError()


async def find_mapping_by_login(
    db: AsyncSession, tenant_id: uuid.UUID, github_login: str
) -> GithubSlackMapping | None:
    """Used by CRUD and later by the PR nudge endpoint (TASK-312-1)."""
    stmt = select(GithubSlackMapping).where(
        GithubSlackMapping.tenant_id == tenant_id,
        GithubSlackMapping.github_login == github_login.strip().lstrip("@").lower(),
    )
    return (await db.execute(stmt)).scalar_one_or_none()


async def _get_project(db: AsyncSession, tenant_id: uuid.UUID, project_id: uuid.UUID) -> Project:
    stmt = select(Project).where(
        Project.id == project_id,
        Project.tenant_id == tenant_id,
        Project.deleted_at.is_(None),
    )
    project = (await db.execute(stmt)).scalar_one_or_none()
    if project is None:
        raise ProjectNotFoundError()
    return project


async def get_project_slack_channel(
    db: AsyncSession, tenant_id: uuid.UUID, project_id: uuid.UUID
) -> str | None:
    project = await _get_project(db, tenant_id, project_id)
    return project.slack_channel_id


async def set_project_slack_channel(
    db: AsyncSession, tenant_id: uuid.UUID, project_id: uuid.UUID, channel_id: str | None
) -> str | None:
    project = await _get_project(db, tenant_id, project_id)
    project.slack_channel_id = channel_id
    await db.flush()
    return project.slack_channel_id


async def get_project_for_slack(
    db: AsyncSession, tenant_id: uuid.UUID, project_id: uuid.UUID
) -> Project:
    """Return active tenant-scoped project for Slack alert test delivery."""
    return await _get_project(db, tenant_id, project_id)
