import logging

import jwt
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Match

from app.auth.errors import AuthError, JWKSUnavailable
from app.auth.jwks import JWKSClient
from app.auth.permissions import (
    FORBIDDEN_RESPONSE,
    find_matched_route,
    get_route_declared_permissions,
)
from app.auth.schemas import TokenClaims
from app.auth.tokens import decode_token, extract_bearer_token, read_kid
from app.config import settings

logger = logging.getLogger("app.auth.middleware")

PUBLIC_PATHS = frozenset(
    {
        "/health",
        "/metrics",
        "/docs",
        "/docs/oauth2-redirect",
        "/redoc",
        "/openapi.json",
        "/tenants/register",
        "/api/v1/invitations/accept",
    }
)
PUBLIC_PATH_PREFIXES: tuple[str, ...] = ("/api/v1/webhooks",)

UNAUTHORIZED = {"detail": "Not authenticated"}


class JWTAuthMiddleware(BaseHTTPMiddleware):
    """
    FastAPI / Starlette middleware enforcing RS256 JWT authentication across
    all protected HTTP routes.

    Note: Starlette BaseHTTPMiddleware only intercepts HTTP requests; WebSocket
    scopes pass through untouched (governed by dedicated WebSocket handlers).
    """

    @staticmethod
    def is_public(path: str) -> bool:
        if path in PUBLIC_PATHS:
            return True
        for prefix in PUBLIC_PATH_PREFIXES:
            if path.startswith(prefix):
                return True
        return False

    @staticmethod
    def _is_health_signal_intake_request(request: Request) -> bool:
        if request.method.upper() != "POST":
            return False
        match, route, _ = find_matched_route(request.app, request.scope)
        if match != Match.FULL or route is None:
            return False
        return getattr(route, "path", None) == "/api/v1/projects/{project_id}/health-signals"

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        # Exempt CORS preflight and public health/documentation endpoints
        if request.method == "OPTIONS" or self.is_public(request.url.path):
            return await call_next(request)

        # Dual-auth health signal intake endpoint accepts HMAC/token webhook auth
        # in addition to OIDC RS256 Bearer JWT auth (Task 68.3).
        if self._is_health_signal_intake_request(request):
            auth_header = request.headers.get("Authorization")
            has_jwt_bearer = False
            if auth_header and auth_header.lower().startswith("bearer "):
                bearer_val = auth_header[7:].strip()
                parts = bearer_val.split(".")
                has_jwt_bearer = (
                    len(parts) == 3 and all(bool(p) for p in parts) and parts[0].startswith("ey")
                )
            if not has_jwt_bearer:
                return await call_next(request)

        client: JWKSClient | None = getattr(request.app.state, "jwks_client", None)
        if client is None:
            logger.error("JWKSClient not configured on app.state")
            return JSONResponse(
                {"detail": "Authentication service misconfigured"},
                status_code=503,
            )

        try:
            token = extract_bearer_token(request.headers.get("Authorization"))
            kid = read_kid(token)
            key = await client.get_signing_key(kid)
            claims = decode_token(
                token,
                key,
                audience=settings.OIDC_AUDIENCE,
                issuer=settings.allowed_issuers,
            )
            request.state.claims = claims
            request.state.tenant_id = claims["tenant_id"]
            request.state.user = TokenClaims.from_claims(claims)
        except JWKSUnavailable:
            logger.warning("JWKS unavailable during token verification")
            return JSONResponse(
                {"detail": "Authentication service unavailable"},
                status_code=503,
            )
        except (AuthError, jwt.PyJWTError) as exc:
            logger.debug("Token validation rejected: %s", exc)
            return JSONResponse(
                UNAUTHORIZED,
                status_code=401,
                headers={"WWW-Authenticate": "Bearer"},
            )

        # Enforce deny-by-default: reject any protected route lacking a declared permission
        match, route, endpoint = find_matched_route(request.app, request.scope)
        if match == Match.FULL:
            declared = get_route_declared_permissions(route, endpoint)
            if not declared:
                logger.warning(
                    "Access denied: protected route '%s' lacks declared permissions (deny-by-default)",
                    request.url.path,
                )
                try:
                    from app.audit.service import persist_denied_access_audit

                    user_claims = getattr(request.state, "user", None)
                    if user_claims is not None:
                        await persist_denied_access_audit(
                            tenant_id=user_claims.tenant_uuid,
                            actor_sub=user_claims.sub,
                            actor_email=user_claims.email,
                            required_permissions={"UNDECLARED_ROUTE"},
                            caller_roles=set(user_claims.roles),
                            request=request,
                        )
                except Exception:
                    pass
                return JSONResponse(
                    FORBIDDEN_RESPONSE,
                    status_code=403,
                )

        return await call_next(request)
