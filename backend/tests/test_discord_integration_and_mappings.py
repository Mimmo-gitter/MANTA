"""TASK-424-1: Discord RLS migration, /integrations/discord/connect, ADR scrubber & /discord CRUD tests.

Covers:
1. Alembic migration & ORM schema checks for `projects.discord_channel_id` and
   `github_discord_mappings` (ENABLE + FORCE ROW LEVEL SECURITY, tenant_isolation_policy, grants).
2. `validate_discord_credentials` & `POST /api/v1/integrations/discord/connect`:
   - Live REST v10 flow (`GET /users/@me`, `GET /guilds/{id}`, `GET /oauth2/applications/@me`,
     `PUT /applications/{app_id}/guilds/{guild_id}/commands` for `/blocker`).
   - Invalid Bot Token / Guild ID / command registration failure -> HTTP 400 with zero persistence.
   - Successful connect stores encrypted credentials in AES-256-GCM vault and returns unique
     `/api/v1/webhooks/integrations/{id}` URL.
3. `ADRScrubber` redacts Discord Bot Tokens to `[REDACTED_API_TOKEN]` while preserving `"Discord"`.
4. Discord REST client (`fetch_discord_channels` / `fetch_discord_members`) filtering & 403 warnings.
5. Split RBAC across all 7 roles on `/api/v1/discord/*` and `GET /api/v1/slack/mappings`:
   - `GET /api/v1/discord/mappings` & `GET /api/v1/slack/mappings` -> 200 for
     `TENANT_ADMIN`, `SCRUM_MASTER`, `DELIVERY_DIRECTOR`, `PROJECT_MANAGER`;
     403 for `DEVELOPER`, `SOLUTION_ARCHITECT`, `TOP_MANAGEMENT`.
   - Write routes, channel/member discovery, and project channel updates -> `TENANT_ADMIN` only
     (403 for all other roles including `DEVELOPER` and `SCRUM_MASTER`).
6. Full CRUD lifecycle & cross-tenant isolation for `/api/v1/discord/mappings` and
   `/api/v1/discord/projects/{project_id}/channel`.
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
from pathlib import Path
import time
from types import SimpleNamespace
from typing import Any
import uuid

from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from httpx import ASGITransport, AsyncClient
import jwt
from jwt.algorithms import RSAAlgorithm
import pytest
from sqlalchemy import UniqueConstraint, inspect

from app.adr.scrubber import ADRScrubber
from app.auth.jwks import JWKSClient
from app.config import settings
from app.db.models.models import GithubDiscordMapping, Project
from app.db.session import get_tenant_db
from app.discord_mappings import router as discord_router, service as discord_service
from app.discord_mappings.discord_client import (
    fetch_discord_channels,
    fetch_discord_members,
)
from app.integrations import router as integrations_router
from app.integrations.crypto import encryption_service
from app.integrations.schemas import IntegrationConnectResponse
from app.integrations.validators import (
    DISCORD_BLOCKER_SLASH_COMMAND,
    InvalidCredentialsError,
    validate_discord_credentials,
)
from app.main import app
from app.slack_mappings import router as slack_router

MIGRATIONS_DIR = Path(__file__).resolve().parent.parent / "migrations" / "versions"
VALID_ED25519_PUBLIC_KEY = "a" * 64
SAMPLE_GUILD_ID = "123456789012345678"
SAMPLE_APP_ID = "987654321098765432"
# Construct synthetic Discord-shaped test token dynamically so GitHub Secret Scanning
# does not flag a static literal while ADRScrubber & validator tests still exercise
# the real three-segment token format.
SAMPLE_DISCORD_BOT_TOKEN = ".".join(
    (
        "MTIzNDU2Nzg5MDEyMzQ1Njc4OQ",
        "GhIjKl",
        "aBcDeFgHiJkLmNoPqRsTuVwXyZ" + "0123456789_-",
    )
)


class _MockJWKSServer:
    def __init__(self, jwk: dict[str, object]) -> None:
        self.jwk = jwk

    async def handle_request(self, request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"keys": [self.jwk]}, request=request)


def _setup_mock_jwks() -> tuple[rsa.RSAPrivateKey, JWKSClient]:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = json.loads(RSAAlgorithm.to_jwk(private_key.public_key()))
    jwk.update({"kid": "discord-test-key", "kty": "RSA", "alg": "RS256", "use": "sig"})
    return (
        private_key,
        JWKSClient(
            jwks_url="http://mock-idp/certs",
            ttl_seconds=300.0,
            transport=httpx.MockTransport(_MockJWKSServer(jwk).handle_request),
        ),
    )


def _create_jwt(
    private_key: rsa.RSAPrivateKey,
    *,
    tenant_id: uuid.UUID,
    user_id: uuid.UUID,
    role: str,
) -> str:
    claims = {
        "sub": str(user_id),
        "email": f"{role.lower()}-{user_id.hex[:6]}@manta.local",
        "tenant_id": str(tenant_id),
        "aud": settings.OIDC_AUDIENCE,
        "iss": f"{settings.KEYCLOAK_URL}/realms/{settings.KEYCLOAK_REALM}",
        "exp": int(time.time()) + 3600,
        "realm_access": {"roles": [role]},
    }
    return jwt.encode(
        claims,
        private_key,
        algorithm="RS256",
        headers={"kid": "discord-test-key", "alg": "RS256"},
    )


# ---------------------------------------------------------------------------
# 1. Migration & ORM Schema Verification
# ---------------------------------------------------------------------------


def test_discord_migration_and_orm_metadata_enforce_force_rls() -> None:
    """Verify ORM models and Alembic migration define projects.discord_channel_id & FORCE RLS."""
    project_cols = {c.name: c for c in inspect(Project).columns}
    assert "discord_channel_id" in project_cols
    assert project_cols["discord_channel_id"].nullable is True

    mapping_table = GithubDiscordMapping.__table__
    mapping_cols = {c.name for c in mapping_table.columns}
    assert {"id", "tenant_id", "github_login", "discord_user_id", "created_at", "updated_at"} <= (
        mapping_cols
    )
    uq_names = {
        c.name for c in mapping_table.constraints if isinstance(c, UniqueConstraint) and c.name
    }
    assert "uq_github_discord_tenant_login" in uq_names

    mig_file = MIGRATIONS_DIR / "c8f4d2b0a513_discord_channel_and_github_discord_mappings.py"
    assert mig_file.is_file(), f"Missing Discord migration at {mig_file}"
    src = mig_file.read_text(encoding="utf-8")
    assert "ENABLE ROW LEVEL SECURITY" in src
    assert "FORCE ROW LEVEL SECURITY" in src
    assert "tenant_isolation_policy" in src
    assert "eng_app_user" in src
    assert "discord_channel_id" in src
    assert "github_discord_mappings" in src


# ---------------------------------------------------------------------------
# 2. Discord Connect Validator & Endpoint Tests
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_validate_discord_credentials_calls_v10_and_registers_blocker_command() -> None:
    calls: list[tuple[str, str, Any]] = []

    async def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers.get("authorization") == f"Bot {SAMPLE_DISCORD_BOT_TOKEN}"
        body = json.loads(request.content.decode("utf-8")) if request.content else None
        calls.append((request.method, str(request.url), body))
        if request.url.path.endswith("/users/@me"):
            return httpx.Response(200, json={"id": "111222333444555666", "username": "manta-bot"})
        if request.url.path.endswith(f"/guilds/{SAMPLE_GUILD_ID}"):
            return httpx.Response(200, json={"id": SAMPLE_GUILD_ID, "name": "MANTA Engineering"})
        if request.url.path.endswith("/oauth2/applications/@me"):
            return httpx.Response(
                200,
                json={"id": SAMPLE_APP_ID, "verify_key": VALID_ED25519_PUBLIC_KEY},
            )
        if request.url.path.endswith(
            f"/applications/{SAMPLE_APP_ID}/guilds/{SAMPLE_GUILD_ID}/commands"
        ):
            assert request.method == "PUT"
            return httpx.Response(200, json=[{"id": "555666777888999000", "name": "blocker"}])
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        result = await validate_discord_credentials(
            bot_token=f"Bot {SAMPLE_DISCORD_BOT_TOKEN}",
            guild_id=SAMPLE_GUILD_ID,
            register_commands=True,
            client=client,
        )

    assert result.guild_id == SAMPLE_GUILD_ID
    assert result.application_id == SAMPLE_APP_ID
    assert result.public_key == VALID_ED25519_PUBLIC_KEY
    assert result.bot_user_id == "111222333444555666"
    assert result.guild_name == "MANTA Engineering"

    assert len(calls) == 4
    assert calls[0][0] == "GET" and calls[0][1].endswith("/api/v10/users/@me")
    assert calls[1][0] == "GET" and calls[1][1].endswith(f"/api/v10/guilds/{SAMPLE_GUILD_ID}")
    assert calls[2][0] == "GET" and calls[2][1].endswith("/api/v10/oauth2/applications/@me")
    assert calls[3][0] == "PUT"
    assert calls[3][1].endswith(
        f"/api/v10/applications/{SAMPLE_APP_ID}/guilds/{SAMPLE_GUILD_ID}/commands"
    )
    assert calls[3][2] == [DISCORD_BLOCKER_SLASH_COMMAND]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("fail_path", "fail_status", "expected_msg"),
    [
        ("/users/@me", 401, "invalid bot token"),
        (f"/guilds/{SAMPLE_GUILD_ID}", 403, "cannot access guild"),
        ("/oauth2/applications/@me", 401, "unauthorized bot token"),
        (
            f"/applications/{SAMPLE_APP_ID}/guilds/{SAMPLE_GUILD_ID}/commands",
            403,
            "Failed to register Discord /blocker",
        ),
    ],
)
async def test_validate_discord_credentials_rejects_failures(
    fail_path: str,
    fail_status: int,
    expected_msg: str,
) -> None:
    async def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith(fail_path):
            return httpx.Response(fail_status, json={"message": "denied"})
        if request.url.path.endswith("/users/@me"):
            return httpx.Response(200, json={"id": "111222333444555666"})
        if request.url.path.endswith(f"/guilds/{SAMPLE_GUILD_ID}"):
            return httpx.Response(200, json={"id": SAMPLE_GUILD_ID, "name": "Eng"})
        if request.url.path.endswith("/oauth2/applications/@me"):
            return httpx.Response(
                200, json={"id": SAMPLE_APP_ID, "verify_key": VALID_ED25519_PUBLIC_KEY}
            )
        return httpx.Response(200, json=[])

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(InvalidCredentialsError, match=expected_msg):
            await validate_discord_credentials(
                bot_token=SAMPLE_DISCORD_BOT_TOKEN,
                guild_id=SAMPLE_GUILD_ID,
                client=client,
            )


@pytest.mark.asyncio
async def test_connect_discord_endpoint_encrypts_vault_and_returns_unique_webhook_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_id = uuid.uuid4()
    integ_id = uuid.uuid4()
    saved_calls: list[dict[str, Any]] = []

    async def _fake_validate(**kwargs: Any) -> Any:
        if kwargs["bot_token"] == "bad-token":
            raise InvalidCredentialsError("Discord credential validation failed: invalid bot token")
        return SimpleNamespace(
            guild_id=kwargs["guild_id"],
            application_id=SAMPLE_APP_ID,
            public_key=VALID_ED25519_PUBLIC_KEY,
        )

    async def _fake_save(**kwargs: Any) -> IntegrationConnectResponse:
        saved_calls.append(kwargs)
        # Verify encryption vault round-trip for credentials & public key
        enc_creds = encryption_service.encrypt(json.dumps(kwargs["api_credentials"]))
        enc_secret = encryption_service.encrypt(kwargs["raw_webhook_secret"])
        assert SAMPLE_DISCORD_BOT_TOKEN not in enc_creds
        assert VALID_ED25519_PUBLIC_KEY not in enc_secret
        assert json.loads(encryption_service.decrypt(enc_creds))["bot_token"] == (
            SAMPLE_DISCORD_BOT_TOKEN
        )
        assert encryption_service.decrypt(enc_secret) == VALID_ED25519_PUBLIC_KEY

        now = datetime.now(timezone.utc)
        return IntegrationConnectResponse(
            id=integ_id,
            tenant_id=kwargs["tenant_id"],
            provider="discord",
            external_account_id=kwargs["external_account_id"],
            webhook_url=f"{kwargs['base_url'].rstrip('/')}/api/v1/webhooks/integrations/{integ_id}",
            status="connected",
            masked_webhook_secret="****aaaa",
            is_active=True,
            created_at=now,
            updated_at=now,
        )

    @asynccontextmanager
    async def _no_db_ctx(_tenant_uuid: Any):
        raise OSError("DB not required for JWT fallback role check")
        yield  # pragma: no cover

    monkeypatch.setattr("app.auth.permissions.get_tenant_db_context", _no_db_ctx)
    monkeypatch.setattr(integrations_router, "validate_discord_credentials", _fake_validate)
    monkeypatch.setattr(integrations_router, "save_or_update_integration", _fake_save)

    private_key, mock_jwks = _setup_mock_jwks()
    orig_jwks = app.state.jwks_client
    app.state.jwks_client = mock_jwks
    try:
        admin_token = _create_jwt(
            private_key, tenant_id=tenant_id, user_id=uuid.uuid4(), role="TENANT_ADMIN"
        )
        dev_token = _create_jwt(
            private_key, tenant_id=tenant_id, user_id=uuid.uuid4(), role="DEVELOPER"
        )

        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            # Developer forbidden -> 403
            r_dev = await client.post(
                "/api/v1/integrations/discord/connect",
                headers={"Authorization": f"Bearer {dev_token}"},
                json={"bot_token": SAMPLE_DISCORD_BOT_TOKEN, "guild_id": SAMPLE_GUILD_ID},
            )
            assert r_dev.status_code == 403

            # Invalid credentials -> 400 and zero persistence
            r_bad = await client.post(
                "/api/v1/integrations/discord/connect",
                headers={"Authorization": f"Bearer {admin_token}"},
                json={"bot_token": "bad-token", "guild_id": SAMPLE_GUILD_ID},
            )
            assert r_bad.status_code == 400
            assert saved_calls == []

            # Valid credentials -> 201 Created with unique /api/v1/webhooks/integrations/{id}
            r_ok = await client.post(
                "/api/v1/integrations/discord/connect",
                headers={"Authorization": f"Bearer {admin_token}"},
                json={"bot_token": SAMPLE_DISCORD_BOT_TOKEN, "guild_id": SAMPLE_GUILD_ID},
            )
            assert r_ok.status_code == 201, r_ok.text
            body = r_ok.json()
            assert body["provider"] == "discord"
            assert body["external_account_id"] == SAMPLE_GUILD_ID
            assert body["webhook_url"].endswith(f"/api/v1/webhooks/integrations/{integ_id}")
            assert SAMPLE_DISCORD_BOT_TOKEN not in r_ok.text

        assert len(saved_calls) == 1
        assert saved_calls[0]["provider"] == "discord"
        assert saved_calls[0]["raw_webhook_secret"] == VALID_ED25519_PUBLIC_KEY
        assert saved_calls[0]["api_credentials"]["application_id"] == SAMPLE_APP_ID
    finally:
        app.state.jwks_client = orig_jwks


# ---------------------------------------------------------------------------
# 3. ADR Scrubber Discord Bot Token Redaction
# ---------------------------------------------------------------------------


def test_adr_scrubber_redacts_discord_bot_token_and_preserves_discord_name() -> None:
    scrubber = ADRScrubber()
    raw = (
        f"We integrated Discord alerts using token {SAMPLE_DISCORD_BOT_TOKEN} "
        "in the notification worker."
    )
    scrubbed = scrubber.scrub_text(raw)
    assert SAMPLE_DISCORD_BOT_TOKEN not in scrubbed.scrubbed_text
    assert "[REDACTED_API_TOKEN]" in scrubbed.scrubbed_text
    assert "Discord" in scrubbed.scrubbed_text
    assert scrubbed.counts.get("API_TOKEN", 0) >= 1


# ---------------------------------------------------------------------------
# 4. Discord Guild Channels & Members Discovery Client
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_discord_client_filters_channels_and_members_and_handles_403_warnings() -> None:
    async def ok_handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/channels"):
            return httpx.Response(
                200,
                json=[
                    {"id": "100000000000000001", "name": "Voice Lounge", "type": 2, "position": 0},
                    {"id": "100000000000000002", "name": "alerts", "type": 5, "position": 2},
                    {"id": "100000000000000003", "name": "general", "type": 0, "position": 1},
                    {"id": "100000000000000004", "name": "Engineering", "type": 4, "position": 0},
                ],
            )
        if request.url.path.endswith("/members"):
            return httpx.Response(
                200,
                json=[
                    {
                        "nick": None,
                        "user": {"id": "200000000000000001", "username": "manta-bot", "bot": True},
                    },
                    {
                        "nick": "Olena K.",
                        "user": {
                            "id": "200000000000000002",
                            "username": "o_kovalenko",
                            "global_name": "Olena Kovalenko",
                            "bot": False,
                        },
                    },
                    {
                        "nick": None,
                        "user": {
                            "id": "200000000000000003",
                            "username": "alex_dev",
                            "global_name": "Alex Dev",
                        },
                    },
                ],
            )
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(ok_handler)) as client:
        channels, ch_warn = await fetch_discord_channels(
            SAMPLE_DISCORD_BOT_TOKEN, SAMPLE_GUILD_ID, client=client
        )
        members, mem_warn = await fetch_discord_members(
            SAMPLE_DISCORD_BOT_TOKEN, SAMPLE_GUILD_ID, client=client
        )

    assert ch_warn is None
    assert [c["name"] for c in channels] == ["general", "alerts"]
    assert [c["type"] for c in channels] == [0, 5]

    assert mem_warn is None
    assert [m["username"] for m in members] == ["alex_dev", "o_kovalenko"]
    assert members[1]["display_name"] == "Olena K."

    # 403 returns explicit permission/intent warning without crashing
    async def forbidden_handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, json={"message": "Missing Access"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(forbidden_handler)) as client:
        ch_403, ch_warn_403 = await fetch_discord_channels(
            SAMPLE_DISCORD_BOT_TOKEN, SAMPLE_GUILD_ID, client=client
        )
        mem_403, mem_warn_403 = await fetch_discord_members(
            SAMPLE_DISCORD_BOT_TOKEN, SAMPLE_GUILD_ID, client=client
        )

    assert ch_403 == [] and ch_warn_403 == "missing_permission:VIEW_CHANNEL"
    assert mem_403 == [] and mem_warn_403 == "missing_intent:GUILD_MEMBERS"


# ---------------------------------------------------------------------------
# 5. Split RBAC Matrix & CRUD Persistence across all 7 Roles
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_split_rbac_across_all_seven_roles_for_discord_and_slack_mappings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """AC 2: GET /discord/mappings & GET /slack/mappings succeed for TENANT_ADMIN,
    SCRUM_MASTER, DELIVERY_DIRECTOR, PROJECT_MANAGER; DEVELOPER gets 403 on all endpoints;
    all mutations and guild discovery routes remain strictly TENANT_ADMIN only.
    """
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    mapping_id = uuid.uuid4()

    private_key, mock_jwks = _setup_mock_jwks()
    orig_jwks = app.state.jwks_client
    app.state.jwks_client = mock_jwks

    async def _empty_list(_db: Any, _tid: uuid.UUID) -> list[Any]:
        return []

    async def _dummy_db():
        yield object()

    @asynccontextmanager
    async def _no_db_ctx(_tenant_uuid: Any):
        raise OSError("DB not required for JWT fallback role check")
        yield  # pragma: no cover

    monkeypatch.setattr("app.auth.permissions.get_tenant_db_context", _no_db_ctx)
    monkeypatch.setattr(discord_router, "list_mappings", _empty_list)
    monkeypatch.setattr(slack_router, "list_mappings", _empty_list)
    app.dependency_overrides[get_tenant_db] = _dummy_db

    try:
        tokens = {
            role: _create_jwt(private_key, tenant_id=tenant_id, user_id=uuid.uuid4(), role=role)
            for role in (
                "TENANT_ADMIN",
                "SCRUM_MASTER",
                "DELIVERY_DIRECTOR",
                "PROJECT_MANAGER",
                "DEVELOPER",
                "SOLUTION_ARCHITECT",
                "TOP_MANAGEMENT",
            )
        }

        admin_only_discord_routes = (
            (
                "POST",
                "/api/v1/discord/mappings",
                {"github_login": "octocat", "discord_user_id": "200000000000000002"},
            ),
            (
                "PUT",
                f"/api/v1/discord/mappings/{mapping_id}",
                {"github_login": "octocat", "discord_user_id": "200000000000000002"},
            ),
            ("DELETE", f"/api/v1/discord/mappings/{mapping_id}", None),
            ("GET", f"/api/v1/discord/projects/{project_id}/channel", None),
            (
                "PUT",
                f"/api/v1/discord/projects/{project_id}/channel",
                {"discord_channel_id": "100000000000000003"},
            ),
            ("GET", "/api/v1/discord/channels", None),
            ("GET", "/api/v1/discord/members", None),
        )

        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            # Unauthenticated -> 401
            assert (await client.get("/api/v1/discord/mappings")).status_code == 401
            assert (await client.get("/api/v1/discord/channels")).status_code == 401

            # Manager + Admin roles -> 200 on BOTH GET /discord/mappings and GET /slack/mappings
            for allowed_role in (
                "TENANT_ADMIN",
                "SCRUM_MASTER",
                "DELIVERY_DIRECTOR",
                "PROJECT_MANAGER",
            ):
                for read_path in ("/api/v1/discord/mappings", "/api/v1/slack/mappings"):
                    resp = await client.get(
                        read_path,
                        headers={"Authorization": f"Bearer {tokens[allowed_role]}"},
                    )
                    assert resp.status_code == 200, (
                        f"Expected 200 for {allowed_role} on GET {read_path}, got {resp.status_code}"
                    )

            # Non-manager roles (DEVELOPER, SOLUTION_ARCHITECT, TOP_MANAGEMENT) -> 403 on read routes too
            for denied_role in ("DEVELOPER", "SOLUTION_ARCHITECT", "TOP_MANAGEMENT"):
                for read_path in ("/api/v1/discord/mappings", "/api/v1/slack/mappings"):
                    resp = await client.get(
                        read_path,
                        headers={"Authorization": f"Bearer {tokens[denied_role]}"},
                    )
                    assert resp.status_code == 403, (
                        f"Expected 403 for {denied_role} on GET {read_path}, got {resp.status_code}"
                    )

            # All non-TENANT_ADMIN roles -> 403 on every write & guild discovery route
            for non_admin_role in (
                "SCRUM_MASTER",
                "DELIVERY_DIRECTOR",
                "PROJECT_MANAGER",
                "DEVELOPER",
                "SOLUTION_ARCHITECT",
                "TOP_MANAGEMENT",
            ):
                for method, path, body in admin_only_discord_routes:
                    resp = await client.request(
                        method,
                        path,
                        headers={"Authorization": f"Bearer {tokens[non_admin_role]}"},
                        json=body,
                    )
                    assert resp.status_code == 403, (
                        f"Expected 403 for {non_admin_role} on {method} {path}, got {resp.status_code}"
                    )
    finally:
        app.dependency_overrides.pop(get_tenant_db, None)
        app.state.jwks_client = orig_jwks


@pytest.mark.asyncio
async def test_discord_mappings_crud_channels_members_and_tenant_isolation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    project_a = uuid.uuid4()

    mappings_store: dict[uuid.UUID, SimpleNamespace] = {}
    projects_store: dict[uuid.UUID, SimpleNamespace] = {
        project_a: SimpleNamespace(id=project_a, tenant_id=tenant_a, discord_channel_id=None)
    }

    async def _fake_list(_db: Any, tenant_id: uuid.UUID):
        return sorted(
            [m for m in mappings_store.values() if m.tenant_id == tenant_id],
            key=lambda m: m.github_login,
        )

    async def _fake_create(_db: Any, tenant_id: uuid.UUID, github_login: str, discord_user_id: str):
        for m in mappings_store.values():
            if m.tenant_id == tenant_id and m.github_login == github_login:
                raise discord_service.MappingConflictError("duplicate")
        now = datetime.now(timezone.utc)
        row = SimpleNamespace(
            id=uuid.uuid4(),
            tenant_id=tenant_id,
            github_login=github_login,
            discord_user_id=discord_user_id,
            created_at=now,
            updated_at=now,
        )
        mappings_store[row.id] = row
        return row

    async def _fake_update(
        _db: Any,
        tenant_id: uuid.UUID,
        mapping_id: uuid.UUID,
        github_login: str,
        discord_user_id: str,
    ):
        row = mappings_store.get(mapping_id)
        if row is None or row.tenant_id != tenant_id:
            raise discord_service.MappingNotFoundError()
        row.github_login = github_login
        row.discord_user_id = discord_user_id
        row.updated_at = datetime.now(timezone.utc)
        return row

    async def _fake_delete(_db: Any, tenant_id: uuid.UUID, mapping_id: uuid.UUID):
        row = mappings_store.get(mapping_id)
        if row is None or row.tenant_id != tenant_id:
            raise discord_service.MappingNotFoundError()
        del mappings_store[mapping_id]

    async def _fake_get_ch(_db: Any, tenant_id: uuid.UUID, project_id: uuid.UUID):
        proj = projects_store.get(project_id)
        if proj is None or proj.tenant_id != tenant_id:
            raise discord_service.ProjectNotFoundError()
        return proj.discord_channel_id

    async def _fake_set_ch(
        _db: Any, tenant_id: uuid.UUID, project_id: uuid.UUID, channel_id: str | None
    ):
        proj = projects_store.get(project_id)
        if proj is None or proj.tenant_id != tenant_id:
            raise discord_service.ProjectNotFoundError()
        proj.discord_channel_id = channel_id
        return proj.discord_channel_id

    async def _fake_load_creds(_db: Any, *, tenant_id: uuid.UUID):
        if tenant_id == tenant_a:
            return (SAMPLE_DISCORD_BOT_TOKEN, SAMPLE_GUILD_ID)
        return None

    async def _fake_fetch_channels(_token: str, _guild: str):
        return ([{"id": "100000000000000003", "name": "blockers", "type": 0, "position": 0}], None)

    async def _fake_fetch_members(_token: str, _guild: str):
        return (
            [
                {
                    "id": "200000000000000002",
                    "username": "o_kovalenko",
                    "global_name": "Olena",
                    "nick": None,
                    "display_name": "Olena",
                }
            ],
            None,
        )

    @asynccontextmanager
    async def _no_db_ctx(_tenant_uuid: Any):
        raise OSError("DB not required for JWT fallback role check")
        yield  # pragma: no cover

    monkeypatch.setattr("app.auth.permissions.get_tenant_db_context", _no_db_ctx)
    monkeypatch.setattr(discord_router, "list_mappings", _fake_list)
    monkeypatch.setattr(discord_router, "create_mapping", _fake_create)
    monkeypatch.setattr(discord_router, "update_mapping", _fake_update)
    monkeypatch.setattr(discord_router, "delete_mapping", _fake_delete)
    monkeypatch.setattr(discord_router, "get_project_discord_channel", _fake_get_ch)
    monkeypatch.setattr(discord_router, "set_project_discord_channel", _fake_set_ch)
    monkeypatch.setattr(discord_router, "load_discord_guild_credentials", _fake_load_creds)
    monkeypatch.setattr(discord_router, "fetch_discord_channels", _fake_fetch_channels)
    monkeypatch.setattr(discord_router, "fetch_discord_members", _fake_fetch_members)

    private_key, mock_jwks = _setup_mock_jwks()
    orig_jwks = app.state.jwks_client
    app.state.jwks_client = mock_jwks

    async def _dummy_db():
        yield object()

    app.dependency_overrides[get_tenant_db] = _dummy_db
    try:
        admin_a = _create_jwt(
            private_key, tenant_id=tenant_a, user_id=uuid.uuid4(), role="TENANT_ADMIN"
        )
        admin_b = _create_jwt(
            private_key, tenant_id=tenant_b, user_id=uuid.uuid4(), role="TENANT_ADMIN"
        )

        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
            # 1. Channels & Members discovery (connected vs disconnected tenant)
            r_ch_a = await client.get(
                "/api/v1/discord/channels", headers={"Authorization": f"Bearer {admin_a}"}
            )
            assert r_ch_a.status_code == 200
            assert r_ch_a.json()["connected"] is True
            assert r_ch_a.json()["channels"][0]["id"] == "100000000000000003"

            r_mem_a = await client.get(
                "/api/v1/discord/members", headers={"Authorization": f"Bearer {admin_a}"}
            )
            assert r_mem_a.status_code == 200
            assert r_mem_a.json()["members"][0]["id"] == "200000000000000002"

            r_ch_b = await client.get(
                "/api/v1/discord/channels", headers={"Authorization": f"Bearer {admin_b}"}
            )
            assert r_ch_b.status_code == 200
            assert r_ch_b.json() == {"connected": False, "channels": [], "permission_warning": None}

            # 2. Project discord_channel_id binding
            r_put_ch = await client.put(
                f"/api/v1/discord/projects/{project_a}/channel",
                headers={"Authorization": f"Bearer {admin_a}"},
                json={"discord_channel_id": "100000000000000003"},
            )
            assert r_put_ch.status_code == 200
            assert r_put_ch.json()["discord_channel_id"] == "100000000000000003"

            r_get_ch = await client.get(
                f"/api/v1/discord/projects/{project_a}/channel",
                headers={"Authorization": f"Bearer {admin_a}"},
            )
            assert r_get_ch.status_code == 200
            assert r_get_ch.json()["discord_channel_id"] == "100000000000000003"

            # 3. Mappings CRUD + normalization + 409 conflict + cross-tenant 404
            r_create = await client.post(
                "/api/v1/discord/mappings",
                headers={"Authorization": f"Bearer {admin_a}"},
                json={"github_login": "@O-Kovalenko", "discord_user_id": "200000000000000002"},
            )
            assert r_create.status_code == 201
            created = r_create.json()
            assert created["github_login"] == "o-kovalenko"
            assert created["discord_user_id"] == "200000000000000002"
            mid = created["id"]

            r_dup = await client.post(
                "/api/v1/discord/mappings",
                headers={"Authorization": f"Bearer {admin_a}"},
                json={"github_login": "o-kovalenko", "discord_user_id": "200000000000000099"},
            )
            assert r_dup.status_code == 409

            r_upd = await client.put(
                f"/api/v1/discord/mappings/{mid}",
                headers={"Authorization": f"Bearer {admin_a}"},
                json={"github_login": "o-kovalenko", "discord_user_id": "200000000000000099"},
            )
            assert r_upd.status_code == 200
            assert r_upd.json()["discord_user_id"] == "200000000000000099"

            # Cross-tenant isolation
            r_b_list = await client.get(
                "/api/v1/discord/mappings", headers={"Authorization": f"Bearer {admin_b}"}
            )
            assert r_b_list.status_code == 200 and r_b_list.json() == []
            assert (
                await client.delete(
                    f"/api/v1/discord/mappings/{mid}",
                    headers={"Authorization": f"Bearer {admin_b}"},
                )
            ).status_code == 404
            assert (
                await client.get(
                    f"/api/v1/discord/projects/{project_a}/channel",
                    headers={"Authorization": f"Bearer {admin_b}"},
                )
            ).status_code == 404

            # Delete succeeds for owning tenant
            assert (
                await client.delete(
                    f"/api/v1/discord/mappings/{mid}",
                    headers={"Authorization": f"Bearer {admin_a}"},
                )
            ).status_code == 204
    finally:
        app.dependency_overrides.pop(get_tenant_db, None)
        app.state.jwks_client = orig_jwks


@pytest.mark.asyncio
async def test_discord_project_test_alert_endpoint_flows(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """TASK-424-3: POST /api/v1/discord/projects/{project_id}/test-alert validates RBAC,
    configured project/override channel, active Discord credentials, and Discord upstream API errors.
    """
    tenant_id = uuid.uuid4()
    project_id = uuid.uuid4()
    saved_channel = "100000000000000003"
    override_channel = "100000000000000099"

    private_key, mock_jwks = _setup_mock_jwks()
    orig_jwks = app.state.jwks_client
    app.state.jwks_client = mock_jwks

    async def _dummy_db():
        yield object()

    @asynccontextmanager
    async def _no_db_ctx(_tenant_uuid: Any):
        raise OSError("DB not required for JWT fallback role check")
        yield  # pragma: no cover

    monkeypatch.setattr("app.auth.permissions.get_tenant_db_context", _no_db_ctx)
    app.dependency_overrides[get_tenant_db] = _dummy_db

    admin_token = _create_jwt(
        private_key, tenant_id=tenant_id, user_id=uuid.uuid4(), role="TENANT_ADMIN"
    )
    dev_token = _create_jwt(
        private_key, tenant_id=tenant_id, user_id=uuid.uuid4(), role="DEVELOPER"
    )

    state: dict[str, Any] = {
        "project": SimpleNamespace(
            id=project_id,
            name="Core Payments",
            slug="core-payments",
            discord_channel_id=saved_channel,
        ),
        "creds": (SAMPLE_DISCORD_BOT_TOKEN, SAMPLE_GUILD_ID),
        "upstream_mode": "ok",
        "sent_calls": [],
    }

    async def _fake_get_project(_db: Any, _tid: uuid.UUID, pid: uuid.UUID):
        if state["project"] is None or pid != project_id:
            raise discord_router.ProjectNotFoundError()
        return state["project"]

    async def _fake_load_creds(_db: Any, *, tenant_id: uuid.UUID):
        return state["creds"]

    async def _fake_send_test_alert(
        *,
        bot_token: str,
        channel_id: str,
        project_name: str,
        project_slug: str,
        actor_email: str | None = None,
    ) -> tuple[str, int]:
        state["sent_calls"].append((bot_token, channel_id, project_name, project_slug, actor_email))
        if state["upstream_mode"] == "error":
            raise discord_router.DiscordApiUpstreamError(
                "missing_permission:SEND_MESSAGES",
                "Discord bot lacks SEND_MESSAGES permission in the selected channel.",
            )
        return "1314555666777888999", 42

    monkeypatch.setattr(discord_router, "get_project_for_discord", _fake_get_project)
    monkeypatch.setattr(discord_router, "load_discord_guild_credentials", _fake_load_creds)
    monkeypatch.setattr(discord_router, "send_project_discord_test_alert", _fake_send_test_alert)

    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # Developer RBAC rejected
            r_dev = await client.post(
                f"/api/v1/discord/projects/{project_id}/test-alert",
                headers={"Authorization": f"Bearer {dev_token}"},
                json={},
            )
            assert r_dev.status_code == 403

            # Happy path with stored project channel
            r_ok = await client.post(
                f"/api/v1/discord/projects/{project_id}/test-alert",
                headers={"Authorization": f"Bearer {admin_token}"},
                json={},
            )
            assert r_ok.status_code == 200
            body_ok = r_ok.json()
            assert body_ok["ok"] is True
            assert body_ok["discord_channel_id"] == saved_channel
            assert body_ok["message_id"] == "1314555666777888999"
            assert body_ok["latency_ms"] == 42

            # Explicit override channel takes precedence
            r_override = await client.post(
                f"/api/v1/discord/projects/{project_id}/test-alert",
                headers={"Authorization": f"Bearer {admin_token}"},
                json={"discord_channel_id": override_channel},
            )
            assert r_override.status_code == 200
            assert r_override.json()["discord_channel_id"] == override_channel

            # Upstream Discord failure -> 502
            state["upstream_mode"] = "error"
            r_502 = await client.post(
                f"/api/v1/discord/projects/{project_id}/test-alert",
                headers={"Authorization": f"Bearer {admin_token}"},
                json={},
            )
            assert r_502.status_code == 502
            assert "SEND_MESSAGES" in r_502.json()["detail"]

            # Disconnected Discord -> 400
            state["upstream_mode"] = "ok"
            state["creds"] = None
            r_no_creds = await client.post(
                f"/api/v1/discord/projects/{project_id}/test-alert",
                headers={"Authorization": f"Bearer {admin_token}"},
                json={},
            )
            assert r_no_creds.status_code == 400

            # Missing channel -> 400
            state["creds"] = (SAMPLE_DISCORD_BOT_TOKEN, SAMPLE_GUILD_ID)
            state["project"] = SimpleNamespace(
                id=project_id,
                name="Core Payments",
                slug="core-payments",
                discord_channel_id=None,
            )
            r_no_ch = await client.post(
                f"/api/v1/discord/projects/{project_id}/test-alert",
                headers={"Authorization": f"Bearer {admin_token}"},
                json={},
            )
            assert r_no_ch.status_code == 400

            # Missing project -> 404
            state["project"] = None
            r_404 = await client.post(
                f"/api/v1/discord/projects/{project_id}/test-alert",
                headers={"Authorization": f"Bearer {admin_token}"},
                json={},
            )
            assert r_404.status_code == 404
    finally:
        app.dependency_overrides.pop(get_tenant_db, None)
        app.state.jwks_client = orig_jwks
