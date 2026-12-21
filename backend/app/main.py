from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
import logging

from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from prometheus_client import CONTENT_TYPE_LATEST, generate_latest
from starlette.types import ASGIApp, Message, Receive, Scope, Send
from app.auth.members_router import router as members_router
from app.notifications.router import router as invitations_router

from app.adr import adr_router
from app.ai.model_integrity import bootstrap_local_inference_models
from app.audit import audit_router
from app.auth import JWKSClient, JWTAuthMiddleware, auth_router
from app.compliance import compliance_router
from app.config import settings
from app.contributors.router import router as contributors_router
from app.db.session import async_engine
from app.dead_letters import dead_letters_router
from app.deployments.router import router as deployments_router
from app.dora import dora_router
from app.integrations import integrations_router
from app.observability import (
    close_metrics_redis,
    instrument_fastapi_app,
    instrument_sqlalchemy_engine,
    refresh_broker_metrics,
    setup_opentelemetry,
    setup_prometheus_instrumentation,
    shutdown_opentelemetry,
)
from app.adr.extraction_router import router as adr_extraction_router
from app.pull_requests import pull_requests_router
from app.projects.router import router as projects_router
from app.refactoring import refactoring_router
from app.search import search_router
from app.tenants import router as tenants_router
from app.tenants import settings_router as tenants_settings_router
from app.verification import verification_router
from app.webhooks import webhooks_router
from app.mobile import mobile_router
from app.ws import WebSocketGatewayManager, ws_router
from app.reconciliation import reconciliation_router
from app.slack_mappings import slack_mappings_router
from app.discord_mappings import discord_mappings_router


logger = logging.getLogger("app.main")


class UnhandledExceptionJSONMiddleware:
    """Catch unhandled exceptions inside CORSMiddleware so 500 responses preserve CORS headers."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        response_started = False

        async def _send(message: Message) -> None:
            nonlocal response_started
            if message["type"] == "http.response.start":
                response_started = True
            await send(message)

        try:
            await self.app(scope, receive, _send)
        except Exception:
            logger.exception(
                "Unhandled exception during %s %s",
                scope.get("method", "?"),
                scope.get("path", "?"),
            )
            if response_started:
                raise
            response = JSONResponse(
                status_code=500,
                content={"detail": "Internal server error"},
            )
            await response(scope, receive, send)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    settings.assert_production_security()
    _app.state.local_model_integrity = bootstrap_local_inference_models()
    try:
        yield
    finally:
        gateway = getattr(_app.state, "ws_gateway", None)
        if gateway is not None:
            await gateway.shutdown()
        await close_metrics_redis()
        shutdown_opentelemetry(final=False)


app = FastAPI(
    title="Engineering Intelligence Platform",
    version="3.0.0",
    lifespan=lifespan,
)

# Initialize OpenTelemetry distributed tracing & DB engine instrumentation (TASK-302-2)
setup_opentelemetry()
instrument_sqlalchemy_engine(async_engine)

# Initialize in-memory JWKS client & pod-local WebSocket fanout gateway on app.state
app.state.jwks_client = JWKSClient(
    jwks_url=settings.jwks_url,
    ttl_seconds=settings.OIDC_JWKS_CACHE_TTL_SECONDS,
    http_timeout=settings.OIDC_JWKS_HTTP_TIMEOUT_SECONDS,
    min_refresh_interval_seconds=settings.OIDC_JWKS_MIN_REFRESH_INTERVAL_SECONDS,
)
app.state.ws_gateway = WebSocketGatewayManager()

# Register JWT authentication middleware FIRST (denies unauthenticated requests on non-public paths)
app.add_middleware(JWTAuthMiddleware)

# Instrument HTTP requests & webhook ACK latency before CORS so CORS stays outermost (TASK-302-1)
setup_prometheus_instrumentation(app)
instrument_fastapi_app(app)

# Convert unhandled exceptions into JSON 500 responses INSIDE CORSMiddleware so Starlette's
# outer ServerErrorMiddleware never strips Access-Control-Allow-Origin headers.
app.add_middleware(UnhandledExceptionJSONMiddleware)

# Register CORS middleware LAST so it wraps outermost in Starlette's middleware stack.
# This ensures that ALL responses (including preflight OPTIONS and 401/403/500 errors from inner middlewares)
# have CORS headers (Access-Control-Allow-Origin, etc.) attached.
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origins,
    allow_origin_regex=settings.cors_allow_origin_regex,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Include authentication endpoints
app.include_router(auth_router)
app.include_router(slack_mappings_router)
app.include_router(discord_mappings_router)
app.include_router(reconciliation_router)
# Include tenant registration and workspace settings endpoints (SCRUM-289, SCRUM-560)
app.include_router(tenants_router)
app.include_router(tenants_settings_router)

# Include contributor pseudonym & GDPR erasure endpoints
app.include_router(contributors_router)
app.include_router(compliance_router)
app.include_router(audit_router)

# Include webhook intake endpoints (SCRUM-335)
app.include_router(webhooks_router)

# Include integration connection and management endpoints (SCRUM-322, SCRUM-323)
app.include_router(integrations_router)
app.include_router(dead_letters_router)

# Member invitations (SCRUM-314, SCRUM-315)
app.include_router(invitations_router)

# Member role management (SCRUM-317)
app.include_router(members_router)
# Include domain feature routers
app.include_router(dora_router)
app.include_router(projects_router)
app.include_router(deployments_router)
app.include_router(refactoring_router)
app.include_router(search_router)
app.include_router(adr_router)
app.include_router(adr_extraction_router)
app.include_router(pull_requests_router)
app.include_router(verification_router)

# Mobile FCM token registration endpoints (SCRUM-494)
app.include_router(mobile_router)

# Real-time WebSocket tenant event stream (TASK-303-1 / TASK-303-2)
app.include_router(ws_router)


@app.get("/health")
async def health_check():
    return {"status": "ok"}


@app.get("/metrics", include_in_schema=False)
async def prometheus_metrics(request: Request) -> Response:
    override_redis = getattr(request.app.state, "metrics_redis", None)
    await refresh_broker_metrics(redis_client=override_redis)
    return Response(content=generate_latest(), media_type=CONTENT_TYPE_LATEST)
