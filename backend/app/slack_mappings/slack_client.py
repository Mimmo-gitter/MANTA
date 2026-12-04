"""TASK-306-2: Async Slack Web API helpers for channel discovery, user lookup, and test alerts."""

from __future__ import annotations

import logging
import time
from typing import Any, Optional

import httpx

from app.notifications.slack_alerts import post_slack_message

logger = logging.getLogger("app.slack_mappings.slack_client")

SLACK_CONVERSATIONS_LIST_URL = "https://slack.com/api/conversations.list"
SLACK_USERS_LIST_URL = "https://slack.com/api/users.list"
SLACK_API_TIMEOUT_SECONDS = 8.0
MAX_SLACK_PAGES = 5

SCOPE_ERROR_CODES = frozenset({"missing_scope", "not_allowed_token_type"})


class SlackApiUpstreamError(Exception):
    """Raised when Slack Web API fails or rejects credentials/payload outside missing scopes."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


async def _slack_get_json(
    http: httpx.AsyncClient,
    url: str,
    *,
    bot_token: str,
    params: dict[str, Any],
) -> dict[str, Any]:
    headers = {
        "Authorization": f"Bearer {bot_token.strip()}",
        "User-Agent": "MANTA-Engineering-Intelligence/1.0",
    }
    try:
        response = await http.get(
            url,
            params=params,
            headers=headers,
            timeout=SLACK_API_TIMEOUT_SECONDS,
        )
    except (httpx.TimeoutException, httpx.TransportError) as exc:
        logger.warning("Slack Web API transport error on %s: %s", url, type(exc).__name__)
        raise SlackApiUpstreamError(
            "transport_error", f"Unable to reach Slack API: {type(exc).__name__}"
        ) from exc

    if response.status_code == 429:
        raise SlackApiUpstreamError("ratelimited", "Slack API rate limit exceeded. Retry shortly.")
    if response.status_code >= 500:
        raise SlackApiUpstreamError(
            f"http_{response.status_code}",
            f"Slack API returned HTTP {response.status_code}.",
        )
    if response.status_code != 200:
        raise SlackApiUpstreamError(
            f"http_{response.status_code}",
            f"Slack API rejected request with HTTP {response.status_code}.",
        )

    try:
        data = response.json()
    except ValueError as exc:
        raise SlackApiUpstreamError("invalid_json", "Invalid JSON returned by Slack API.") from exc

    if not isinstance(data, dict):
        raise SlackApiUpstreamError("invalid_payload", "Unexpected payload returned by Slack API.")
    return data


async def _paginate_conversations(
    http: httpx.AsyncClient,
    *,
    bot_token: str,
    channel_types: str,
) -> tuple[list[dict[str, Any]], str | None]:
    raw_items: list[dict[str, Any]] = []
    cursor: str | None = None

    for _ in range(MAX_SLACK_PAGES):
        params: dict[str, Any] = {
            "types": channel_types,
            "exclude_archived": "true",
            "limit": 200,
        }
        if cursor:
            params["cursor"] = cursor

        data = await _slack_get_json(
            http,
            SLACK_CONVERSATIONS_LIST_URL,
            bot_token=bot_token,
            params=params,
        )
        if not data.get("ok"):
            return [], str(data.get("error") or "unknown_error")

        page_channels = data.get("channels") or []
        if isinstance(page_channels, list):
            for entry in page_channels:
                if isinstance(entry, dict):
                    raw_items.append(entry)

        meta = data.get("response_metadata")
        next_cursor = meta.get("next_cursor") if isinstance(meta, dict) else None
        if not isinstance(next_cursor, str) or not next_cursor.strip():
            break
        cursor = next_cursor.strip()

    return raw_items, None


def _normalize_channel_items(raw_items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    deduped: dict[str, dict[str, Any]] = {}
    for raw in raw_items:
        channel_id = str(raw.get("id") or "").strip().upper()
        name = str(raw.get("name") or "").strip()
        if not channel_id or not name:
            continue
        raw_members = raw.get("num_members")
        num_members = (
            int(raw_members) if isinstance(raw_members, int) and raw_members >= 0 else None
        )
        deduped[channel_id] = {
            "id": channel_id,
            "name": name,
            "is_private": bool(raw.get("is_private", False)),
            "is_member": bool(raw.get("is_member", False)),
            "num_members": num_members,
        }

    return sorted(deduped.values(), key=lambda item: (not item["is_member"], item["name"].lower()))


async def fetch_slack_channels(
    bot_token: str,
    *,
    client: Optional[httpx.AsyncClient] = None,
) -> tuple[list[dict[str, Any]], str | None]:
    """Fetch public and private Slack channels visible to the workspace bot token."""
    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=SLACK_API_TIMEOUT_SECONDS)
    try:
        raw_items, error_code = await _paginate_conversations(
            http,
            bot_token=bot_token,
            channel_types="public_channel,private_channel",
        )
        scope_warning: str | None = None

        if error_code in SCOPE_ERROR_CODES:
            raw_items, fallback_error = await _paginate_conversations(
                http,
                bot_token=bot_token,
                channel_types="public_channel",
            )
            if fallback_error is None:
                scope_warning = "missing_scope:groups:read"
            elif fallback_error in SCOPE_ERROR_CODES:
                return [], "missing_scope:channels:read"
            else:
                raise SlackApiUpstreamError(
                    fallback_error,
                    f"Slack conversations.list failed: {fallback_error}",
                )
        elif error_code is not None:
            raise SlackApiUpstreamError(
                error_code, f"Slack conversations.list failed: {error_code}"
            )

        return _normalize_channel_items(raw_items), scope_warning
    finally:
        if owns_client:
            await http.aclose()


async def fetch_slack_users(
    bot_token: str,
    *,
    client: Optional[httpx.AsyncClient] = None,
) -> tuple[list[dict[str, Any]], str | None]:
    """Fetch active human members from Slack users.list for identity mapping lookup."""
    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=SLACK_API_TIMEOUT_SECONDS)
    try:
        deduped: dict[str, dict[str, Any]] = {}
        cursor: str | None = None

        for _ in range(MAX_SLACK_PAGES):
            params: dict[str, Any] = {"limit": 200}
            if cursor:
                params["cursor"] = cursor

            data = await _slack_get_json(
                http,
                SLACK_USERS_LIST_URL,
                bot_token=bot_token,
                params=params,
            )
            if not data.get("ok"):
                error_code = str(data.get("error") or "unknown_error")
                if error_code in SCOPE_ERROR_CODES:
                    return [], "missing_scope:users:read"
                raise SlackApiUpstreamError(error_code, f"Slack users.list failed: {error_code}")

            members = data.get("members") or []
            if isinstance(members, list):
                for raw in members:
                    if not isinstance(raw, dict):
                        continue
                    user_id = str(raw.get("id") or "").strip().upper()
                    if (
                        not user_id
                        or user_id == "USLACKBOT"
                        or raw.get("deleted")
                        or raw.get("is_bot")
                        or raw.get("is_app_user")
                    ):
                        continue
                    profile = raw.get("profile")
                    profile_dict = profile if isinstance(profile, dict) else {}
                    username = str(raw.get("name") or "").strip()
                    display_name = str(
                        profile_dict.get("display_name")
                        or profile_dict.get("real_name")
                        or raw.get("real_name")
                        or username
                        or user_id
                    ).strip()
                    real_name = str(
                        profile_dict.get("real_name") or raw.get("real_name") or display_name
                    ).strip()
                    raw_email = profile_dict.get("email")
                    email = str(raw_email).strip() if isinstance(raw_email, str) else ""

                    deduped[user_id] = {
                        "id": user_id,
                        "username": username or display_name.lower().replace(" ", "_"),
                        "real_name": real_name or display_name,
                        "display_name": display_name,
                        "email": email or None,
                    }

            meta = data.get("response_metadata")
            next_cursor = meta.get("next_cursor") if isinstance(meta, dict) else None
            if not isinstance(next_cursor, str) or not next_cursor.strip():
                break
            cursor = next_cursor.strip()

        users = sorted(
            deduped.values(),
            key=lambda item: (item["display_name"].lower(), item["username"].lower()),
        )
        return users, None
    finally:
        if owns_client:
            await http.aclose()


async def send_project_test_alert(
    *,
    bot_token: str,
    channel_id: str,
    project_name: str,
    project_slug: str,
    actor_email: Optional[str] = None,
    client: Optional[httpx.AsyncClient] = None,
) -> tuple[str, int]:
    """Post a verification Block Kit message into the configured Slack channel."""
    started = time.monotonic()
    actor_label = actor_email.strip() if actor_email and actor_email.strip() else "Tenant Admin"
    text = f"M.A.N.T.A. test alert for {project_name} ({project_slug})"
    blocks: list[dict[str, Any]] = [
        {
            "type": "header",
            "text": {
                "type": "plain_text",
                "text": ":white_check_mark: M.A.N.T.A. Slack Alert Test",
                "emoji": True,
            },
        },
        {
            "type": "section",
            "text": {
                "type": "mrkdwn",
                "text": (
                    f"Slack bot posting permissions verified for *{project_name}* "
                    f"(`{project_slug}`)."
                ),
            },
        },
        {
            "type": "section",
            "fields": [
                {"type": "mrkdwn", "text": f"*Target Channel:*\n`{channel_id}`"},
                {"type": "mrkdwn", "text": f"*Triggered By:*\n{actor_label}"},
            ],
        },
        {
            "type": "context",
            "elements": [
                {
                    "type": "mrkdwn",
                    "text": "Triggered from Project Settings -> Slack Alerts",
                }
            ],
        },
    ]

    message_ts = await post_slack_message(
        bot_token=bot_token,
        channel=channel_id,
        text=text,
        blocks=blocks,
        client=client,
    )
    elapsed_ms = max(1, int((time.monotonic() - started) * 1000))
    return message_ts, elapsed_ms
