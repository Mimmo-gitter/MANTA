"""GDPR Article 17 Compliance package (SCRUM-655 / TASK-417-1)."""

from app.compliance.router import router as compliance_router
from app.compliance.schemas import AnonymizeContributorRequest, AnonymizeContributorResponse
from app.compliance.service import (
    COMPLIANCE_DESTROY_SALT_JOB_TYPE,
    DELETED_SENTINEL,
    ContributorNotFoundError,
    KMSUnavailableError,
    anonymize_contributor,
    anonymize_contributor_in_session,
    process_salt_destruction_job,
)

__all__ = [
    "COMPLIANCE_DESTROY_SALT_JOB_TYPE",
    "ContributorNotFoundError",
    "DELETED_SENTINEL",
    "KMSUnavailableError",
    "AnonymizeContributorRequest",
    "AnonymizeContributorResponse",
    "anonymize_contributor",
    "anonymize_contributor_in_session",
    "compliance_router",
    "process_salt_destruction_job",
]
