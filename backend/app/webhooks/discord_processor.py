"""
TASK-424-2: Discord HTTP Interactions Ingestion for `communication_events` with
Monotonic Snowflake `entity_version` and Conditional PostgreSQL Upsert Guard.

Implements:
- Monotonic 64-bit Discord Snowflake version extraction via `extract_entity_version("discord", ...)`.
- Tenant-RLS project resolution via explicit `project_id`, `Project.discord_channel_id`, or
  `Integration.project_id`.
- Atomic PostgreSQL upsert on `(project_id, channel_id, thread_ts)` guarded by
  `WHERE communication_events.entity_version < EXCLUDED.entity_version`.
- Out-of-order delayed Discord interactions update 0 rows, increment
  `dropped_stale_event_total{provider="discord"}`, and complete cleanly without DLQ retries.
"""

from __future__ import annotations

from datetime import datetime, timezone
import logging
from typing import Any, Mapping, Optional
import uuid

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.models import CommunicationEvent, Integration, Project
from app.webhooks.metrics import record_dropped_stale_event
from app.webhooks.sweeper import complete_webhook_event
from app.webhooks.versioning import (
    VersionedMutationResult,
    discord_snowflake_to_datetime,
    extract_entity_version,
)

logger = logging.getLogger("app.webhooks.discord_processor")

# Discord Guild Thread channel types: ANNOUNCEMENT_THREAD (10), PUBLIC_THREAD (11), PRIVATE_THREAD (12)
_DISCORD_THREAD_CHANNEL_TYPES = frozenset({10, 11, 12})


def _extract_command_options(payload: Mapping[str, Any]) -> dict[str, Any]:
    data = payload.get("data")
    if not isinstance(data, Mapping):
        return {}
    raw_options = data.get("options")
    if not isinstance(raw_options, list):
        return {}
    opts: dict[str, Any] = {}
    for item in raw_options:
        if isinstance(item, Mapping):
            name = str(item.get("name") or "").strip().lower()
            if name and "value" in item:
                opts[name] = item["value"]
    return opts


def _extract_channel_and_thread(payload: Mapping[str, Any]) -> tuple[str, str, Optional[str]]:
    """Return `(channel_id, thread_ts, raw_channel_id)` for a Discord interaction payload."""
    channel_obj = payload.get("channel")
    channel_map: Mapping[str, Any] = channel_obj if isinstance(channel_obj, Mapping) else {}
    msg_obj = payload.get("message")
    msg_map: Mapping[str, Any] = msg_obj if isinstance(msg_obj, Mapping) else {}
    options = _extract_command_options(payload)

    raw_channel_id = str(payload.get("channel_id") or channel_map.get("id") or "").strip()
    parent_id = str(channel_map.get("parent_id") or "").strip() or None
    channel_type = channel_map.get("type")

    if channel_type in _DISCORD_THREAD_CHANNEL_TYPES and parent_id and raw_channel_id:
        channel_id = parent_id
        default_thread = raw_channel_id
    else:
        channel_id = raw_channel_id
        default_thread = ""

    thread_ts = str(
        payload.get("thread_id")
        or payload.get("thread_ts")
        or options.get("thread_id")
        or options.get("blocker_id")
        or default_thread
        or msg_map.get("id")
        or payload.get("id")
        or ""
    ).strip()

    return channel_id[:64], thread_ts[:32], raw_channel_id or None


async def _resolve_discord_project_id(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    payload: Mapping[str, Any],
    channel_id: str,
    raw_channel_id: Optional[str],
    integration_id: Optional[uuid.UUID],
) -> Optional[uuid.UUID]:
    raw_pid = payload.get("project_id")
    if raw_pid:
        try:
            pid = uuid.UUID(str(raw_pid))
            exists = (
                await db.execute(
                    select(Project.id).where(
                        Project.id == pid,
                        Project.tenant_id == tenant_id,
                        Project.deleted_at.is_(None),
                    )
                )
            ).scalar_one_or_none()
            if exists is not None:
                return exists
        except ValueError:
            pass

    channel_candidates = [cid for cid in (channel_id, raw_channel_id) if cid]
    if channel_candidates:
        by_channel = (
            await db.execute(
                select(Project.id)
                .where(
                    Project.tenant_id == tenant_id,
                    Project.discord_channel_id.in_(channel_candidates),
                    Project.deleted_at.is_(None),
                )
                .limit(1)
            )
        ).scalar_one_or_none()
        if by_channel is not None:
            return by_channel

    if integration_id is not None:
        integ_pid = (
            await db.execute(
                select(Integration.project_id).where(
                    Integration.id == integration_id,
                    Integration.tenant_id == tenant_id,
                )
            )
        ).scalar_one_or_none()
        if integ_pid is not None:
            return integ_pid

    return None


async def upsert_discord_communication_event_versioned(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    project_id: uuid.UUID,
    integration_id: Optional[uuid.UUID],
    channel_id: str,
    thread_ts: str,
    incoming_version: int,
    kind: str = "blocker_thread",
    asked_at: Optional[datetime] = None,
    first_response_at: Optional[datetime] = None,
    response_delay_seconds: Optional[int] = None,
    is_resolved: bool = False,
) -> VersionedMutationResult:
    """
    Atomically inserts or conditionally updates a `communication_events` record
    asserting `communication_events.entity_version < EXCLUDED.entity_version`.
    """
    now = datetime.now(timezone.utc)
    asked = asked_at or discord_snowflake_to_datetime(thread_ts) or now

    stmt = pg_insert(CommunicationEvent).values(
        id=uuid.uuid4(),
        tenant_id=tenant_id,
        project_id=project_id,
        integration_id=integration_id,
        kind=kind,
        channel_id=channel_id,
        thread_ts=thread_ts,
        asked_at=asked,
        first_response_at=first_response_at,
        response_delay_seconds=response_delay_seconds,
        is_resolved=is_resolved,
        entity_version=incoming_version,
        created_at=now,
    )

    update_set: dict[str, Any] = {
        "kind": kind,
        "is_resolved": is_resolved,
        "entity_version": stmt.excluded.entity_version,
    }
    if first_response_at is not None:
        update_set["first_response_at"] = first_response_at
    if response_delay_seconds is not None:
        update_set["response_delay_seconds"] = response_delay_seconds

    stmt = stmt.on_conflict_do_update(
        constraint="uq_communication_thread",
        set_=update_set,
        where=CommunicationEvent.entity_version < stmt.excluded.entity_version,
    ).returning(CommunicationEvent.id)

    res = await db.execute(stmt)
    affected_id = res.scalar_one_or_none()

    if affected_id is not None:
        return VersionedMutationResult(
            applied=True,
            stale_rejected=False,
            entity_id=affected_id,
            incoming_version=incoming_version,
        )

    record_dropped_stale_event("discord")
    logger.warning(
        "STALE_OUT_OF_ORDER_REJECTED provider=discord table=communication_events "
        "channel=%s thread_ts=%s incoming_version=%s",
        channel_id,
        thread_ts,
        incoming_version,
    )
    return VersionedMutationResult(
        applied=False,
        stale_rejected=True,
        entity_id=None,
        incoming_version=incoming_version,
    )


async def ingest_discord_event_in_session(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    payload: Mapping[str, Any],
    event_id: uuid.UUID,
    integration_id: Optional[uuid.UUID] = None,
) -> str:
    """
    Processes a staged Discord `/blocker` HTTP Interaction event under tenant RLS
    with monotonic 64-bit Snowflake `entity_version` ordering protection.
    """
    interaction_type = payload.get("type")
    if interaction_type == 1:
        await complete_webhook_event(db, event_id, tenant_id=tenant_id)
        return "noop:discord_ping"

    data_obj = payload.get("data")
    data_map: Mapping[str, Any] = data_obj if isinstance(data_obj, Mapping) else {}
    cmd_name = str(data_map.get("name") or "").strip().lower()
    if interaction_type == 2 and cmd_name and cmd_name != "blocker":
        await complete_webhook_event(db, event_id, tenant_id=tenant_id)
        return f"noop:unsupported_discord_command:{cmd_name}"

    channel_id, thread_ts, raw_channel_id = _extract_channel_and_thread(payload)
    if not channel_id or not thread_ts:
        await complete_webhook_event(db, event_id, tenant_id=tenant_id)
        return "noop:missing_discord_channel_or_thread"

    project_id = await _resolve_discord_project_id(
        db,
        tenant_id=tenant_id,
        payload=payload,
        channel_id=channel_id,
        raw_channel_id=raw_channel_id,
        integration_id=integration_id,
    )
    if project_id is None:
        await complete_webhook_event(db, event_id, tenant_id=tenant_id)
        return "noop:unlinked_discord_channel"

    incoming_version = extract_entity_version("discord", payload)
    if incoming_version is None:
        await complete_webhook_event(db, event_id, tenant_id=tenant_id)
        return "noop:missing_discord_snowflake"

    asked_at = (
        discord_snowflake_to_datetime(thread_ts)
        or discord_snowflake_to_datetime(incoming_version)
        or datetime.now(timezone.utc)
    )
    options = _extract_command_options(payload)
    is_resolved = bool(payload.get("is_resolved", False) or options.get("resolved", False))
    kind = str(payload.get("kind") or "blocker_thread").strip()[:32]

    first_response_at: Optional[datetime] = None
    response_delay: Optional[int] = None
    event_ts = discord_snowflake_to_datetime(incoming_version)
    if thread_ts != str(incoming_version) and event_ts is not None and event_ts >= asked_at:
        first_response_at = event_ts
        response_delay = max(0, int((event_ts - asked_at).total_seconds()))

    mut_res = await upsert_discord_communication_event_versioned(
        db,
        tenant_id=tenant_id,
        project_id=project_id,
        integration_id=integration_id,
        channel_id=channel_id,
        thread_ts=thread_ts,
        incoming_version=incoming_version,
        kind=kind,
        asked_at=asked_at,
        first_response_at=first_response_at,
        response_delay_seconds=response_delay,
        is_resolved=is_resolved,
    )
    await complete_webhook_event(db, event_id, tenant_id=tenant_id)
    if not mut_res.applied:
        return f"noop:stale_discord_event:{channel_id}:{thread_ts}"
    return f"persisted_communication_event:{mut_res.entity_id}"
