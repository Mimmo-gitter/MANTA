"""FastAPI router for GDPR Article 17 Compliance & Erasure (SCRUM-655 / TASK-417-1)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request, status

from app.auth.permissions import Permission, require_permission
from app.auth.schemas import TokenClaims
from app.compliance.schemas import AnonymizeContributorRequest, AnonymizeContributorResponse
from app.compliance.service import ContributorNotFoundError, anonymize_contributor

from app.compliance.schemas import (
    AnonymizeContributorRequest,
    AnonymizeContributorResponse,
    ErasurePreviewResponse,
)
from app.compliance.service import (
    ContributorNotFoundError,
    anonymize_contributor,
    preview_erasure_scope,
)
from app.db.session import get_tenant_db_context

router = APIRouter(prefix="/api/v1/compliance", tags=["Compliance & Privacy"])

require_anonymize_permission = require_permission(Permission.ANONYMIZE_CONTRIBUTOR)


@router.get(
    "/erasure-preview/{pseudonym_id}",
    response_model=ErasurePreviewResponse,
    summary="Preview GDPR Contributor Erasure Scope",
    description="Read-only estimate of database records affected by contributor erasure.",
)
async def get_erasure_preview(
    pseudonym_id: str,
    current_user: TokenClaims = Depends(require_anonymize_permission),
) -> ErasurePreviewResponse:
    """Return a read-only estimate without executing any erasure operations."""
    async with get_tenant_db_context(current_user.tenant_uuid) as db:
        try:
            return await preview_erasure_scope(
                db,
                tenant_id=current_user.tenant_uuid,
                pseudonym_id=pseudonym_id,
            )
        except ContributorNotFoundError as exc:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Contributor not found.",
            ) from exc


@router.post(
    "/anonymize-contributor",
    response_model=AnonymizeContributorResponse,
    status_code=status.HTTP_200_OK,
    summary="Execute GDPR Article 17 Contributor Erasure",
    description=(
        "Permanently destroy contributor cryptographic salts (queueing retry on KMS outage), "
        "overwrite PostgreSQL PII columns with '[DELETED]', cascade scrub chat mappings, "
        "unlink metric snapshots, purge/re-index ADR vectors, trim Redis streams, and record an audit log."
    ),
)
async def post_anonymize_contributor(
    payload: AnonymizeContributorRequest,
    request: Request,
    current_user: TokenClaims = Depends(require_anonymize_permission),
) -> AnonymizeContributorResponse:
    """Execute irreversible GDPR Article 17 erasure for a contributor."""
    kms_override = getattr(request.app.state, "kms_destroyer", None)
    redis_override = getattr(request.app.state, "compliance_redis", None)
    try:
        return await anonymize_contributor(
            tenant_id=current_user.tenant_uuid,
            req=payload,
            current_user=current_user,
            request=request,
            kms_destroyer=kms_override,
            redis_client=redis_override,
        )
    except ContributorNotFoundError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Contributor not found.",
        ) from exc
