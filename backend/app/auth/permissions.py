from collections.abc import Iterable
from enum import StrEnum
import functools
from functools import lru_cache
import inspect
import json
import logging
from pathlib import Path
from typing import Any
import uuid

from fastapi import HTTPException, Request, WebSocket, WebSocketException, status
import jwt
from pydantic import ValidationError
from sqlalchemy import or_, select
from starlette.requests import HTTPConnection
from starlette.routing import WebSocketRoute

from app.auth.errors import AuthError, JWKSUnavailable
from app.auth.jwks import JWKSClient
from app.auth.schemas import StubEndpointResponse, TokenClaims
from app.auth.tokens import decode_token, extract_bearer_token, read_kid
from app.config import settings
from app.db.models.models import User, UserRole
from app.db.session import get_tenant_db_context

logger = logging.getLogger("app.auth.permissions")

FORBIDDEN_DETAIL = "Forbidden: insufficient permissions"
FORBIDDEN_RESPONSE = {"detail": FORBIDDEN_DETAIL}


class Role(StrEnum):
    """The nine canonical M.A.N.T.A. roles (SRS §2.3 + SCRUM-600)."""

    DEVELOPER = "DEVELOPER"
    SCRUM_MASTER = "SCRUM_MASTER"
    PROJECT_MANAGER = "PROJECT_MANAGER"
    SOLUTION_ARCHITECT = "SOLUTION_ARCHITECT"
    DELIVERY_DIRECTOR = "DELIVERY_DIRECTOR"
    TOP_MANAGEMENT = "TOP_MANAGEMENT"
    TENANT_ADMIN = "TENANT_ADMIN"
    QA_ENGINEER = "QA_ENGINEER"
    DEVOPS_ENGINEER = "DEVOPS_ENGINEER"


class Permission(StrEnum):
    """The twenty-one platform actions defined in the role-permission matrix."""

    VIEW_PROJECT_DORA = "VIEW_PROJECT_DORA"
    VIEW_PORTFOLIO_OVERVIEW = "VIEW_PORTFOLIO_OVERVIEW"
    INGEST_PROJECT_DEPLOYMENTS = "INGEST_PROJECT_DEPLOYMENTS"
    VIEW_SPRINT_BURNDOWN_WIP = "VIEW_SPRINT_BURNDOWN_WIP"
    RECEIVE_SCOPE_CREEP_ALERT = "RECEIVE_SCOPE_CREEP_ALERT"
    REASSIGN_PR_REVIEWER_MOBILE = "REASSIGN_PR_REVIEWER_MOBILE"
    VIEW_OWN_CODE_QUALITY = "VIEW_OWN_CODE_QUALITY"
    VIEW_TECH_DEBT_AND_SCIP_GRAPH = "VIEW_TECH_DEBT_AND_SCIP_GRAPH"
    TRIGGER_REFACTOR_ANALYSIS = "TRIGGER_REFACTOR_ANALYSIS"
    SEARCH_ADR = "SEARCH_ADR"
    APPROVE_ADR_TENANT_PRIVATE = "APPROVE_ADR_TENANT_PRIVATE"
    PUBLISH_GLOBAL_ADR = "PUBLISH_GLOBAL_ADR"
    MANAGE_WEBHOOK_INTEGRATIONS = "MANAGE_WEBHOOK_INTEGRATIONS"
    MANAGE_TENANT_USERS_AND_ROLES = "MANAGE_TENANT_USERS_AND_ROLES"
    MANAGE_OWN_MOBILE_DEVICES = "MANAGE_OWN_MOBILE_DEVICES"
    DEAD_LETTER_VIEW = "DEAD_LETTER_VIEW"
    DEAD_LETTER_REDRIVE = "DEAD_LETTER_REDRIVE"
    VIEW_VERIFICATION_EVIDENCE = "VIEW_VERIFICATION_EVIDENCE"
    VIEW_AUDIT_LOG = "VIEW_AUDIT_LOG"
    MANAGE_AI_MODE = "MANAGE_AI_MODE"
    ANONYMIZE_CONTRIBUTOR = "ANONYMIZE_CONTRIBUTOR"


class PermissionMatrix:
    """Authoritative role-permission matrix loader and decision engine."""

    def __init__(self, matrix_path: Path | str | None = None) -> None:
        if matrix_path is None:
            resolved = Path(__file__).resolve()
            candidates = [
                resolved.parent.parent.parent.parent / "docs" / "roles-permissions.json",
                resolved.parent.parent.parent / "docs" / "roles-permissions.json",
                resolved.parent / "roles-permissions.json",
            ]
            matrix_path = next((p for p in candidates if p.is_file()), candidates[0])
        self.matrix_path = Path(matrix_path)
        if not self.matrix_path.is_file():
            raise FileNotFoundError(f"Role permissions matrix file not found: {self.matrix_path}")

        with open(self.matrix_path, "r", encoding="utf-8") as f:
            data = json.load(f)

        self.version = data.get("version", "1.0.0")
        self.roles_data = {r["id"]: r for r in data.get("roles", [])}
        self.actions_data = {a["id"]: a for a in data.get("actions", [])}
        self.matrix = data.get("matrix", {})

        # Build alias map: e.g. DELIVERY_EXEC -> DELIVERY_DIRECTOR
        self.alias_map: dict[str, str] = {}
        for role_id, role_info in self.roles_data.items():
            for alias in role_info.get("aliases", []):
                self.alias_map[alias.upper().strip()] = role_id.upper().strip()

    def normalize_roles(self, raw_roles: Iterable[str]) -> set[str]:
        """Normalize role identifiers, map deprecated aliases, and keep canonical roles only."""
        normalized = set()
        for r in raw_roles:
            if not isinstance(r, str):
                continue
            clean = r.strip().upper()
            mapped = self.alias_map.get(clean, clean)
            if mapped in self.roles_data:
                normalized.add(mapped)
        return normalized

    def is_allowed(
        self,
        roles: Iterable[str],
        permissions: Iterable[str | Permission],
    ) -> bool:
        """
        Evaluate whether the caller holding `roles` is authorized for at least
        one of the specified `permissions`. Deny by default.
        """
        norm_roles = self.normalize_roles(roles)
        if not norm_roles:
            return False

        norm_perms = {
            p.value if isinstance(p, Permission) else str(p).strip().upper() for p in permissions
        }

        for role in norm_roles:
            role_decisions = self.matrix.get(role, {})
            for perm in norm_perms:
                cell = role_decisions.get(perm)
                if cell and cell.get("decision") == "ALLOW":
                    return True

        return False


@lru_cache(maxsize=1)
def get_permission_matrix() -> PermissionMatrix:
    """Return the cached singleton PermissionMatrix instance."""
    return PermissionMatrix()


async def resolve_caller_roles(user: TokenClaims) -> set[str]:
    """
    Роль читається з БД на кожному запиті, тому зміна ролі діє одразу.
    Токен використовується лише якщо користувача в БД немає (або БД недоступна).
    Деактивований користувач у БД = порожній набір ролей (403).
    """
    matrix = get_permission_matrix()

    conditions = [User.google_sub == user.sub]
    if user.email:
        conditions.append(User.email == user.email)

    try:
        async with get_tenant_db_context(user.tenant_uuid) as session:
            stmt = (
                select(User.role, User.is_active, UserRole.role_id)
                .outerjoin(UserRole, UserRole.user_id == User.id)
                .where(User.tenant_id == user.tenant_uuid, or_(*conditions))
            )
            result = await session.execute(stmt)
            rows = result.all()
    except Exception as exc:
        logger.warning("Role lookup in DB failed for sub '%s': %s", user.sub, exc)
        return matrix.normalize_roles(user.roles)

    if not rows:
        return matrix.normalize_roles(user.roles)

    db_roles: set[str] = set()
    for role_value, is_active, user_role_value in rows:
        if not is_active:
            continue
        if role_value:
            db_roles.add(role_value)
        if user_role_value:
            db_roles.add(user_role_value)

    return matrix.normalize_roles(db_roles)


def _extract_ws_token_and_subprotocol(websocket: WebSocket) -> tuple[str, str | None]:
    """
    Extract WebSocket bearer JWT using the confirmed precedence order:
    1. `Authorization: Bearer <jwt>` header
    2. `?token=<jwt>` query parameter
    3. `Sec-WebSocket-Protocol: bearer, <jwt>` subprotocol list
    """
    auth_header = websocket.headers.get("authorization")
    if auth_header is not None:
        try:
            return extract_bearer_token(auth_header), None
        except AuthError as exc:
            raise WebSocketException(
                code=status.WS_1008_POLICY_VIOLATION,
                reason="Not authenticated",
            ) from exc

    raw_query_token = websocket.query_params.get("token")
    if raw_query_token and raw_query_token.strip():
        token = raw_query_token.strip()
        if token.lower().startswith("bearer "):
            token = token[7:].strip()
        if not token:
            raise WebSocketException(
                code=status.WS_1008_POLICY_VIOLATION,
                reason="Not authenticated",
            )
        return token, None

    ws_proto_header = websocket.headers.get("sec-websocket-protocol")
    if ws_proto_header:
        parts = [part.strip() for part in ws_proto_header.split(",") if part.strip()]
        if len(parts) >= 2 and parts[0].lower() == "bearer":
            return parts[1], parts[0]

    raise WebSocketException(
        code=status.WS_1008_POLICY_VIOLATION,
        reason="Not authenticated",
    )


async def authenticate_websocket(
    websocket: WebSocket,
    *,
    expected_tenant_id: uuid.UUID | str | None = None,
) -> TokenClaims:
    """
    Verify RS256 JWT credentials, issuer/audience claims, and tenant boundary on a
    WebSocket upgrade handshake before `websocket.accept()`.

    Token resolution checks `Authorization: Bearer <token>`, then `?token=<jwt>`,
    then `Sec-WebSocket-Protocol: bearer, <jwt>`.
    """
    token, ws_subprotocol = _extract_ws_token_and_subprotocol(websocket)

    client: JWKSClient | None = getattr(websocket.app.state, "jwks_client", None)
    if client is None:
        logger.error("JWKSClient not configured on app.state during WebSocket handshake")
        raise WebSocketException(
            code=status.WS_1011_INTERNAL_ERROR,
            reason="Authentication service misconfigured",
        )

    try:
        kid = read_kid(token)
        key = await client.get_signing_key(kid)
        claims = decode_token(
            token,
            key,
            audience=settings.OIDC_AUDIENCE,
            issuer=settings.allowed_issuers,
        )
    except JWKSUnavailable as exc:
        logger.warning("JWKS unavailable during WebSocket token verification")
        raise WebSocketException(
            code=status.WS_1011_INTERNAL_ERROR,
            reason="Authentication service unavailable",
        ) from exc
    except (AuthError, jwt.PyJWTError) as exc:
        logger.debug("WebSocket token validation rejected: %s", exc)
        raise WebSocketException(
            code=status.WS_1008_POLICY_VIOLATION,
            reason="Not authenticated",
        ) from exc

    try:
        user = TokenClaims.from_claims(claims)
        if not user.sub or not user.sub.strip():
            raise ValueError("Missing subject claim")
        token_tenant_uuid = user.tenant_uuid
    except (ValidationError, ValueError, KeyError, TypeError) as exc:
        logger.debug("WebSocket claims validation rejected: %s", exc)
        raise WebSocketException(
            code=status.WS_1008_POLICY_VIOLATION,
            reason="Not authenticated",
        ) from exc

    target_tenant = (
        expected_tenant_id
        if expected_tenant_id is not None
        else websocket.path_params.get("tenant_id")
    )
    if target_tenant is not None:
        try:
            target_uuid = (
                target_tenant
                if isinstance(target_tenant, uuid.UUID)
                else uuid.UUID(str(target_tenant).strip())
            )
        except (ValueError, AttributeError) as exc:
            raise WebSocketException(
                code=status.WS_1008_POLICY_VIOLATION,
                reason=FORBIDDEN_DETAIL,
            ) from exc

        if target_uuid != token_tenant_uuid:
            logger.warning(
                "WebSocket cross-tenant access rejected: token tenant %s != target %s",
                token_tenant_uuid,
                target_uuid,
            )
            raise WebSocketException(
                code=status.WS_1008_POLICY_VIOLATION,
                reason=FORBIDDEN_DETAIL,
            )

    websocket.state.claims = claims
    websocket.state.tenant_id = claims["tenant_id"]
    websocket.state.tenant_uuid = token_tenant_uuid
    websocket.state.user = user
    if ws_subprotocol is not None:
        websocket.state.ws_subprotocol = ws_subprotocol
    return user


async def _audit_rbac_denied(
    *,
    conn: HTTPConnection | None,
    user: TokenClaims,
    required_permissions: frozenset[str],
    caller_roles: set[str],
) -> None:
    """Emit structured DENIED audit log and best-effort persist an AuditLog row."""
    try:
        from app.audit.service import persist_denied_access_audit

        req = conn if isinstance(conn, Request) else None
        method = req.method if req is not None else "WEBSOCKET"
        path = conn.url.path if conn is not None else "/"
        await persist_denied_access_audit(
            tenant_id=user.tenant_uuid,
            actor_sub=user.sub,
            actor_email=user.email,
            required_permissions=required_permissions,
            caller_roles=caller_roles,
            request=req,
            method=method,
            path=path,
        )
    except Exception as exc:
        logger.debug("RBAC DENIED audit hook skipped: %s", exc)


class PermissionChecker:
    """
    Dual-purpose permission enforcement callable for HTTP and WebSocket routes:
    - FastAPI dependency: `Depends(require_permission(...))` / `Depends(require_ws_permission(...))`
    - Route decorator: `@require_permission(...)` / `@require_ws_permission(...)`
    """

    def __init__(self, *permissions: Permission | str) -> None:
        if not permissions:
            raise ValueError("require_permission requires at least one declared permission")

        matrix = get_permission_matrix()
        valid_actions = set(matrix.actions_data.keys())

        cleaned_perms: set[str] = set()
        for p in permissions:
            p_str = p.value if isinstance(p, Permission) else str(p).strip().upper()
            if p_str not in valid_actions:
                raise ValueError(
                    f"Unknown permission '{p_str}'. Must be one of: {sorted(valid_actions)}"
                )
            cleaned_perms.add(p_str)

        self._required_permissions = frozenset(cleaned_perms)
        self.required_permissions = self._required_permissions

        async def dependency(conn: HTTPConnection) -> TokenClaims:
            is_ws = isinstance(conn, WebSocket)
            if is_ws:
                user = getattr(conn.state, "user", None)
                if user is None:
                    user = await authenticate_websocket(conn)
            else:
                claims = getattr(conn.state, "claims", None)
                if claims is None:
                    raise HTTPException(
                        status_code=status.HTTP_401_UNAUTHORIZED,
                        detail="Not authenticated",
                        headers={"WWW-Authenticate": "Bearer"},
                    )
                user = TokenClaims.from_claims(claims)

            roles = await resolve_caller_roles(user)
            if not get_permission_matrix().is_allowed(roles, self._required_permissions):
                await _audit_rbac_denied(
                    conn=conn,
                    user=user,
                    required_permissions=self._required_permissions,
                    caller_roles=roles,
                )
                if is_ws:
                    raise WebSocketException(
                        code=status.WS_1008_POLICY_VIOLATION,
                        reason=FORBIDDEN_DETAIL,
                    )
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail=FORBIDDEN_DETAIL,
                )
            return user

        dependency._required_permissions = self._required_permissions
        self._dependency = dependency
        self.__call__ = dependency  # Enables FastAPI coroutine callable detection
        self.__signature__ = inspect.signature(dependency)

    def __call__(self, *args: Any, **kwargs: Any) -> Any:
        # Check if used as decorator: @require_permission(...)
        if (
            len(args) == 1
            and (inspect.iscoroutinefunction(args[0]) or inspect.isfunction(args[0]))
            and not kwargs
        ):
            fn = args[0]
            perms = self._required_permissions

            @functools.wraps(fn)
            async def wrapper(*f_args: Any, **f_kwargs: Any) -> Any:
                req: Request | None = next(
                    (v for v in f_kwargs.values() if isinstance(v, Request)), None
                ) or next((a for a in f_args if isinstance(a, Request)), None)
                ws: WebSocket | None = next(
                    (v for v in f_kwargs.values() if isinstance(v, WebSocket)), None
                ) or next((a for a in f_args if isinstance(a, WebSocket)), None)
                user: TokenClaims | None = next(
                    (v for v in f_kwargs.values() if isinstance(v, TokenClaims)), None
                ) or next((a for a in f_args if isinstance(a, TokenClaims)), None)

                if user is None and ws is not None:
                    user = getattr(ws.state, "user", None)
                    if user is None:
                        user = await authenticate_websocket(ws)

                if user is None and req is not None:
                    user = getattr(req.state, "user", None)
                    if user is None:
                        claims = getattr(req.state, "claims", None)
                        if claims:
                            user = TokenClaims.from_claims(claims)

                if user is None:
                    if ws is not None:
                        raise WebSocketException(
                            code=status.WS_1008_POLICY_VIOLATION,
                            reason="Not authenticated",
                        )
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail=FORBIDDEN_DETAIL,
                    )

                roles = await resolve_caller_roles(user)
                if not get_permission_matrix().is_allowed(roles, perms):
                    await _audit_rbac_denied(
                        conn=ws if ws is not None else req,
                        user=user,
                        required_permissions=perms,
                        caller_roles=roles,
                    )
                    if ws is not None:
                        raise WebSocketException(
                            code=status.WS_1008_POLICY_VIOLATION,
                            reason=FORBIDDEN_DETAIL,
                        )
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail=FORBIDDEN_DETAIL,
                    )

                if inspect.iscoroutinefunction(fn):
                    return await fn(*f_args, **f_kwargs)
                return fn(*f_args, **f_kwargs)

            wrapper._required_permissions = perms
            return wrapper

        # Otherwise delegate to FastAPI dependency
        return self._dependency(*args, **kwargs)


def require_permission(*permissions: Permission | str) -> PermissionChecker:
    """Factory creating a PermissionChecker dependency/decorator."""
    return PermissionChecker(*permissions)


require_ws_permission = require_permission


def build_stub_response(permission: Permission | str) -> StubEndpointResponse:
    """Build standardized payload for unimplemented action stubs."""
    perm_val = (
        permission.value if isinstance(permission, Permission) else str(permission).strip().upper()
    )
    return StubEndpointResponse(
        status="not_implemented",
        action=perm_val,
        detail=f"Action '{perm_val}' is a placeholder stub for functionality delivered in a later iteration.",
    )


def stub_route_kwargs(
    permission: Permission | str,
    summary: str,
    description: str,
) -> dict[str, Any]:
    """Build standard FastAPI route kwargs for stub endpoints."""
    perm_val = (
        permission.value if isinstance(permission, Permission) else str(permission).strip().upper()
    )
    return {
        "status_code": status.HTTP_501_NOT_IMPLEMENTED,
        "response_model": StubEndpointResponse,
        "summary": f"[STUB] {summary}",
        "description": description,
        "openapi_extra": {
            "x-stub": True,
            "x-required-permission": perm_val,
        },
        "responses": {
            status.HTTP_401_UNAUTHORIZED: {"description": "Not authenticated"},
            status.HTTP_403_FORBIDDEN: {"description": "Forbidden: insufficient permissions"},
            status.HTTP_501_NOT_IMPLEMENTED: {
                "model": StubEndpointResponse,
                "description": "Placeholder stub endpoint for future iteration action",
            },
        },
    }


def find_matched_route(app: Any, scope: dict[str, Any]) -> tuple[Any, Any, Any]:
    """
    Search app.routes to find the matching APIRoute and endpoint function for incoming scope.
    Handles Starlette Routes, FastAPI APIRoutes, and FastAPI _IncludedRouter wrappers.
    """
    from starlette.routing import Match

    routes = getattr(app, "routes", [])
    partial_match = None

    for r in routes:
        if hasattr(r, "_match"):
            match, child_scope, route, _ = r._match(scope)
            if match == Match.FULL:
                endpoint = child_scope.get("endpoint") or getattr(route, "endpoint", None)
                return match, route, endpoint
            if match == Match.PARTIAL and partial_match is None:
                endpoint = child_scope.get("endpoint") or getattr(route, "endpoint", None)
                partial_match = (match, route, endpoint)
        else:
            match, child_scope = r.matches(scope)
            if match == Match.FULL:
                route = child_scope.get("route", r)
                endpoint = child_scope.get("endpoint") or getattr(route, "endpoint", None)
                return match, route, endpoint
            if match == Match.PARTIAL and partial_match is None:
                route = child_scope.get("route", r)
                endpoint = child_scope.get("endpoint") or getattr(route, "endpoint", None)
                partial_match = (match, route, endpoint)

    if partial_match is not None:
        return partial_match

    return Match.NONE, None, None


def get_route_declared_permissions(route: Any, endpoint: Any = None) -> frozenset[str]:
    """
    Extract declared permissions from an APIRoute or endpoint function,
    inspecting function attributes and FastAPI dependant dependencies recursively.
    """
    declared: set[str] = set()

    # Check direct function/route attributes
    for target in (endpoint, getattr(route, "endpoint", None), route):
        if target is not None:
            p = getattr(target, "_required_permissions", None)
            if p:
                declared.update(p)

    # Check route dependant dependencies recursively
    dependant = getattr(route, "dependant", None)
    if dependant is not None:
        declared.update(_extract_permissions_from_dependant(dependant))

    return frozenset(declared)


def _extract_permissions_from_dependant(dependant: Any) -> set[str]:
    perms: set[str] = set()
    for dep in getattr(dependant, "dependencies", []):
        call = getattr(dep, "call", None)
        if call is not None:
            p = getattr(call, "_required_permissions", None)
            if p:
                perms.update(p)
        perms.update(_extract_permissions_from_dependant(dep))
    return perms


def extract_all_app_routes(app: Any) -> list[tuple[str, Any]]:
    """
    Recursively extract all (path, route) pairs from a FastAPI/Starlette application
    or router, handling _IncludedRouter, nested routers, and Mounts.
    """
    results: list[tuple[str, Any]] = []

    def _collect(routes: Iterable[Any], prefix: str = "") -> None:
        for r in routes:
            r_type = type(r).__name__
            if r_type == "_IncludedRouter":
                original = getattr(r, "original_router", None)
                if original:
                    _collect(getattr(original, "routes", []), prefix)
            elif hasattr(r, "routes"):
                sub_prefix = prefix + (getattr(r, "path", "") or "")
                _collect(getattr(r, "routes", []), sub_prefix)
            else:
                path = getattr(r, "path", "")
                if prefix and not path.startswith(prefix):
                    path = prefix + path
                results.append((path, r))

    _collect(getattr(app, "routes", []))
    return results


def validate_permission_matrix_completeness(
    matrix_data: dict[str, Any] | None = None,
) -> list[str]:
    """
    Validate that every role x action cell in the matrix has an explicit ALLOW/DENY decision (SCRUM-310).

    Returns a list of violation descriptions. If empty, the matrix is complete.
    """
    if matrix_data is None:
        pm = get_permission_matrix()
        with open(pm.matrix_path, "r", encoding="utf-8") as f:
            matrix_data = json.load(f)

    errors: list[str] = []

    roles = matrix_data.get("roles")
    if not isinstance(roles, list) or not roles:
        errors.append("Matrix data missing non-empty 'roles' list")
        declared_roles: list[str] = []
    else:
        declared_roles = [
            r["id"] for r in roles if isinstance(r, dict) and isinstance(r.get("id"), str)
        ]
        if not declared_roles:
            errors.append("No valid role definitions with 'id' found in 'roles'")

    actions = matrix_data.get("actions")
    if not isinstance(actions, list) or not actions:
        errors.append("Matrix data missing non-empty 'actions' list")
        declared_actions: list[str] = []
    else:
        declared_actions = [
            a["id"] for a in actions if isinstance(a, dict) and isinstance(a.get("id"), str)
        ]
        if not declared_actions:
            errors.append("No valid action definitions with 'id' found in 'actions'")

    matrix = matrix_data.get("matrix")
    if not isinstance(matrix, dict):
        errors.append("Matrix data missing 'matrix' mapping")
        return errors

    # Check for missing roles in matrix
    for role_id in declared_roles:
        if role_id not in matrix:
            errors.append(f"Role '{role_id}' is defined in 'roles' but missing from 'matrix'")
            continue

        role_row = matrix[role_id]
        if not isinstance(role_row, dict):
            errors.append(f"Matrix row for role '{role_id}' is not a mapping")
            continue

        for action_id in declared_actions:
            if action_id not in role_row:
                errors.append(
                    f"Missing decision cell for role '{role_id}' and action '{action_id}' in matrix"
                )
                continue

            cell = role_row[action_id]
            if not isinstance(cell, dict):
                errors.append(
                    f"Cell [{role_id}][{action_id}] is not an object (got {type(cell).__name__})"
                )
                continue

            decision = cell.get("decision")
            if decision not in ("ALLOW", "DENY"):
                errors.append(
                    f"Cell [{role_id}][{action_id}] has invalid or missing decision '{decision}' (must be 'ALLOW' or 'DENY')"
                )

    # Check for undeclared roles in matrix keys
    for role_key in matrix:
        if declared_roles and role_key not in declared_roles:
            errors.append(f"Matrix contains undeclared role key '{role_key}'")

    return errors


def assert_permission_matrix_complete(
    matrix_data: dict[str, Any] | None = None,
) -> None:
    """Assert that the role-permission matrix is complete. Raises AssertionError on violations."""
    errors = validate_permission_matrix_completeness(matrix_data)
    if errors:
        msg = f"Permission matrix completeness check failed with {len(errors)} violation(s):\n"
        msg += "\n".join(f"  - {err}" for err in errors)
        raise AssertionError(msg)


def validate_registered_routes_completeness(
    app: Any,
    matrix: PermissionMatrix | None = None,
    is_public_fn: Any = None,
) -> list[str]:
    """
    Validate that every registered API route has a declared valid permission (SCRUM-310).

    Excludes public routes identified by `is_public_fn`.
    Returns a list of violation descriptions. If empty, all routes are protected with valid permissions.
    """
    if is_public_fn is None:
        from app.auth.middleware import JWTAuthMiddleware

        is_public_fn = JWTAuthMiddleware.is_public

    if matrix is None:
        matrix = get_permission_matrix()

    valid_actions = set(matrix.actions_data.keys())
    routes = extract_all_app_routes(app)
    errors: list[str] = []

    for path, route in routes:
        if is_public_fn(path):
            continue

        methods = getattr(route, "methods", None)
        if methods:
            method_str = ",".join(sorted(methods))
        elif isinstance(route, WebSocketRoute):
            method_str = "WEBSOCKET"
        else:
            method_str = "UNKNOWN"
        route_desc = f"{method_str} {path}"

        perms = get_route_declared_permissions(route)
        if not perms:
            errors.append(f"Protected route '{route_desc}' has no declared permission")
        else:
            invalid_perms = perms - valid_actions
            if invalid_perms:
                errors.append(
                    f"Route '{route_desc}' declares unknown permission(s): {sorted(invalid_perms)}"
                )

    return errors


def assert_registered_routes_complete(
    app: Any,
    matrix: PermissionMatrix | None = None,
    is_public_fn: Any = None,
) -> None:
    """Assert that all registered API routes declare valid permissions. Raises AssertionError on violations."""
    errors = validate_registered_routes_completeness(app, matrix=matrix, is_public_fn=is_public_fn)
    if errors:
        msg = f"Route permission completeness check failed with {len(errors)} violation(s):\n"
        msg += "\n".join(f"  - {err}" for err in errors)
        raise AssertionError(msg)
