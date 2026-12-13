"""Security Audit Logging package (SCRUM-659 / TASK-418-1)."""

from app.audit.router import router as audit_router
from app.audit.schemas import AuditLogEntryResponse, AuditLogListResponse
from app.audit.service import (
    audit_json_logger,
    build_security_audit_payload,
    emit_security_audit_log,
    persist_denied_access_audit,
    query_audit_logs,
    record_audit_event,
    record_denied_access_audit_best_effort,
    scrub_secrets,
)

__all__ = [
    "AuditLogEntryResponse",
    "AuditLogListResponse",
    "audit_json_logger",
    "audit_router",
    "build_security_audit_payload",
    "emit_security_audit_log",
    "persist_denied_access_audit",
    "query_audit_logs",
    "record_audit_event",
    "record_denied_access_audit_best_effort",
    "scrub_secrets",
]
