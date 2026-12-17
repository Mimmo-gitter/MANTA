"""TASK-424-1: Async Discord REST API v10 helpers for guild channel and member discovery."""

from __future__ import annotations

import logging
import time
from typing import Any, Optional

import httpx

logger = logging.getLogger("app.discord_mappings.discord_client")

DISCORD_API_BASE_URL = "https://discord.com/api/v10"
DISCORD_API_TIMEOUT_SECONDS = 8.0
MAX_DISCORD_MEMBER_PAGES = 5
# Guild Text (0) and Guild Announcement / News (5) channels
SUPPORTED_GUILD_CHANNEL_TYPES = frozenset({0, 5})
DISCORD_ERROR_CANNOT_DM_USER = 50007


class DiscordApiUpstreamError(Exception):
    """Raised when Discord REST API fails or rejects credentials/payload outside intent warnings."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class DiscordDmFallbackUnavailableError(DiscordApiUpstreamError):
    """Raised on Discord 50007 when DMs are disabled and no fallback channel is configured."""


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


async def send_project_discord_test_alert(
    *,
    bot_token: str,
    channel_id: str,
    project_name: str,
    project_slug: str,
    actor_email: Optional[str] = None,
    client: Optional[httpx.AsyncClient] = None,
) -> tuple[str, int]:
    """Post a verification embed message into the configured Discord channel."""
    started = time.monotonic()
    actor_label = actor_email.strip() if actor_email and actor_email.strip() else "Tenant Admin"
    cleaned_channel_id = channel_id.strip()
    payload: dict[str, Any] = {
        "content": f"M.A.N.T.A. test alert for **{project_name}** (`{project_slug}`)",
        "embeds": [
            {
                "title": "M.A.N.T.A. Discord Alert Test",
                "description": (
                    f"Discord bot posting permissions verified for **{project_name}** "
                    f"(`{project_slug}`)."
                ),
                "color": 0x00E599,
                "fields": [
                    {
                        "name": "Target Channel",
                        "value": f"`{cleaned_channel_id}`",
                        "inline": True,
                    },
                    {
                        "name": "Triggered By",
                        "value": actor_label,
                        "inline": True,
                    },
                ],
                "footer": {
                    "text": "Triggered from Project Settings -> Chat Alerts (Discord)",
                },
            }
        ],
    }

    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=DISCORD_API_TIMEOUT_SECONDS)
    url = f"{DISCORD_API_BASE_URL}/channels/{cleaned_channel_id}/messages"
    try:
        try:
            response = await http.post(
                url,
                json=payload,
                headers={**_bot_headers(bot_token), "Content-Type": "application/json"},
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
        if response.status_code in (401, 403):
            raise DiscordApiUpstreamError(
                "missing_permission:SEND_MESSAGES",
                "Discord bot lacks SEND_MESSAGES permission in the selected channel.",
            )
        if response.status_code == 404:
            raise DiscordApiUpstreamError(
                "channel_not_found",
                "Discord channel not found or inaccessible to the bot.",
            )
        if response.status_code not in (200, 201):
            raise DiscordApiUpstreamError(
                f"http_{response.status_code}",
                f"Discord API rejected test alert with HTTP {response.status_code}.",
            )

        try:
            data = response.json()
        except ValueError as exc:
            raise DiscordApiUpstreamError(
                "invalid_json", "Invalid JSON returned by Discord API."
            ) from exc

        message_id = str(data.get("id") or "").strip() if isinstance(data, dict) else ""
        if not message_id:
            raise DiscordApiUpstreamError(
                "invalid_payload", "Discord API response did not include a message id."
            )

        elapsed_ms = max(1, int((time.monotonic() - started) * 1000))
        return message_id, elapsed_ms
    finally:
        if owns_client:
            await http.aclose()


def _extract_discord_error_code(response: httpx.Response) -> Optional[int]:
    """Extract numeric Discord API error `code` (for example 50007) from an error response."""
    try:
        payload = response.json()
    except ValueError:
        return None
    if not isinstance(payload, dict):
        return None
    raw_code = payload.get("code")
    if raw_code is None:
        return None
    try:
        return int(raw_code)
    except (TypeError, ValueError):
        return None


def _raise_for_discord_post_error(response: httpx.Response, context: str) -> None:
    if response.status_code == 429:
        raise DiscordApiUpstreamError(
            "ratelimited", "Discord API rate limit exceeded. Retry shortly."
        )
    if response.status_code >= 500:
        raise DiscordApiUpstreamError(
            f"http_{response.status_code}",
            f"Discord API returned HTTP {response.status_code} ({context}).",
        )
    if response.status_code in (401, 403):
        raise DiscordApiUpstreamError(
            f"http_{response.status_code}",
            f"Discord bot lacks permission for {context} (HTTP {response.status_code}).",
        )
    if response.status_code == 404:
        raise DiscordApiUpstreamError(
            "channel_not_found",
            f"Discord target not found for {context}.",
        )
    raise DiscordApiUpstreamError(
        f"http_{response.status_code}",
        f"Discord API rejected {context} with HTTP {response.status_code}.",
    )


async def send_discord_user_nudge(
    *,
    bot_token: str,
    discord_user_id: str,
    content: str,
    fallback_channel_id: Optional[str] = None,
    embed: Optional[dict[str, Any]] = None,
    client: Optional[httpx.AsyncClient] = None,
) -> tuple[str, str, str]:
    """Send a Discord Bot DM, falling back cleanly to `<@user_id>` channel mention on 50007.

    Returns `(delivery_mode, channel_id, message_id)` where `delivery_mode` is `'dm'` or
    `'channel_mention'`.
    """
    cleaned_user_id = discord_user_id.strip()
    headers = {**_bot_headers(bot_token), "Content-Type": "application/json"}
    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=DISCORD_API_TIMEOUT_SECONDS)

    async def _post_json(url: str, body: dict[str, Any], context: str) -> httpx.Response:
        try:
            return await http.post(
                url,
                json=body,
                headers=headers,
                timeout=DISCORD_API_TIMEOUT_SECONDS,
            )
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            logger.warning("Discord REST API transport error on %s: %s", url, type(exc).__name__)
            raise DiscordApiUpstreamError(
                "transport_error", f"Unable to reach Discord API: {type(exc).__name__}"
            ) from exc

    async def _post_fallback() -> tuple[str, str, str]:
        ch_id = (fallback_channel_id or "").strip()
        if not ch_id:
            raise DiscordDmFallbackUnavailableError(
                "dm_disabled_no_fallback",
                "Discord user has direct messages disabled (50007) and no project Discord alert "
                "channel is configured for fallback mention.",
            )
        fallback_body: dict[str, Any] = {
            "content": f"<@{cleaned_user_id}> {content}",
            "allowed_mentions": {"users": [cleaned_user_id]},
        }
        if embed is not None:
            fallback_body["embeds"] = [embed]
        fb_resp = await _post_json(
            f"{DISCORD_API_BASE_URL}/channels/{ch_id}/messages",
            fallback_body,
            "fallback channel mention",
        )
        if fb_resp.status_code not in (200, 201):
            _raise_for_discord_post_error(fb_resp, "fallback channel mention")
        try:
            fb_data = fb_resp.json()
        except ValueError as exc:
            raise DiscordApiUpstreamError(
                "invalid_json", "Invalid JSON returned by Discord API."
            ) from exc
        msg_id = str(fb_data.get("id") or "").strip() if isinstance(fb_data, dict) else ""
        return "channel_mention", ch_id, msg_id

    try:
        dm_resp = await _post_json(
            f"{DISCORD_API_BASE_URL}/users/@me/channels",
            {"recipient_id": cleaned_user_id},
            "DM channel creation",
        )
        if (
            dm_resp.status_code == 403
            and _extract_discord_error_code(dm_resp) == DISCORD_ERROR_CANNOT_DM_USER
        ):
            return await _post_fallback()
        if dm_resp.status_code not in (200, 201):
            _raise_for_discord_post_error(dm_resp, "DM channel creation")
        try:
            dm_data = dm_resp.json()
        except ValueError as exc:
            raise DiscordApiUpstreamError(
                "invalid_json", "Invalid JSON returned by Discord API."
            ) from exc
        dm_channel_id = str(dm_data.get("id") or "").strip() if isinstance(dm_data, dict) else ""
        if not dm_channel_id:
            raise DiscordApiUpstreamError(
                "invalid_payload", "Discord API did not return a DM channel id."
            )

        msg_body: dict[str, Any] = {
            "content": content,
            "allowed_mentions": {"parse": []},
        }
        if embed is not None:
            msg_body["embeds"] = [embed]
        msg_resp = await _post_json(
            f"{DISCORD_API_BASE_URL}/channels/{dm_channel_id}/messages",
            msg_body,
            "DM message send",
        )
        if (
            msg_resp.status_code == 403
            and _extract_discord_error_code(msg_resp) == DISCORD_ERROR_CANNOT_DM_USER
        ):
            return await _post_fallback()
        if msg_resp.status_code not in (200, 201):
            _raise_for_discord_post_error(msg_resp, "DM message send")
        try:
            msg_data = msg_resp.json()
        except ValueError as exc:
            raise DiscordApiUpstreamError(
                "invalid_json", "Invalid JSON returned by Discord API."
            ) from exc
        message_id = str(msg_data.get("id") or "").strip() if isinstance(msg_data, dict) else ""
        return "dm", dm_channel_id, message_id
    finally:
        if owns_client:
            await http.aclose()
