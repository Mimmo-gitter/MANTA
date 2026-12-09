"""TASK-424-1: tenant-scoped CRUD for GitHub -> Discord mappings & project Discord channel."""

from typing import Optional
import uuid

from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.models import GithubDiscordMapping, Integration, Project
from app.integrations.credentials import decrypt_integration_credentials


class MappingConflictError(Exception):
    pass


class MappingNotFoundError(Exception):
    pass


class ProjectNotFoundError(Exception):
    pass


async def list_mappings(db: AsyncSession, tenant_id: uuid.UUID) -> list[GithubDiscordMapping]:
    stmt = (
        select(GithubDiscordMapping)
        .where(GithubDiscordMapping.tenant_id == tenant_id)
        .order_by(GithubDiscordMapping.github_login)
    )
    result = await db.execute(stmt)
    return list(result.scalars().all())


async def create_mapping(
    db: AsyncSession, tenant_id: uuid.UUID, github_login: str, discord_user_id: str
) -> GithubDiscordMapping:
    existing = await find_mapping_by_login(db, tenant_id, github_login)
    if existing is not None:
        raise MappingConflictError(f"GitHub login '{github_login}' is already mapped.")

    mapping = GithubDiscordMapping(
        tenant_id=tenant_id, github_login=github_login, discord_user_id=discord_user_id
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
    discord_user_id: str,
) -> GithubDiscordMapping:
    stmt = select(GithubDiscordMapping).where(
        GithubDiscordMapping.id == mapping_id,
        GithubDiscordMapping.tenant_id == tenant_id,
    )
    mapping = (await db.execute(stmt)).scalar_one_or_none()
    if mapping is None:
        raise MappingNotFoundError()

    other = await find_mapping_by_login(db, tenant_id, github_login)
    if other is not None and other.id != mapping.id:
        raise MappingConflictError(f"GitHub login '{github_login}' is already mapped.")

    mapping.github_login = github_login
    mapping.discord_user_id = discord_user_id
    await db.flush()
    await db.refresh(mapping)
    return mapping


async def delete_mapping(db: AsyncSession, tenant_id: uuid.UUID, mapping_id: uuid.UUID) -> None:
    stmt = delete(GithubDiscordMapping).where(
        GithubDiscordMapping.id == mapping_id,
        GithubDiscordMapping.tenant_id == tenant_id,
    )
    result = await db.execute(stmt)
    if result.rowcount == 0:
        raise MappingNotFoundError()


async def find_mapping_by_login(
    db: AsyncSession, tenant_id: uuid.UUID, github_login: str
) -> GithubDiscordMapping | None:
    stmt = select(GithubDiscordMapping).where(
        GithubDiscordMapping.tenant_id == tenant_id,
        GithubDiscordMapping.github_login == github_login.strip().lstrip("@").lower(),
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


async def get_project_for_discord(
    db: AsyncSession, tenant_id: uuid.UUID, project_id: uuid.UUID
) -> Project:
    return await _get_project(db, tenant_id, project_id)


async def get_project_discord_channel(
    db: AsyncSession, tenant_id: uuid.UUID, project_id: uuid.UUID
) -> str | None:
    project = await _get_project(db, tenant_id, project_id)
    return project.discord_channel_id


async def set_project_discord_channel(
    db: AsyncSession, tenant_id: uuid.UUID, project_id: uuid.UUID, channel_id: str | None
) -> str | None:
    project = await _get_project(db, tenant_id, project_id)
    project.discord_channel_id = channel_id
    await db.flush()
    return project.discord_channel_id


async def load_discord_guild_credentials(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
) -> Optional[tuple[str, str]]:
    """Return `(bot_token, guild_id)` from the tenant's active Discord integration, or None."""
    stmt = (
        select(Integration)
        .where(
            Integration.tenant_id == tenant_id,
            Integration.provider == "discord",
            Integration.is_active.is_(True),
        )
        .order_by(Integration.updated_at.desc())
    )
    rows = list((await db.execute(stmt)).scalars().all())
    for row in rows:
        creds = decrypt_integration_credentials(row)
        bot_token = creds.get("bot_token")
        guild_id = creds.get("guild_id") or row.external_account_id
        if (
            isinstance(bot_token, str)
            and bot_token.strip()
            and isinstance(guild_id, str)
            and guild_id.strip()
        ):
            return bot_token.strip(), guild_id.strip()
    return None
