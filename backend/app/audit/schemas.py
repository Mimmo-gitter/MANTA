"""Pydantic schemas for Security Audit Logging (SCRUM-659 / TASK-418-1)."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal, Optional
import uuid

from pydantic import BaseModel, ConfigDict, Field


class AuditLogEntryResponse(BaseModel):
    """Single tenant-scoped security audit entry returned by GET /api/v1/audit-log."""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    actor_id: Optional[uuid.UUID] = None
    actor_email: Optional[str] = None
    actor_name: Optional[str] = None
    actor: str
    operation: str
    action: str
    entity_type: str
    entity_id: str
    target: str
    outcome: Literal["ALLOWED", "DENIED"]
    severity: str = "INFO"
    component: str = "api"
    trace_id: Optional[str] = None
    ip_address: Optional[str] = None
    user_agent: Optional[str] = None
    payload_before: Optional[dict[str, Any]] = None
    payload_after: Optional[dict[str, Any]] = None
    occurred_at: datetime


class AuditLogListResponse(BaseModel):
    """Paginated response envelope for GET /api/v1/audit-log."""

    items: list[AuditLogEntryResponse] = Field(default_factory=list)
    total: int = 0
    limit: int = 50
    offset: int = 0
