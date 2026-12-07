"""
SCRUM-322: Provider Credential Validation Service.

Validates third-party API credentials against real provider endpoints (GitHub, Jira, Slack)
before persisting secrets into the database.
"""

import base64
from dataclasses import dataclass
import logging
import re
from typing import Optional

import httpx

logger = logging.getLogger("app.integrations.validators")

DISCORD_API_BASE_URL = "https://discord.com/api/v10"
_DISCORD_SNOWFLAKE_RE = re.compile(r"^\d{17,20}$")
_DISCORD_PUBLIC_KEY_RE = re.compile(r"^[0-9a-fA-F]{64}$")

DISCORD_BLOCKER_SLASH_COMMAND: dict[str, object] = {
    "name": "blocker",
    "type": 1,
    "description": "Report an engineering blocker to M.A.N.T.A.",
    "options": [
        {
            "type": 3,
            "name": "summary",
            "description": "Short summary of the blocker or dependency issue",
            "required": True,
        }
    ],
}


@dataclass(frozen=True, slots=True)
class DiscordValidationResult:
    """Validated Discord Bot + Guild metadata returned by live REST API verification."""

    guild_id: str
    application_id: str
    public_key: str
    bot_user_id: Optional[str] = None
    guild_name: Optional[str] = None


class InvalidCredentialsError(Exception):
    """Raised when third-party provider credentials fail authentication or validation."""


async def validate_github_credentials(
    access_token: str,
    client: Optional[httpx.AsyncClient] = None,
) -> str:
    """
    Validates GitHub credentials by querying GET https://api.github.com/user.
    Returns the GitHub account login (e.g. 'octocat').
    Raises InvalidCredentialsError if credentials are rejected, permissions are insufficient,
    or the GitHub API is unreachable.
    """
    token = access_token.strip()
    headers = {
        "Authorization": f"Bearer {token}",
        "Accept": "application/vnd.github+json",
        "User-Agent": "MANTA-Engineering-Intelligence/1.0",
        "X-GitHub-Api-Version": "2022-11-28",
    }

    try:
        if client:
            resp = await client.get("https://api.github.com/user", headers=headers, timeout=10.0)
        else:
            async with httpx.AsyncClient() as default_client:
                resp = await default_client.get(
                    "https://api.github.com/user", headers=headers, timeout=10.0
                )

        if resp.status_code == 200:
            data = resp.json()
            login = data.get("login")
            if login:
                return str(login)
            user_id = data.get("id")
            if user_id:
                return f"gh_{user_id}"
            return "github_user"
        elif resp.status_code in (401, 403):
            msg = resp.json().get("message", "Bad credentials") if resp.content else "Unauthorized"
            raise InvalidCredentialsError(f"GitHub credential validation failed: {msg}")
        else:
            raise InvalidCredentialsError(
                f"GitHub API returned unexpected status {resp.status_code}"
            )
    except httpx.RequestError as exc:
        logger.error(f"GitHub API request error: {exc}")
        raise InvalidCredentialsError(f"Unable to reach GitHub API: {exc}") from exc


async def validate_jira_credentials(
    base_url: str,
    email: str,
    api_token: str,
    client: Optional[httpx.AsyncClient] = None,
) -> str:
    """
    Validates Atlassian Jira credentials by querying GET {base_url}/rest/api/3/myself.
    Returns the Jira accountId or email.
    Raises InvalidCredentialsError if credentials are rejected or unreachable.
    """
    clean_base_url = base_url.strip().rstrip("/")
    url = f"{clean_base_url}/rest/api/3/myself"
    auth_str = f"{email.strip()}:{api_token.strip()}"
    b64_auth = base64.b64encode(auth_str.encode("utf-8")).decode("ascii")

    headers = {
        "Authorization": f"Basic {b64_auth}",
        "Accept": "application/json",
        "User-Agent": "MANTA-Engineering-Intelligence/1.0",
    }

    try:
        if client:
            resp = await client.get(url, headers=headers, timeout=10.0)
        else:
            async with httpx.AsyncClient() as default_client:
                resp = await default_client.get(url, headers=headers, timeout=10.0)

        # Jira Server / Data Center may use /rest/api/2/myself instead of v3
        if resp.status_code == 404:
            url_v2 = f"{clean_base_url}/rest/api/2/myself"
            if client:
                resp = await client.get(url_v2, headers=headers, timeout=10.0)
            else:
                async with httpx.AsyncClient() as default_client:
                    resp = await default_client.get(url_v2, headers=headers, timeout=10.0)

        if resp.status_code == 200:
            data = resp.json()
            acc_id = data.get("accountId") or data.get("emailAddress") or data.get("name")
            if acc_id:
                return str(acc_id)
            return email.strip()
        elif resp.status_code in (401, 403):
            raise InvalidCredentialsError(
                "Jira credential validation failed: invalid email or API token"
            )
        else:
            raise InvalidCredentialsError(
                f"Jira API returned unexpected status {resp.status_code} at {url}"
            )
    except httpx.RequestError as exc:
        logger.error(f"Jira API request error: {exc}")
        raise InvalidCredentialsError(
            f"Unable to reach Jira instance at {clean_base_url}: {exc}"
        ) from exc


async def validate_slack_credentials(
    bot_token: str,
    client: Optional[httpx.AsyncClient] = None,
) -> str:
    """
    Validates Slack Bot User OAuth token by calling POST https://slack.com/api/auth.test.
    Returns the Slack team_id (e.g. 'T01234567').
    Raises InvalidCredentialsError if credentials are rejected.
    """
    headers = {
        "Authorization": f"Bearer {bot_token.strip()}",
        "User-Agent": "MANTA-Engineering-Intelligence/1.0",
    }

    try:
        if client:
            resp = await client.post(
                "https://slack.com/api/auth.test", headers=headers, timeout=10.0
            )
        else:
            async with httpx.AsyncClient() as default_client:
                resp = await default_client.post(
                    "https://slack.com/api/auth.test", headers=headers, timeout=10.0
                )

        if resp.status_code == 200:
            data = resp.json()
            if data.get("ok"):
                team_id = data.get("team_id") or data.get("team")
                if team_id:
                    return str(team_id)
                return "slack_workspace"
            else:
                err = data.get("error", "authentication_failed")
                raise InvalidCredentialsError(f"Slack credential validation failed: {err}")
        elif resp.status_code in (401, 403):
            raise InvalidCredentialsError("Slack credential validation failed: invalid bot token")
        else:
            raise InvalidCredentialsError(
                f"Slack API returned unexpected status {resp.status_code}"
            )
    except httpx.RequestError as exc:
        logger.error(f"Slack API request error: {exc}")
        raise InvalidCredentialsError(f"Unable to reach Slack API: {exc}") from exc


async def validate_discord_credentials(
    bot_token: str,
    guild_id: str,
    *,
    public_key: Optional[str] = None,
    register_commands: bool = True,
    client: Optional[httpx.AsyncClient] = None,
) -> DiscordValidationResult:
    """
    TASK-424-1: Validates Discord Bot Token + Guild ID live against Discord REST API v10:
    1. GET /users/@me (verifies Bot Token authenticity)
    2. GET /guilds/{guild_id} (verifies bot membership and guild visibility)
    3. GET /oauth2/applications/@me (resolves application_id and Ed25519 verify_key)
    4. PUT /applications/{application_id}/guilds/{guild_id}/commands (auto-registers /blocker)

    Raises InvalidCredentialsError on authentication/permission failure or unreachable API.
    """
    clean_token = bot_token.strip()
    if clean_token.lower().startswith("bot "):
        clean_token = clean_token[4:].strip()
    clean_guild = guild_id.strip()

    if not clean_token:
        raise InvalidCredentialsError("Discord bot token cannot be empty")
    if not _DISCORD_SNOWFLAKE_RE.match(clean_guild):
        raise InvalidCredentialsError("Discord guild_id must be a valid 17-20 digit Snowflake ID")

    headers = {
        "Authorization": f"Bot {clean_token}",
        "Accept": "application/json",
        "User-Agent": "MANTA-Engineering-Intelligence/1.0",
    }

    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=10.0)
    try:
        # 1. Verify bot identity via GET /users/@me
        me_resp = await http.get(f"{DISCORD_API_BASE_URL}/users/@me", headers=headers, timeout=10.0)
        if me_resp.status_code in (401, 403):
            raise InvalidCredentialsError("Discord credential validation failed: invalid bot token")
        if me_resp.status_code != 200:
            raise InvalidCredentialsError(
                f"Discord API /users/@me returned unexpected status {me_resp.status_code}"
            )
        me_data = me_resp.json()
        bot_user_id = str(me_data.get("id") or "").strip() or None

        # 2. Verify guild access via GET /guilds/{guild_id}
        guild_resp = await http.get(
            f"{DISCORD_API_BASE_URL}/guilds/{clean_guild}", headers=headers, timeout=10.0
        )
        if guild_resp.status_code in (401, 403, 404):
            raise InvalidCredentialsError(
                f"Discord guild validation failed: bot cannot access guild '{clean_guild}'"
            )
        if guild_resp.status_code != 200:
            raise InvalidCredentialsError(
                f"Discord API /guilds/{clean_guild} returned unexpected status {guild_resp.status_code}"
            )
        guild_data = guild_resp.json()
        resolved_guild_id = str(guild_data.get("id") or clean_guild).strip()
        guild_name = str(guild_data.get("name") or "").strip() or None

        # 3. Resolve application_id and verify_key (Ed25519 Public Key)
        app_resp = await http.get(
            f"{DISCORD_API_BASE_URL}/oauth2/applications/@me", headers=headers, timeout=10.0
        )
        if app_resp.status_code in (401, 403):
            raise InvalidCredentialsError(
                "Discord application lookup failed: unauthorized bot token"
            )
        if app_resp.status_code != 200:
            raise InvalidCredentialsError(
                f"Discord API /oauth2/applications/@me returned unexpected status {app_resp.status_code}"
            )
        app_data = app_resp.json()
        application_id = str(app_data.get("id") or "").strip()
        if not application_id:
            raise InvalidCredentialsError(
                "Discord API /oauth2/applications/@me did not return an application_id"
            )

        resolved_public_key = (public_key or "").strip().lower() or str(
            app_data.get("verify_key") or ""
        ).strip().lower()
        if not resolved_public_key or not _DISCORD_PUBLIC_KEY_RE.match(resolved_public_key):
            raise InvalidCredentialsError(
                "Discord Ed25519 public_key (verify_key) is missing or invalid (expected 64 hex chars)"
            )

        # 4. Auto-register /blocker Guild Slash Command via bulk overwrite PUT
        if register_commands:
            cmd_url = (
                f"{DISCORD_API_BASE_URL}/applications/{application_id}"
                f"/guilds/{resolved_guild_id}/commands"
            )
            cmd_resp = await http.put(
                cmd_url,
                headers={**headers, "Content-Type": "application/json"},
                json=[DISCORD_BLOCKER_SLASH_COMMAND],
                timeout=10.0,
            )
            if cmd_resp.status_code not in (200, 201):
                raise InvalidCredentialsError(
                    f"Failed to register Discord /blocker guild slash command "
                    f"(HTTP {cmd_resp.status_code})"
                )

        return DiscordValidationResult(
            guild_id=resolved_guild_id,
            application_id=application_id,
            public_key=resolved_public_key,
            bot_user_id=bot_user_id,
            guild_name=guild_name,
        )
    except httpx.RequestError as exc:
        logger.error("Discord API request error: %s", exc)
        raise InvalidCredentialsError(f"Unable to reach Discord API: {exc}") from exc
    except ValueError as exc:
        raise InvalidCredentialsError("Discord API returned invalid JSON payload") from exc
    finally:
        if owns_client:
            await http.aclose()
