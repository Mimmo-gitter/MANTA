from __future__ import annotations

from datetime import datetime, timezone
import logging
from typing import Any, Optional
import uuid

from sqlalchemy import delete, func, or_, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.models import Incident, Integration, Project, ProjectLink
from app.jira.incident_correlation import (
    CANCELLED_STATUSES,
    correlate_incident,
    unlink_cancelled_incident,
)
from app.jira.normalization import normalize_jira_event
from app.jira.service import upsert_issue, upsert_sprint

logger = logging.getLogger("app.jira.webhook_handler")

_JIRA_INCIDENT_NAMESPACE = uuid.UUID("a9f74e8c-6f3b-4c5c-9b89-2d3174c90c11")
_JIRA_PROJECT_LINK_TYPES: tuple[str, ...] = (
    "jira_project",
    "jira",
    "jira_board",
    "jira_key",
)
_INCIDENT_ISSUE_TYPES: frozenset[str] = frozenset({"incident", "production incident"})


def deterministic_jira_incident_id(tenant_id: uuid.UUID, issue_id: uuid.UUID) -> uuid.UUID:
    """Return a stable, tenant-scoped UUIDv5 for mirroring a Jira Incident into `incidents`."""
    return uuid.uuid5(_JIRA_INCIDENT_NAMESPACE, f"{tenant_id}:{issue_id}")


def _extract_jira_project_hints(payload: dict[str, Any]) -> tuple[Optional[str], set[str]]:
    """Extract (jira_project_key, candidate_external_ids) from a Jira issue or sprint webhook."""
    project_key: Optional[str] = None
    candidates: set[str] = set()

    def _add(raw: Any) -> None:
        if raw is None or isinstance(raw, bool):
            return
        cleaned = str(raw).strip()
        if cleaned:
            candidates.add(cleaned.lower())

    issue_dict = payload.get("issue") if isinstance(payload.get("issue"), dict) else {}
    fields = issue_dict.get("fields") if isinstance(issue_dict.get("fields"), dict) else {}
    project_obj = fields.get("project") if isinstance(fields.get("project"), dict) else {}
    if not project_obj and isinstance(payload.get("project"), dict):
        project_obj = payload["project"]

    raw_key = project_obj.get("key") or payload.get("project_key")
    if isinstance(raw_key, str) and raw_key.strip():
        project_key = raw_key.strip()
        _add(project_key)

    _add(project_obj.get("id"))

    issue_key = issue_dict.get("key")
    if isinstance(issue_key, str) and "-" in issue_key:
        prefix = issue_key.split("-", 1)[0].strip()
        if prefix:
            if project_key is None:
                project_key = prefix
            _add(prefix)

    sprint_dict = payload.get("sprint") if isinstance(payload.get("sprint"), dict) else {}
    _add(sprint_dict.get("originBoardId"))
    _add(payload.get("boardId"))

    return project_key, candidates


async def resolve_jira_project_id(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    integration_id: Optional[uuid.UUID],
    payload: dict[str, Any],
) -> Optional[uuid.UUID]:
    """Resolve target MANTA project_id for project-bound or tenant-level Jira integrations.

    Resolution precedence (strictly tenant-scoped under RLS):
    1. `ProjectLink` matching this integration and the Jira project key/id/board id.
    2. Legacy tenant-wide Jira links only when the event has no integration identifier.
    3. Explicitly bound `Integration.project_id` for legacy project-bound integrations.
    4. Explicit `payload.project_id`, then active project slug/name matching the Jira key.
    """
    project_key, candidates = _extract_jira_project_hints(payload)

    if candidates:
        lowered_candidates = sorted(candidates)
        if integration_id is not None:
            linked_for_integ = (
                await db.execute(
                    select(ProjectLink.project_id)
                    .join(Project, Project.id == ProjectLink.project_id)
                    .where(
                        ProjectLink.tenant_id == tenant_id,
                        ProjectLink.integration_id == integration_id,
                        func.lower(ProjectLink.link_type).in_(_JIRA_PROJECT_LINK_TYPES),
                        func.lower(ProjectLink.external_id).in_(lowered_candidates),
                        Project.tenant_id == tenant_id,
                        Project.deleted_at.is_(None),
                    )
                    .limit(1)
                )
            ).scalar_one_or_none()
            if linked_for_integ is not None:
                return linked_for_integ

        # If the integration is known, never route by another Jira workspace's
        # same project key. The integration-bound lookup above already handles
        # both new and legacy Jira link types.
        if integration_id is None:
            linked_by_type = (
                await db.execute(
                    select(ProjectLink.project_id)
                    .join(Project, Project.id == ProjectLink.project_id)
                    .where(
                        ProjectLink.tenant_id == tenant_id,
                        func.lower(ProjectLink.link_type).in_(_JIRA_PROJECT_LINK_TYPES),
                        func.lower(ProjectLink.external_id).in_(lowered_candidates),
                        Project.tenant_id == tenant_id,
                        Project.deleted_at.is_(None),
                    )
                    .limit(1)
                )
            ).scalar_one_or_none()
            if linked_by_type is not None:
                return linked_by_type

    # Keep legacy integrations that are directly bound to one M.A.N.T.A. project,
    # but let an explicit Jira-project mapping win when present.
    if integration_id is not None:
        direct_project_id = (
            await db.execute(
                select(Integration.project_id).where(
                    Integration.id == integration_id,
                    Integration.tenant_id == tenant_id,
                )
            )
        ).scalar_one_or_none()
        if direct_project_id is not None:
            return direct_project_id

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

    if project_key:
        norm_key = project_key.lower()
        slug_match = (
            await db.execute(
                select(Project.id)
                .where(
                    Project.tenant_id == tenant_id,
                    Project.deleted_at.is_(None),
                    or_(
                        func.lower(Project.slug) == norm_key,
                        func.lower(Project.name) == norm_key,
                    ),
                )
                .limit(1)
            )
        ).scalar_one_or_none()
        if slug_match is not None:
            return slug_match

    return None


def _map_jira_priority_to_severity(payload: dict[str, Any]) -> str:
    issue_dict = payload.get("issue") if isinstance(payload.get("issue"), dict) else {}
    fields = issue_dict.get("fields") if isinstance(issue_dict.get("fields"), dict) else {}
    priority_obj = fields.get("priority")
    raw_name = (
        priority_obj.get("name")
        if isinstance(priority_obj, dict)
        else (priority_obj if isinstance(priority_obj, str) else "")
    )
    cleaned = (raw_name or "").strip().lower()
    if cleaned in {"highest", "critical", "blocker", "p0", "p1", "sev-1", "sev1"}:
        return "SEV-1"
    if cleaned in {"high", "major", "p2", "sev-2", "sev2"}:
        return "SEV-2"
    if cleaned in {"medium", "normal", "p3", "sev-3", "sev3"}:
        return "SEV-3"
    if cleaned in {"low", "lowest", "minor", "trivial", "p4", "sev-4", "sev4"}:
        return "SEV-4"
    return "SEV-2"


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


async def sync_jira_incident_record(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    issue: Any,
    payload: dict[str, Any],
    deployment_id: Optional[uuid.UUID] = None,
    fallback_started_at: Optional[datetime] = None,
) -> uuid.UUID:
    """Idempotently mirror an active Jira Incident into `incidents` for US-71/US-39 spike checks."""
    incident_id = deterministic_jira_incident_id(tenant_id, issue.id)
    now = datetime.now(timezone.utc)
    started_at = _ensure_utc(issue.created_at or fallback_started_at or now)
    resolved_at = _ensure_utc(issue.resolved_at) if issue.resolved_at is not None else None
    recovery_seconds: Optional[float] = None
    if resolved_at is not None and resolved_at >= started_at:
        recovery_seconds = round((resolved_at - started_at).total_seconds(), 2)

    severity = _map_jira_priority_to_severity(payload)

    stmt = pg_insert(Incident).values(
        id=incident_id,
        tenant_id=tenant_id,
        project_id=issue.project_id,
        deployment_id=deployment_id,
        started_at=started_at,
        resolved_at=resolved_at,
        recovery_time_seconds=recovery_seconds,
        severity=severity,
        created_at=now,
    )
    update_values: dict[str, Any] = {
        "project_id": issue.project_id,
        "started_at": started_at,
        "resolved_at": resolved_at,
        "recovery_time_seconds": recovery_seconds,
        "severity": severity,
    }
    if deployment_id is not None:
        update_values["deployment_id"] = deployment_id

    stmt = stmt.on_conflict_do_update(
        index_elements=["id"],
        set_=update_values,
    )
    await db.execute(stmt)
    await db.flush()
    return incident_id


async def delete_mirrored_jira_incident(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    issue_id: uuid.UUID,
) -> int:
    """Remove mirrored `incidents` row when a Jira Incident transitions to a cancelled status."""
    incident_id = deterministic_jira_incident_id(tenant_id, issue_id)
    res = await db.execute(
        delete(Incident).where(
            Incident.id == incident_id,
            Incident.tenant_id == tenant_id,
        )
    )
    await db.flush()
    return int(res.rowcount or 0)


async def handle_jira_event(db: AsyncSession, event: Any, tenant_id: uuid.UUID) -> str:
    payload = event.payload if isinstance(event.payload, dict) else {}
    n = normalize_jira_event(event.event_type, payload, received_at=event.received_at)
    if n.kind == "noop":
        return f"noop:{n.reason}"

    project_id = await resolve_jira_project_id(
        db,
        tenant_id=tenant_id,
        integration_id=getattr(event, "integration_id", None),
        payload=payload,
    )
    if project_id is None:
        logger.warning(
            "Jira webhook %s could not resolve project_id from integration or ProjectLink/key",
            getattr(event, "id", None),
        )
        return "noop:unlinked_jira_integration"

    if n.kind == "sprint":
        sprint = await upsert_sprint(db, tenant_id=tenant_id, project_id=project_id, s=n.sprint)
        return f"persisted_sprint:{sprint.id}"

    issue, applied = await upsert_issue(
        db,
        tenant_id=tenant_id,
        project_id=project_id,
        n=n.issue,
        integration_id=getattr(event, "integration_id", None),
    )

    if not applied:
        event_integration_id = getattr(event, "integration_id", None)

        if (
            issue.integration_id != event_integration_id
            or issue.project_id != project_id
        ):
            return f"noop:issue_ownership_conflict:{issue.external_key}"

        return f"noop:stale_issue_version:{issue.external_key}"

    if (issue.issue_type or "").strip().lower() in _INCIDENT_ISSUE_TYPES:
        if (issue.status or "").strip().lower() in CANCELLED_STATUSES:
            await unlink_cancelled_incident(db, issue)
            await delete_mirrored_jira_incident(db, tenant_id=tenant_id, issue_id=issue.id)
        else:
            link = await correlate_incident(db, issue)
            await sync_jira_incident_record(
                db,
                tenant_id=tenant_id,
                issue=issue,
                payload=payload,
                deployment_id=link.deployment_id if link is not None else None,
                fallback_started_at=getattr(event, "received_at", None),
            )

    return f"persisted_issue:{issue.id}"
