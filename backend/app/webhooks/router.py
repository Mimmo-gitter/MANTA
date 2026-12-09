"""
SCRUM-335, SCRUM-325, SCRUM-326, SCRUM-327, SCRUM-331:
Webhook Intake API Router with Signature Verification, Idempotency, and Failure Resilience.

Features:
- `POST /api/v1/webhooks/{provider}`: Ingests webhooks with automatic provider delivery extraction.
- `POST /api/v1/webhooks/integrations/{integration_id}`: Integration-bound webhook endpoint.
  * Resolves tenant strictly from integration ID (SCRUM-327).
  * Decrypts integration secret and verifies HMAC-SHA256 signature (SCRUM-325, SCRUM-326).
  * Enforces 5-minute replay window on Slack webhooks (SCRUM-326).
- Returns HTTP 202 Accepted immediately upon staging (or idempotent duplicate recognition).
- Returns HTTP 503 with Retry-After header if PostgreSQL is unavailable (SCRUM-331).
"""

from collections.abc import Mapping
import json
import logging
from typing import Any
import uuid

import asyncpg
from fastapi import APIRouter, Header, HTTPException, Request, status
from fastapi.responses import JSONResponse
from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError, ProgrammingError, SQLAlchemyError

from app.config import settings
from app.db.models.models import Integration
from app.db.session import AsyncSessionLocal, get_tenant_db_context
from app.integrations.crypto import encryption_service
from app.observability.metrics import normalize_webhook_provider
from app.projects.health_service import handle_project_health_signal_http
from app.projects.schemas import HealthSignalIngestResponse
from app.webhooks.delivery import extract_delivery_id
from app.webhooks.enqueue import enqueue_staged_event_best_effort
from app.webhooks.schemas import WebhookIntakeResponse
from app.webhooks.service import stage_webhook_event_idempotent
from app.webhooks.verification import verify_signature_for_provider

logger = logging.getLogger("app.webhooks.router")

router = APIRouter(prefix="/api/v1/webhooks", tags=["Webhooks"])

_DB_OUTAGE_EXCEPTIONS = (
    SQLAlchemyError,
    DBAPIError,
    asyncpg.PostgresError,
    asyncpg.InterfaceError,
    ConnectionError,
    OSError,
    TimeoutError,
)

_ROUTE_LOOKUP_SQL = text(
    "SELECT id, tenant_id, provider, webhook_secret_hash, is_active "
    "FROM get_webhook_integration_route(:id)"
)
_SET_TENANT_CONFIG_SQL = text("SELECT set_config('app.current_tenant_id', :tenant_id, true)")
_DECRYPTED_SECRET_CACHE: dict[tuple[str, str], str] = {}


async def _read_request_data(request: Request) -> tuple[dict[str, Any], bytes, str | None]:
    """Safely extracts parsed JSON dict, raw bytes, and validated JSON string from request."""
    raw_body = await request.body()
    payload: dict[str, Any] = {}
    raw_payload_json: str | None = None
    if raw_body:
        try:
            decoded = raw_body.decode("utf-8")
            parsed = json.loads(decoded)
            if isinstance(parsed, dict):
                payload = parsed
                raw_payload_json = decoded
        except Exception:
            payload = {"raw": raw_body.decode("utf-8", errors="replace")}
    return payload, raw_body, raw_payload_json


@router.post(
    "/projects/{project_id}/health",
    response_model=HealthSignalIngestResponse,
    status_code=status.HTTP_200_OK,
    summary="Ingest authenticated production health signal webhook for a project",
)
async def ingest_project_health_webhook(
    project_id: uuid.UUID,
    request: Request,
    x_tenant_id: str | None = Header(None, alias="X-Tenant-ID"),
) -> HealthSignalIngestResponse:
    """
    SCRUM-452 / SCRUM-453 (US-68):
    Webhook alias for POST /api/v1/projects/{project_id}/health-signals.
    Verifies HMAC-SHA256 signature or webhook secret token and executes the
    idempotent production_failures session state machine under tenant RLS.
    """
    request.state.webhook_provider = "health"
    return await handle_project_health_signal_http(
        project_id=project_id,
        request=request,
        x_tenant_id=x_tenant_id,
    )


@router.post(
    "/{provider}",
    response_model=WebhookIntakeResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Ingest incoming webhook with idempotent duplicate delivery protection",
)
async def ingest_webhook_by_provider(
    provider: str,
    request: Request,
    x_tenant_id: str | None = Header(None, alias="X-Tenant-ID"),
    x_webhook_secret: str | None = Header(None, alias="X-Webhook-Secret"),
) -> WebhookIntakeResponse:
    """
    SCRUM-335: Ingest webhooks, extract provider-specific delivery identifier,
    and stage into database with ON CONFLICT DO NOTHING.
    SCRUM-331: Returns HTTP 503 with Retry-After if database is unavailable.
    """
    if settings.is_production:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=(
                "Legacy provider webhook endpoint is disabled in production. "
                "Use /api/v1/webhooks/integrations/{integration_id}."
            ),
        )

    prov = provider.lower().strip()
    request.state.webhook_provider = normalize_webhook_provider(prov)
    if prov not in {"github", "jira", "slack", "argocd", "generic"}:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Unsupported webhook provider '{provider}'",
        )

    payload, raw_body, raw_payload_json = await _read_request_data(request)

    # 1. Fail-closed signature authentication for ALL providers on legacy route (TASK-401-1)
    if not x_webhook_secret or not x_webhook_secret.strip():
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=f"Missing X-Webhook-Secret header for '{prov}' webhook authentication",
            headers={"WWW-Authenticate": "WebhookSignature"},
        )
    verify_signature_for_provider(
        provider=prov,
        secret=x_webhook_secret,
        raw_body=raw_body,
        headers=request.headers,
    )

    # 2. Resolve explicit tenant ID (never silently route to a hardcoded fallback tenant)
    if not x_tenant_id or not x_tenant_id.strip():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Missing X-Tenant-ID header (must be UUID)",
        )
    try:
        resolved_tenant_id = uuid.UUID(x_tenant_id.strip())
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid X-Tenant-ID format (must be UUID)",
        )

    # 3. Extract provider delivery ID
    delivery_id = extract_delivery_id(
        provider=prov,
        headers=request.headers,
        payload=payload,
        raw_body=raw_body,
    )

    # 4. Determine event type if present
    event_type = (
        request.headers.get("x-github-event")
        or request.headers.get("x-atlassian-webhook-event")
        or request.headers.get("x-argocd-event")
        or payload.get("hookType")
        or payload.get("event_type")
        or payload.get("type")
        or ("postsync" if prov == "argocd" else "webhook")
    )

    # 5. Idempotently stage event into database under tenant context (SCRUM-331 resilient)
    try:
        async with get_tenant_db_context(resolved_tenant_id) as session:
            result = await stage_webhook_event_idempotent(
                db=session,
                tenant_id=resolved_tenant_id,
                provider=prov,
                provider_delivery_id=delivery_id,
                payload=payload,
                event_type=str(event_type)[:64],
                raw_payload_json=raw_payload_json,
            )
    except _DB_OUTAGE_EXCEPTIONS as exc:
        logger.error(f"Database unavailable during provider webhook staging: {exc}")
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Database storage service unavailable. Please retry delivery.",
            headers={"Retry-After": "30"},
        )

    # 6. Immediate post-commit enqueue to Valkey/Redis (SCRUM-388)
    if not result.is_duplicate and result.event_id is not None:
        await enqueue_staged_event_best_effort(
            event_id=result.event_id,
            tenant_id=resolved_tenant_id,
            provider=prov,
            event_type=str(event_type)[:64],
        )

    return WebhookIntakeResponse(
        status="accepted",
        duplicate=result.is_duplicate,
        provider=prov,
        delivery_id=result.delivery_id,
        event_id=result.event_id,
        message=(
            "Duplicate webhook ignored (already staged)"
            if result.is_duplicate
            else "Webhook staged successfully"
        ),
    )


async def _fallback_lookup_integration_route(
    integration_id: uuid.UUID,
    x_tenant_id: str | None,
) -> dict[str, Any] | None:
    """Fallback lookup if SECURITY DEFINER function get_webhook_integration_route is unmigrated."""
    query = select(
        Integration.id,
        Integration.tenant_id,
        Integration.provider,
        Integration.webhook_secret_hash,
        Integration.is_active,
    ).where(
        Integration.id == integration_id,
        Integration.is_active.is_(True),
    )
    if x_tenant_id:
        tenant_uuid = uuid.UUID(x_tenant_id)
        async with get_tenant_db_context(tenant_uuid) as session:
            res = await session.execute(query)
            t_row = res.first()
    else:
        async with AsyncSessionLocal() as session:
            res = await session.execute(query)
            t_row = res.first()

    if not t_row:
        return None
    return {
        "id": t_row[0],
        "tenant_id": t_row[1],
        "provider": t_row[2],
        "webhook_secret_hash": t_row[3],
        "is_active": t_row[4],
    }


def _verify_and_extract_for_integration(
    integration_id: uuid.UUID,
    row: Mapping[str, Any] | None,
    request: Request,
    payload: dict[str, Any],
    raw_body: bytes,
) -> tuple[uuid.UUID, str, str, str]:
    """Validates active integration status, decrypts secret, verifies HMAC, and extracts metadata."""
    if not row or not row.get("is_active"):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Integration not found or inactive",
        )

    tenant_id: uuid.UUID = row["tenant_id"]
    provider: str = row["provider"]
    prov_clean = provider.lower().strip()
    request.state.webhook_provider = normalize_webhook_provider(prov_clean)
    secret_hash: str | None = row.get("webhook_secret_hash")

    if prov_clean in {"argocd", "discord"} and (not secret_hash or not str(secret_hash).strip()):
        detail_msg = (
            "Missing configured Discord Ed25519 public key for integration"
            if prov_clean == "discord"
            else "Missing configured webhook secret for ArgoCD integration"
        )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=detail_msg,
            headers={"WWW-Authenticate": "WebhookSignature"},
        )

    if secret_hash:
        raw_secret = secret_hash
        if encryption_service.is_encrypted(secret_hash):
            cache_key = (encryption_service.active_key_id, secret_hash)
            cached_secret = _DECRYPTED_SECRET_CACHE.get(cache_key)
            if cached_secret is not None:
                raw_secret = cached_secret
            else:
                try:
                    raw_secret = encryption_service.decrypt(secret_hash)
                    if len(_DECRYPTED_SECRET_CACHE) < 1024:
                        _DECRYPTED_SECRET_CACHE[cache_key] = raw_secret
                except Exception as exc:
                    logger.error(
                        f"Failed to decrypt integration secret for {integration_id}: {exc}"
                    )
                    raise HTTPException(
                        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                        detail="Failed to decrypt integration credential",
                    )

        if prov_clean in {"argocd", "discord"} and not str(raw_secret).strip():
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail=f"Missing configured webhook secret/public key for {prov_clean} integration",
                headers={"WWW-Authenticate": "WebhookSignature"},
            )

        verify_signature_for_provider(
            provider=provider,
            secret=raw_secret,
            raw_body=raw_body,
            headers=request.headers,
        )

    delivery_id = extract_delivery_id(
        provider=provider,
        headers=request.headers,
        payload=payload,
        raw_body=raw_body,
    )
    if prov_clean == "discord":
        interaction_type = payload.get("type")
        data_dict = payload.get("data") if isinstance(payload.get("data"), dict) else {}
        cmd_name = str(data_dict.get("name") or "").strip().lower()
        if interaction_type == 1:
            event_type = "discord:ping"
        elif interaction_type == 2 and cmd_name:
            event_type = f"discord:command:{cmd_name}"
        elif interaction_type == 2:
            event_type = "discord:application_command"
        else:
            event_type = f"discord:interaction:{interaction_type}"
    else:
        event_type = (
            request.headers.get("x-github-event")
            or request.headers.get("x-atlassian-webhook-event")
            or request.headers.get("x-argocd-event")
            or payload.get("hookType")
            or payload.get("event_type")
            or payload.get("type")
            or ("postsync" if prov_clean == "argocd" else "webhook")
        )
    return tenant_id, provider, delivery_id, str(event_type)[:64]


def _discord_interaction_ack_response(payload: Mapping[str, Any]) -> JSONResponse:
    """TASK-424-2: Return Discord HTTP 200 Interactions JSON response contract."""
    if payload.get("type") == 1:
        return JSONResponse(status_code=status.HTTP_200_OK, content={"type": 1})
    return JSONResponse(
        status_code=status.HTTP_200_OK,
        content={
            "type": 4,
            "data": {
                "content": "Blocker recorded in M.A.N.T.A.",
                "flags": 64,
            },
        },
    )


@router.post(
    "/integrations/{integration_id}",
    response_model=WebhookIntakeResponse,
    status_code=status.HTTP_202_ACCEPTED,
    summary="Ingest incoming webhook bound to a specific integration with signature verification",
)
async def ingest_webhook_for_integration(
    integration_id: uuid.UUID,
    request: Request,
    x_tenant_id: str | None = Header(None, alias="X-Tenant-ID"),
) -> WebhookIntakeResponse | JSONResponse:
    """
    SCRUM-327: Resolves tenant strictly from integration ID. Rejects unknown IDs with HTTP 404.
    SCRUM-325, SCRUM-326 & TASK-424-2: Verifies provider HMAC-SHA256 / Discord Ed25519 signature
    and 5-minute replay window.
    SCRUM-335: Idempotent staging in webhook_events within a single pooled transaction.
    TASK-424-2: Returns HTTP 200 JSONResponse for Discord Interactions (type=1 PING & type=2 /blocker).
    SCRUM-331: Returns HTTP 503 with Retry-After if database is unavailable.
    """
    request.state.webhook_provider = "unknown"
    payload, raw_body, raw_payload_json = await _read_request_data(request)

    is_discord_ping = False
    try:
        try:
            async with AsyncSessionLocal() as session:
                async with session.begin():
                    res = await session.execute(_ROUTE_LOOKUP_SQL, {"id": integration_id})
                    row = res.mappings().first()

                    tenant_id, provider, delivery_id, event_type = (
                        _verify_and_extract_for_integration(
                            integration_id=integration_id,
                            row=row,
                            request=request,
                            payload=payload,
                            raw_body=raw_body,
                        )
                    )

                    if provider.lower().strip() == "discord" and payload.get("type") == 1:
                        is_discord_ping = True
                        result = None
                    else:
                        await session.execute(
                            _SET_TENANT_CONFIG_SQL,
                            {"tenant_id": str(tenant_id)},
                        )
                        result = await stage_webhook_event_idempotent(
                            db=session,
                            tenant_id=tenant_id,
                            integration_id=integration_id,
                            provider=provider,
                            provider_delivery_id=delivery_id,
                            payload=payload,
                            event_type=event_type,
                            raw_payload_json=raw_payload_json,
                        )
        except ProgrammingError as p_exc:
            if "get_webhook_integration_route" not in str(p_exc):
                raise
            fallback_row = await _fallback_lookup_integration_route(integration_id, x_tenant_id)
            tenant_id, provider, delivery_id, event_type = _verify_and_extract_for_integration(
                integration_id=integration_id,
                row=fallback_row,
                request=request,
                payload=payload,
                raw_body=raw_body,
            )
            if provider.lower().strip() == "discord" and payload.get("type") == 1:
                is_discord_ping = True
                result = None
            else:
                async with get_tenant_db_context(tenant_id) as session:
                    result = await stage_webhook_event_idempotent(
                        db=session,
                        tenant_id=tenant_id,
                        integration_id=integration_id,
                        provider=provider,
                        provider_delivery_id=delivery_id,
                        payload=payload,
                        event_type=event_type,
                        raw_payload_json=raw_payload_json,
                    )
    except HTTPException:
        raise
    except _DB_OUTAGE_EXCEPTIONS as exc:
        logger.error(
            f"Failed to stage webhook event for integration {integration_id} due to database outage: {exc}"
        )
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Database storage service unavailable. Please retry delivery.",
            headers={"Retry-After": "30"},
        )

    if is_discord_ping:
        return _discord_interaction_ack_response(payload)

    assert result is not None

    # Immediate post-commit enqueue to Valkey/Redis (SCRUM-388)
    if not result.is_duplicate and result.event_id is not None:
        await enqueue_staged_event_best_effort(
            event_id=result.event_id,
            tenant_id=tenant_id,
            provider=provider,
            event_type=event_type,
        )

    if provider.lower().strip() == "discord":
        return _discord_interaction_ack_response(payload)

    return WebhookIntakeResponse(
        status="accepted",
        duplicate=result.is_duplicate,
        provider=provider,
        delivery_id=result.delivery_id,
        event_id=result.event_id,
        message=(
            "Duplicate webhook ignored (already staged)"
            if result.is_duplicate
            else "Webhook staged successfully"
        ),
    )
