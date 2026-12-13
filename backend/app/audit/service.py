"""Structured Security Audit Logging Pipeline (SCRUM-659 / TASK-418-1).

Provides:
- Recursive secret scrubbing for logs and AuditLog JSONB payloads.
- 9-field structured JSON log emission on ``manta.security.audit``:
  timestamp, tenant_id, trace_id, component, severity, operation, actor, target, outcome.
- Persistent ``AuditLog`` creation inside an active DB session or best-effort standalone TX.
- Filtered, tenant-RLS-scoped querying for ``GET /api/v1/audit-log``.
"""

from __future__ import annotations

from datetime import datetime, timezone
import ipaddress
import json
import logging
import re
from typing import Any, Literal, Optional
import uuid

from fastapi import Request
from sqlalchemy import String, cast, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.audit.schemas import AuditLogEntryResponse
from app.core.uuidv7 import generate_uuidv7
from app.db.models.models import AuditLog, User
from app.db.session import get_tenant_db_context

REDACTED_VALUE = "[REDACTED]"

audit_json_logger = logging.getLogger("manta.security.audit")
module_logger = logging.getLogger("app.audit.service")

_SENSITIVE_KEY_RE = re.compile(
    r"(password|passwd|secret|token|api[_-]?key|authorization|auth[_-]?header|"
    r"cookie|private[_-]?key|signing[_-]?key|salt|credential|client[_-]?secret|bot[_-]?token)",
    re.IGNORECASE,
)

_SENSITIVE_VALUE_PATTERNS = (
    re.compile(r"gh[pousr]_[A-Za-z0-9_]{8,}"),
    re.compile(r"github_pat_[A-Za-z0-9_]{10,}"),
    re.compile(r"xox[baprs]-[A-Za-z0-9-]{8,}"),
    re.compile(r"sk-[A-Za-z0-9_-]{12,}"),
    re.compile(r"enc:v\d+:[^\s\"']+"),
    re.compile(r"Bearer\s+[A-Za-z0-9._\-]{10,}", re.IGNORECASE),
    re.compile(r"Basic\s+[A-Za-z0-9+/=]{8,}", re.IGNORECASE),
)

OutcomeType = Literal["ALLOWED", "DENIED"]
SeverityType = Literal["INFO", "WARNING", "CRITICAL"]


def _scrub_string(value: str) -> str:
    scrubbed = value
    for pattern in _SENSITIVE_VALUE_PATTERNS:
        scrubbed = pattern.sub(REDACTED_VALUE, scrubbed)
    return scrubbed


def scrub_secrets(value: Any, *, _depth: int = 0) -> Any:
    """Recursively scrub credentials, tokens, salts, and encrypted blobs from arbitrary payloads."""
    if _depth > 16:
        return "[TRUNCATED]"
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, uuid.UUID):
        return str(value)
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, str):
        return _scrub_string(value)
    if isinstance(value, dict):
        cleaned: dict[str, Any] = {}
        for k, v in value.items():
            key_str = str(k)
            if _SENSITIVE_KEY_RE.search(key_str) and not isinstance(v, (bool, int, float)):
                cleaned[key_str] = REDACTED_VALUE if v not in (None, "") else v
            else:
                cleaned[key_str] = scrub_secrets(v, _depth=_depth + 1)
        return cleaned
    if isinstance(value, (list, tuple, set)):
        return [scrub_secrets(item, _depth=_depth + 1) for item in value]
    return _scrub_string(str(value))


def extract_client_ip(request: Optional[Request]) -> Optional[str]:
    """Validate and return client IP suitable for PostgreSQL INET column, or None."""
    if request is None:
        return None
    forwarded = request.headers.get("x-forwarded-for")
    candidate = (
        forwarded.split(",")[0].strip()
        if forwarded
        else (request.client.host if request.client else None)
    )
    if not candidate:
        return None
    try:
        return str(ipaddress.ip_address(candidate))
    except ValueError:
        return None


def extract_trace_id(request: Optional[Request] = None) -> str:
    """Resolve correlation trace ID from request headers or OTel span context, else generate UUID."""
    if request is not None:
        for hdr in ("x-request-id", "x-trace-id", "x-correlation-id", "traceparent"):
            val = request.headers.get(hdr)
            if val and val.strip():
                return val.strip()[:128]
    return uuid.uuid4().hex


def build_security_audit_payload(
    *,
    tenant_id: uuid.UUID | str,
    operation: str,
    actor: str,
    target: str,
    outcome: OutcomeType = "ALLOWED",
    component: str = "api",
    severity: SeverityType = "INFO",
    trace_id: Optional[str] = None,
    timestamp: Optional[datetime] = None,
    details: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    """Construct the canonical 9-field secret-scrubbed structured security audit record."""
    ts = (timestamp or datetime.now(timezone.utc)).astimezone(timezone.utc).isoformat()
    record: dict[str, Any] = {
        "timestamp": ts,
        "tenant_id": str(tenant_id),
        "trace_id": _scrub_string(trace_id or uuid.uuid4().hex),
        "component": component,
        "severity": severity,
        "operation": operation,
        "actor": _scrub_string(actor or "system"),
        "target": _scrub_string(target),
        "outcome": outcome,
    }
    if details:
        record["details"] = scrub_secrets(details)
    return record


def emit_security_audit_log(
    *,
    tenant_id: uuid.UUID | str,
    operation: str,
    actor: str,
    target: str,
    outcome: OutcomeType = "ALLOWED",
    component: str = "api",
    severity: SeverityType = "INFO",
    trace_id: Optional[str] = None,
    timestamp: Optional[datetime] = None,
    details: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    """Emit a single-line secret-scrubbed JSON security log on ``manta.security.audit``."""
    payload = build_security_audit_payload(
        tenant_id=tenant_id,
        operation=operation,
        actor=actor,
        target=target,
        outcome=outcome,
        component=component,
        severity=severity,
        trace_id=trace_id,
        timestamp=timestamp,
        details=details,
    )
    level = logging.WARNING if severity == "WARNING" or outcome == "DENIED" else logging.INFO
    if severity == "CRITICAL":
        level = logging.ERROR
    audit_json_logger.log(level, json.dumps(payload, separators=(",", ":"), sort_keys=True))
    return payload


async def _resolve_actor_user_id(
    db: AsyncSession,
    tenant_id: uuid.UUID,
    *,
    actor_sub: Optional[str] = None,
    actor_email: Optional[str] = None,
    explicit_actor_id: Optional[uuid.UUID] = None,
) -> Optional[uuid.UUID]:
    predicates = []
    if actor_sub:
        predicates.append(User.google_sub == actor_sub)
    if actor_email:
        predicates.append(func.lower(User.email) == actor_email.strip().lower())
    if explicit_actor_id is not None:
        predicates.append(User.id == explicit_actor_id)
    if not predicates:
        return None
    try:
        return await db.scalar(
            select(User.id).where(User.tenant_id == tenant_id, or_(*predicates)).limit(1)
        )
    except Exception:
        return None


def _decorate_payload_after(
    payload_after: Optional[dict[str, Any]],
    *,
    outcome: OutcomeType,
    component: str,
    severity: SeverityType,
    trace_id: str,
    actor_label: str,
) -> dict[str, Any]:
    base = scrub_secrets(payload_after) if isinstance(payload_after, dict) else {}
    if not isinstance(base, dict):
        base = {"value": base}
    base.setdefault("outcome", outcome)
    base.setdefault("component", component)
    base.setdefault("severity", severity)
    base.setdefault("trace_id", trace_id)
    base.setdefault("actor", _scrub_string(actor_label))
    return base


async def record_audit_event(
    *,
    tenant_id: uuid.UUID,
    operation: str,
    entity_type: str,
    entity_id: str,
    outcome: OutcomeType = "ALLOWED",
    component: str = "api",
    severity: SeverityType = "INFO",
    actor_id: Optional[uuid.UUID] = None,
    actor_sub: Optional[str] = None,
    actor_email: Optional[str] = None,
    payload_before: Optional[dict[str, Any]] = None,
    payload_after: Optional[dict[str, Any]] = None,
    request: Optional[Request] = None,
    ip_address: Optional[str] = None,
    user_agent: Optional[str] = None,
    trace_id: Optional[str] = None,
    db: Optional[AsyncSession] = None,
) -> Optional[uuid.UUID]:
    """Scrub secrets, emit the 9-field JSON audit log, and persist an ``AuditLog`` row.

    If ``db`` is provided, adds the row to the caller's active transaction (without committing).
    If ``db`` is None, opens a dedicated ``get_tenant_db_context(tenant_id)`` best-effort transaction.
    """
    now = datetime.now(timezone.utc)
    resolved_trace_id = trace_id or extract_trace_id(request)
    resolved_ip = ip_address if ip_address is not None else extract_client_ip(request)
    if resolved_ip:
        try:
            resolved_ip = str(ipaddress.ip_address(resolved_ip))
        except ValueError:
            resolved_ip = None
    resolved_ua = user_agent or (request.headers.get("user-agent") if request is not None else None)
    actor_label = actor_email or actor_sub or (str(actor_id) if actor_id else "system")
    target = f"{entity_type}:{entity_id}"

    scrubbed_before = scrub_secrets(payload_before) if payload_before is not None else None
    decorated_after = _decorate_payload_after(
        payload_after,
        outcome=outcome,
        component=component,
        severity=severity,
        trace_id=resolved_trace_id,
        actor_label=actor_label,
    )

    emit_security_audit_log(
        tenant_id=tenant_id,
        operation=operation,
        actor=actor_label,
        target=target,
        outcome=outcome,
        component=component,
        severity=severity,
        trace_id=resolved_trace_id,
        timestamp=now,
        details={"before": scrubbed_before, "after": decorated_after},
    )

    audit_id = generate_uuidv7()

    async def _insert(session: AsyncSession) -> None:
        resolved_actor_uuid = actor_id
        if resolved_actor_uuid is None and (actor_sub or actor_email):
            resolved_actor_uuid = await _resolve_actor_user_id(
                session,
                tenant_id,
                actor_sub=actor_sub,
                actor_email=actor_email,
            )
        session.add(
            AuditLog(
                id=audit_id,
                tenant_id=tenant_id,
                actor_id=resolved_actor_uuid,
                action=operation[:64],
                entity_type=entity_type[:64],
                entity_id=str(entity_id)[:64],
                ip_address=resolved_ip,
                user_agent=resolved_ua,
                payload_before=scrubbed_before,
                payload_after=decorated_after,
                occurred_at=now,
            )
        )
        await session.flush()

    if db is not None:
        await _insert(db)
        return audit_id

    try:
        async with get_tenant_db_context(tenant_id) as session:
            await _insert(session)
        return audit_id
    except Exception as exc:
        module_logger.debug("Best-effort audit DB persistence skipped for %s: %s", operation, exc)
        return None


def record_denied_access_audit_best_effort(
    *,
    tenant_id: uuid.UUID,
    actor_sub: Optional[str],
    actor_email: Optional[str],
    required_permissions: set[str] | frozenset[str],
    caller_roles: set[str],
    request: Optional[Request] = None,
    method: Optional[str] = None,
    path: Optional[str] = None,
) -> dict[str, Any]:
    """Emit structured JSON log for RBAC DENIED (HTTP 403).

    Kept synchronous on the JSON emission path so denied middleware/dependency calls always
    emit their audit log immediately even without an active DB session.
    """
    req_method = method or (request.method if request is not None else "HTTP")
    req_path = path or (request.url.path if request is not None else "/")
    actor_label = actor_email or actor_sub or "anonymous"
    return emit_security_audit_log(
        tenant_id=tenant_id,
        operation="rbac.denied",
        actor=actor_label,
        target=f"{req_method} {req_path}",
        outcome="DENIED",
        component="rbac",
        severity="WARNING",
        trace_id=extract_trace_id(request),
        details={
            "required_permissions": sorted(required_permissions),
            "caller_roles": sorted(caller_roles),
        },
    )


async def persist_denied_access_audit(
    *,
    tenant_id: uuid.UUID,
    actor_sub: Optional[str],
    actor_email: Optional[str],
    required_permissions: set[str] | frozenset[str],
    caller_roles: set[str],
    request: Optional[Request] = None,
    method: Optional[str] = None,
    path: Optional[str] = None,
) -> Optional[uuid.UUID]:
    """Emit DENIED structured log AND persist an AuditLog row best-effort."""
    req_method = method or (request.method if request is not None else "HTTP")
    req_path = path or (request.url.path if request is not None else "/")
    target_path = f"{req_method} {req_path}"[:64]
    return await record_audit_event(
        tenant_id=tenant_id,
        operation="rbac.denied",
        entity_type="endpoint",
        entity_id=target_path,
        outcome="DENIED",
        component="rbac",
        severity="WARNING",
        actor_sub=actor_sub,
        actor_email=actor_email,
        payload_before=None,
        payload_after={
            "required_permissions": sorted(required_permissions),
            "caller_roles": sorted(caller_roles),
            "path": req_path,
            "method": req_method,
        },
        request=request,
        db=None,
    )


async def query_audit_logs(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    actor: Optional[str] = None,
    operation: Optional[str] = None,
    outcome: Optional[str] = None,
    from_date: Optional[datetime] = None,
    to_date: Optional[datetime] = None,
    limit: int = 50,
    offset: int = 0,
) -> tuple[list[AuditLogEntryResponse], int]:
    """Query tenant-scoped AuditLog rows with optional actor, operation, outcome, and date filters."""
    conditions: list[Any] = [AuditLog.tenant_id == tenant_id]

    if actor and actor.strip():
        clean_actor = actor.strip()
        pattern = f"%{clean_actor.lower()}%"
        actor_clauses: list[Any] = [
            func.lower(func.coalesce(User.email, "")).like(pattern),
            func.lower(func.coalesce(User.full_name, "")).like(pattern),
            func.lower(cast(AuditLog.payload_after["actor"].astext, String)).like(pattern),
        ]
        try:
            actor_uuid = uuid.UUID(clean_actor)
            actor_clauses.append(AuditLog.actor_id == actor_uuid)
        except ValueError:
            pass
        conditions.append(or_(*actor_clauses))

    if operation and operation.strip():
        op_pattern = f"%{operation.strip().lower()}%"
        conditions.append(func.lower(AuditLog.action).like(op_pattern))

    if outcome and outcome.strip():
        norm_outcome = outcome.strip().upper()
        if norm_outcome == "DENIED":
            conditions.append(
                or_(
                    AuditLog.action == "rbac.denied",
                    AuditLog.payload_after["outcome"].astext == "DENIED",
                )
            )
        elif norm_outcome == "ALLOWED":
            conditions.append(
                AuditLog.action != "rbac.denied",
            )
            conditions.append(
                or_(
                    AuditLog.payload_after.is_(None),
                    AuditLog.payload_after["outcome"].astext.is_(None),
                    AuditLog.payload_after["outcome"].astext == "ALLOWED",
                )
            )

    if from_date is not None:
        conditions.append(AuditLog.occurred_at >= from_date)
    if to_date is not None:
        conditions.append(AuditLog.occurred_at <= to_date)

    count_stmt = (
        select(func.count(AuditLog.id))
        .select_from(AuditLog)
        .outerjoin(User, AuditLog.actor_id == User.id)
        .where(*conditions)
    )
    total = int((await db.scalar(count_stmt)) or 0)

    rows_stmt = (
        select(AuditLog, User.email, User.full_name)
        .outerjoin(User, AuditLog.actor_id == User.id)
        .where(*conditions)
        .order_by(AuditLog.occurred_at.desc(), AuditLog.id.desc())
        .limit(limit)
        .offset(offset)
    )
    rows = (await db.execute(rows_stmt)).all()

    items: list[AuditLogEntryResponse] = []
    for audit_row, user_email, user_name in rows:
        after_meta = audit_row.payload_after if isinstance(audit_row.payload_after, dict) else {}
        derived_outcome: OutcomeType = (
            "DENIED"
            if audit_row.action == "rbac.denied" or after_meta.get("outcome") == "DENIED"
            else "ALLOWED"
        )
        actor_display = (
            user_email
            or after_meta.get("actor")
            or (str(audit_row.actor_id) if audit_row.actor_id else "system")
        )
        items.append(
            AuditLogEntryResponse(
                id=audit_row.id,
                tenant_id=audit_row.tenant_id,
                actor_id=audit_row.actor_id,
                actor_email=user_email,
                actor_name=user_name,
                actor=str(actor_display),
                operation=audit_row.action,
                action=audit_row.action,
                entity_type=audit_row.entity_type,
                entity_id=audit_row.entity_id,
                target=f"{audit_row.entity_type}:{audit_row.entity_id}",
                outcome=derived_outcome,
                severity=str(
                    after_meta.get("severity")
                    or ("WARNING" if derived_outcome == "DENIED" else "INFO")
                ),
                component=str(after_meta.get("component") or "api"),
                trace_id=(str(after_meta.get("trace_id")) if after_meta.get("trace_id") else None),
                ip_address=str(audit_row.ip_address) if audit_row.ip_address else None,
                user_agent=audit_row.user_agent,
                payload_before=audit_row.payload_before,
                payload_after=audit_row.payload_after,
                occurred_at=audit_row.occurred_at,
            )
        )
    return items, total
