"""Jira project discovery and tenant-scoped M.A.N.T.A. project mappings."""

from __future__ import annotations

import base64
from typing import Any
import uuid

import httpx
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.models import Integration, Project, ProjectLink
from app.db.session import get_tenant_db_context
from app.integrations.credentials import decrypt_integration_credentials
from app.integrations.schemas import JiraProjectMappingResponse, JiraProjectOption

JIRA_LINK_TYPES = ("jira_project", "jira", "jira_board", "jira_key")


class JiraProjectMappingError(Exception):
    def __init__(self, status_code: int, detail: str):
        self.status_code = status_code
        self.detail = detail
        super().__init__(detail)


async def _load_jira_integration(
    db: AsyncSession, tenant_id: uuid.UUID, integration_id: uuid.UUID, *, active: bool
) -> Integration:
    row = (
        await db.execute(
            select(Integration).where(
                Integration.id == integration_id,
                Integration.tenant_id == tenant_id,
                Integration.provider == "jira",
                *([Integration.is_active.is_(True)] if active else []),
            )
        )
    ).scalar_one_or_none()
    if row is None:
        raise JiraProjectMappingError(
            404 if active else 404,
            "Active Jira integration not found" if active else "Jira integration not found",
        )
    return row


async def discover_jira_projects(
    tenant_id: uuid.UUID, integration_id: uuid.UUID
) -> list[JiraProjectOption]:
    async with get_tenant_db_context(tenant_id) as db:
        integration = await _load_jira_integration(db, tenant_id, integration_id, active=True)
        credentials = decrypt_integration_credentials(integration)

    return await _discover_with_credentials(credentials)


def _mapping_response(
    link: ProjectLink, project: Project, integration: Integration
) -> JiraProjectMappingResponse:
    return JiraProjectMappingResponse(
        id=link.id,
        integration_id=integration.id,
        integration_active=integration.is_active,
        jira_project_key=link.external_id,
        project_id=project.id,
        project_name=project.name,
        project_slug=project.slug,
        created_at=link.created_at,
    )


async def list_jira_project_mappings(tenant_id: uuid.UUID) -> list[JiraProjectMappingResponse]:
    async with get_tenant_db_context(tenant_id) as db:
        rows = (
            await db.execute(
                select(ProjectLink, Project, Integration)
                .join(Project, Project.id == ProjectLink.project_id)
                .join(Integration, Integration.id == ProjectLink.integration_id)
                .where(
                    ProjectLink.tenant_id == tenant_id,
                    Project.tenant_id == tenant_id,
                    Integration.tenant_id == tenant_id,
                    Integration.provider == "jira",
                    func.lower(ProjectLink.link_type).in_(JIRA_LINK_TYPES),
                )
                .order_by(Project.name, ProjectLink.external_id)
            )
        ).all()
        return [
            _mapping_response(link, project, integration) for link, project, integration in rows
        ]


async def create_jira_project_mapping(
    tenant_id: uuid.UUID, *, integration_id: uuid.UUID, project_id: uuid.UUID, jira_project_key: str
) -> JiraProjectMappingResponse:
    async with get_tenant_db_context(tenant_id) as db:
        integration = await _load_jira_integration(db, tenant_id, integration_id, active=True)
        credentials = decrypt_integration_credentials(integration)
        project = (
            await db.execute(
                select(Project).where(
                    Project.id == project_id,
                    Project.tenant_id == tenant_id,
                    Project.deleted_at.is_(None),
                )
            )
        ).scalar_one_or_none()
        if project is None:
            raise JiraProjectMappingError(404, "M.A.N.T.A. project not found")

        duplicate = (
            await db.execute(
                select(ProjectLink.id)
                .where(
                    ProjectLink.tenant_id == tenant_id,
                    ProjectLink.integration_id == integration_id,
                    func.lower(ProjectLink.link_type).in_(JIRA_LINK_TYPES),
                    func.lower(ProjectLink.external_id) == jira_project_key.casefold(),
                )
                .limit(1)
            )
        ).scalar_one_or_none()
        if duplicate is not None:
            raise JiraProjectMappingError(
                409, "This Jira project is already mapped in this workspace"
            )

    # Verify the selected key against Jira using the integration's existing encrypted credentials.
    discovered = await _discover_with_credentials(credentials)
    jira_option = next(
        (p for p in discovered if p.key.casefold() == jira_project_key.casefold()), None
    )
    if jira_option is None:
        raise JiraProjectMappingError(422, "Jira project key is not available in this workspace")

    async with get_tenant_db_context(tenant_id) as db:
        integration = await _load_jira_integration(db, tenant_id, integration_id, active=True)
        project = (
            await db.execute(
                select(Project).where(
                    Project.id == project_id,
                    Project.tenant_id == tenant_id,
                    Project.deleted_at.is_(None),
                )
            )
        ).scalar_one_or_none()
        if project is None:
            raise JiraProjectMappingError(404, "M.A.N.T.A. project not found")
        duplicate = (
            await db.execute(
                select(ProjectLink.id)
                .where(
                    ProjectLink.tenant_id == tenant_id,
                    ProjectLink.integration_id == integration_id,
                    func.lower(ProjectLink.link_type).in_(JIRA_LINK_TYPES),
                    func.lower(ProjectLink.external_id) == jira_option.key.casefold(),
                )
                .limit(1)
            )
        ).scalar_one_or_none()
        if duplicate is not None:
            raise JiraProjectMappingError(
                409, "This Jira project is already mapped in this workspace"
            )

        link = ProjectLink(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            project_id=project_id,
            integration_id=integration_id,
            link_type="jira_project",
            external_id=jira_option.key,
        )
        db.add(link)
        await db.flush()
        return _mapping_response(link, project, integration)


async def _discover_with_credentials(credentials: dict[str, Any]) -> list[JiraProjectOption]:
    """Fetch available Jira projects without returning credentials to clients."""
    base_url = str(credentials.get("base_url") or "").strip().rstrip("/")
    email = str(credentials.get("email") or "").strip()
    token = str(credentials.get("api_token") or "").strip()
    if not (base_url and email and token):
        raise JiraProjectMappingError(409, "Jira credentials are unavailable; reconnect Jira")
    auth = base64.b64encode(f"{email}:{token}".encode()).decode("ascii")
    headers = {"Authorization": f"Basic {auth}", "Accept": "application/json"}
    result: list[JiraProjectOption] = []
    path = "/rest/api/3/project/search"
    start_at = 0
    async with httpx.AsyncClient(timeout=20.0) as client:
        while True:
            try:
                response = await client.get(
                    f"{base_url}{path}",
                    headers=headers,
                    params={"startAt": start_at, "maxResults": 100},
                )
            except httpx.RequestError as exc:
                raise JiraProjectMappingError(502, "Could not reach the Jira workspace") from exc
            if response.status_code == 404 and path == "/rest/api/3/project/search":
                path = "/rest/api/2/project"
                start_at = 0
                result.clear()
                continue
            if response.status_code in (401, 403):
                raise JiraProjectMappingError(
                    502, "Jira rejected the saved credentials or project access"
                )
            if response.status_code == 404:
                raise JiraProjectMappingError(
                    502, "Jira project discovery is unavailable for this Jira instance"
                )
            if response.status_code >= 400:
                raise JiraProjectMappingError(
                    502, f"Jira project discovery failed ({response.status_code})"
                )
            payload = response.json()
            values = payload.get("values", []) if isinstance(payload, dict) else payload
            total = (
                int(payload.get("total", start_at + len(values)))
                if isinstance(payload, dict)
                else len(values)
            )
            for item in values:
                if isinstance(item, dict) and item.get("key") and item.get("id"):
                    result.append(
                        JiraProjectOption(
                            id=str(item["id"]),
                            key=str(item["key"]),
                            name=str(item.get("name") or item["key"]),
                        )
                    )
            start_at += len(values)
            if (
                not values
                or start_at >= total
                or (isinstance(payload, dict) and payload.get("isLast") is True)
            ):
                break
    return result


async def delete_jira_project_mapping(tenant_id: uuid.UUID, mapping_id: uuid.UUID) -> bool:
    async with get_tenant_db_context(tenant_id) as db:
        link = (
            await db.execute(
                select(ProjectLink)
                .join(Integration, Integration.id == ProjectLink.integration_id)
                .where(
                    ProjectLink.id == mapping_id,
                    ProjectLink.tenant_id == tenant_id,
                    Integration.tenant_id == tenant_id,
                    Integration.provider == "jira",
                    func.lower(ProjectLink.link_type).in_(JIRA_LINK_TYPES),
                )
            )
        ).scalar_one_or_none()
        if link is None:
            return False
        await db.delete(link)
        await db.flush()
        return True
