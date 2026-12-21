"""Deployment ingestion domain package."""

from app.deployments.normalization import (
    PRODUCTION_ENV_TOKENS,
    NormalizationResult,
    extract_github_owner_repo,
    is_production_environment,
    normalize_argocd_postsync,
    normalize_commit_sha,
    normalize_environment,
    normalize_github_deployment_status,
)
from app.deployments.schemas import (
    DeploymentActorInput,
    DeploymentOutcome,
    DeploymentSignalSource,
    DirectDeploymentIngestRequest,
    DirectDeploymentResponse,
    NormalizedDeploymentPayload,
)

__all__ = [
    "PRODUCTION_ENV_TOKENS",
    "DeploymentActorInput",
    "DeploymentOutcome",
    "DeploymentSignalSource",
    "DirectDeploymentIngestRequest",
    "DirectDeploymentResponse",
    "NormalizationResult",
    "NormalizedDeploymentPayload",
    "extract_github_owner_repo",
    "is_production_environment",
    "normalize_argocd_postsync",
    "normalize_commit_sha",
    "normalize_environment",
    "normalize_github_deployment_status",
]
