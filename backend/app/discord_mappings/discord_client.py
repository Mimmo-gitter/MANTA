"""TASK-424-1: Async Discord REST API v10 helpers for guild channel and member discovery."""

from __future__ import annotations

import logging
from typing import Any, Optional

import httpx

logger = logging.getLogger("app.discord_mappings.discord_client")

DISCORD_API_BASE_URL = "https://discord.com/api/v10"
DISCORD_API_TIMEOUT_SECONDS = 8.0
MAX_DISCORD_MEMBER_PAGES = 5
# Guild Text (0) and Guild Announcement / News (5) channels
SUPPORTED_GUILD_CHANNEL_TYPES = frozenset({0, 5})


class DiscordApiUpstreamError(Exception):
    """Raised when Discord REST API fails or rejects credentials/payload outside intent warnings."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _bot_headers(bot_token: str) -> dict[str, str]:
    token = bot_token.strip()
    if token.lower().startswith("bot "):
        token = token[4:].strip()
    return {
        "Authorization": f"Bot {token}",
        "Accept": "application/json",
        "User-Agent": "MANTA-Engineering-Intelligence/1.0",
    }


async def _discord_get_json(
    http: httpx.AsyncClient,
    url: str,
    *,
    bot_token: str,
    params: Optional[dict[str, Any]] = None,
) -> tuple[int, Any]:
    try:
        response = await http.get(
            url,
            params=params,
            headers=_bot_headers(bot_token),
            timeout=DISCORD_API_TIMEOUT_SECONDS,
        )
    except (httpx.TimeoutException, httpx.TransportError) as exc:
        logger.warning("Discord REST API transport error on %s: %s", url, type(exc).__name__)
        raise DiscordApiUpstreamError(
            "transport_error", f"Unable to reach Discord API: {type(exc).__name__}"
        ) from exc

    if response.status_code == 429:
        raise DiscordApiUpstreamError(
            "ratelimited", "Discord API rate limit exceeded. Retry shortly."
        )
    if response.status_code >= 500:
        raise DiscordApiUpstreamError(
            f"http_{response.status_code}",
            f"Discord API returned HTTP {response.status_code}.",
        )
    if response.status_code == 403:
        return 403, response.text
    if response.status_code != 200:
        raise DiscordApiUpstreamError(
            f"http_{response.status_code}",
            f"Discord API rejected request with HTTP {response.status_code}.",
        )

    try:
        return 200, response.json()
    except ValueError as exc:
        raise DiscordApiUpstreamError(
            "invalid_json", "Invalid JSON returned by Discord API."
        ) from exc


async def fetch_discord_channels(
    bot_token: str,
    guild_id: str,
    *,
    client: Optional[httpx.AsyncClient] = None,
) -> tuple[list[dict[str, Any]], str | None]:
    """Fetch text/announcement channels in the connected Discord Guild."""
    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=DISCORD_API_TIMEOUT_SECONDS)
    try:
        status_code, data = await _discord_get_json(
            http,
            f"{DISCORD_API_BASE_URL}/guilds/{guild_id.strip()}/channels",
            bot_token=bot_token,
        )
        if status_code == 403:
            return [], "missing_permission:VIEW_CHANNEL"
        if not isinstance(data, list):
            raise DiscordApiUpstreamError(
                "invalid_payload", "Unexpected payload returned by Discord channels API."
            )

        deduped: dict[str, dict[str, Any]] = {}
        for raw in data:
            if not isinstance(raw, dict):
                continue
            ch_type = raw.get("type")
            if ch_type not in SUPPORTED_GUILD_CHANNEL_TYPES:
                continue
            channel_id = str(raw.get("id") or "").strip()
            name = str(raw.get("name") or "").strip()
            if not channel_id or not name:
                continue
            parent_raw = raw.get("parent_id")
            pos_raw = raw.get("position")
            deduped[channel_id] = {
                "id": channel_id,
                "name": name,
                "type": int(ch_type),
                "parent_id": str(parent_raw).strip() if parent_raw else None,
                "position": int(pos_raw) if isinstance(pos_raw, int) else None,
            }

        channels = sorted(
            deduped.values(),
            key=lambda item: (
                item["position"] if item["position"] is not None else 10**9,
                item["name"].lower(),
            ),
        )
        return channels, None
    finally:
        if owns_client:
            await http.aclose()


async def fetch_discord_members(
    bot_token: str,
    guild_id: str,
    *,
    client: Optional[httpx.AsyncClient] = None,
) -> tuple[list[dict[str, Any]], str | None]:
    """Fetch human members in the connected Discord Guild for GitHub <-> Discord mapping."""
    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=DISCORD_API_TIMEOUT_SECONDS)
    try:
        deduped: dict[str, dict[str, Any]] = {}
        after: str | None = None

        for _ in range(MAX_DISCORD_MEMBER_PAGES):
            params: dict[str, Any] = {"limit": 1000}
            if after:
                params["after"] = after

            status_code, data = await _discord_get_json(
                http,
                f"{DISCORD_API_BASE_URL}/guilds/{guild_id.strip()}/members",
                bot_token=bot_token,
                params=params,
            )
            if status_code == 403:
                return [], "missing_intent:GUILD_MEMBERS"
            if not isinstance(data, list):
                raise DiscordApiUpstreamError(
                    "invalid_payload", "Unexpected payload returned by Discord members API."
                )

            if not data:
                break

            last_user_id: str | None = None
            for raw in data:
                if not isinstance(raw, dict):
                    continue
                user = raw.get("user")
                if not isinstance(user, dict):
                    continue
                user_id = str(user.get("id") or "").strip()
                if not user_id:
                    continue
                last_user_id = user_id
                if user.get("bot") or user.get("system"):
                    continue

                username = str(user.get("username") or "").strip() or user_id
                raw_global = user.get("global_name")
                global_name = (
                    str(raw_global).strip()
                    if isinstance(raw_global, str) and raw_global.strip()
                    else None
                )
                raw_nick = raw.get("nick")
                nick = (
                    str(raw_nick).strip()
                    if isinstance(raw_nick, str) and raw_nick.strip()
                    else None
                )
                display_name = nick or global_name or username

                deduped[user_id] = {
                    "id": user_id,
                    "username": username,
                    "global_name": global_name,
                    "nick": nick,
                    "display_name": display_name,
                }

            if len(data) < 1000 or not last_user_id or last_user_id == after:
                break
            after = last_user_id

        members = sorted(
            deduped.values(),
            key=lambda item: (item["display_name"].lower(), item["username"].lower()),
        )
        return members, None
    finally:
        if owns_client:
            await http.aclose()
