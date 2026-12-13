"""
TASK-416-1: Discord channel alerts from outbox events (third channel of the notification
dispatcher next to Slack and FCM).

Covers `deployment.failed` and `risk.detected` (STALE_PR, INCIDENT_SPIKE, POSSIBLE_SCOPE_CHANGE,
REPEATED_REVIEW_CYCLES, WIP_CONGESTION, COMMUNICATION_BOTTLENECK). The consumer already
deduplicates redelivered events; this handler only formats and posts.
"""

import asyncio
import logging
from typing import Any, Optional
import uuid

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.models import Project
from app.discord_mappings.discord_client import (
    DISCORD_API_BASE_URL,
    DISCORD_API_TIMEOUT_SECONDS,
    _bot_headers,
)
from app.discord_mappings.service import load_discord_guild_credentials
from app.notifications.risk_alert_catalog import describe_extended_risk
from app.notifications.slack_alerts import build_dashboard_url
from app.outbox.consumer import OutboxStreamMessage

logger = logging.getLogger("app.notifications.discord_alerts")

MAX_ATTEMPTS = 3
BASE_BACKOFF_SECONDS = 0.3
SEVERITY_COLOR = {"CRITICAL": 0xE5484D, "HIGH": 0xF5A524, "MEDIUM": 0xF7D154}


class DiscordTransientError(Exception):
    """Discord was unreachable / rate limited; the outbox event stays pending for redelivery."""


class DiscordPermanentError(Exception):
    """Discord rejected the message and a retry cannot help (missing channel or permission)."""


def build_embed(
    msg: OutboxStreamMessage, project_name: str, project_id: uuid.UUID
) -> Optional[dict[str, Any]]:
    data = msg.payload.get("data")
    if not isinstance(data, dict):
        data = {}
    title = summary = ""
    severity = str(data.get("severity") or "HIGH").upper()
    fields: list[tuple[str, str]] = []

    if msg.event_type == "deployment.failed":
        title, severity = "Deployment failed", "CRITICAL"
        summary = "A deployment to production failed."
        fields = [
            ("Environment", str(data.get("environment") or "unknown")),
            ("Commit", str(data.get("commit_sha") or "unknown")[:12]),
        ]
    elif msg.event_type == "risk.detected":
        risk_type = str(data.get("risk_type") or "")
        extended = describe_extended_risk(data)
        if extended is not None:
            title, summary, severity, fields = (
                extended.title,
                extended.summary,
                extended.severity,
                extended.details,
            )
        elif risk_type == "STALE_PR":
            title, summary = "Stale pull request", "A pull request has been waiting too long."
            fields = [
                ("Pull request", f"#{data.get('external_pr_number', '?')}"),
                ("Idle hours", str(data.get("idle_hours", "?"))),
            ]
        elif risk_type == "INCIDENT_SPIKE":
            title, severity = "Incident spike", "CRITICAL"
            summary = "Multiple production incidents were detected in a short window."
            fields = [
                ("Incidents", str(data.get("incident_count", "?"))),
                ("Window (min)", str(data.get("window_minutes", "?"))),
            ]
    if not title:
        return None

    embed_fields = [{"name": "Project", "value": project_name[:256], "inline": True}]
    embed_fields.append({"name": "Severity", "value": severity, "inline": True})
    for label, value in fields[:8]:
        embed_fields.append({"name": label[:256], "value": (value or "-")[:1024], "inline": True})
    return {
        "title": title,
        "description": summary,
        "color": SEVERITY_COLOR.get(severity, 0xF5A524),
        "fields": embed_fields,
        "url": build_dashboard_url(project_id),
        "footer": {"text": "M.A.N.T.A. alert"},
    }


async def post_discord_embed(
    *,
    bot_token: str,
    channel_id: str,
    embed: dict[str, Any],
    client: Optional[httpx.AsyncClient] = None,
    max_attempts: int = MAX_ATTEMPTS,
    base_backoff: float = BASE_BACKOFF_SECONDS,
) -> str:
    url = f"{DISCORD_API_BASE_URL}/channels/{channel_id.strip()}/messages"
    body = {"embeds": [embed], "allowed_mentions": {"parse": []}}
    headers = {**_bot_headers(bot_token), "Content-Type": "application/json"}
    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=DISCORD_API_TIMEOUT_SECONDS)
    last_error = "unknown"
    try:
        for attempt in range(max_attempts):
            try:
                response = await http.post(
                    url, json=body, headers=headers, timeout=DISCORD_API_TIMEOUT_SECONDS
                )
                if response.status_code in (200, 201):
                    payload = response.json()
                    return str(payload.get("id", "")) if isinstance(payload, dict) else ""
                if response.status_code in (401, 403, 404):
                    raise DiscordPermanentError(f"http_{response.status_code}")
                last_error = f"http_{response.status_code}"
            except (httpx.TimeoutException, httpx.TransportError) as exc:
                last_error = type(exc).__name__
            if attempt < max_attempts - 1:
                await asyncio.sleep(base_backoff * (2**attempt))
    finally:
        if owns_client:
            await http.aclose()
    raise DiscordTransientError(f"Discord delivery failed after retries: {last_error}")


async def handle_discord_alert(
    session: AsyncSession,
    msg: OutboxStreamMessage,
    *,
    http_client: Optional[httpx.AsyncClient] = None,
) -> str:
    """Returns 'sent', 'ignored', 'no_channel', 'no_token' or 'permanent_failure'."""
    if msg.event_type not in ("deployment.failed", "risk.detected"):
        return "ignored"
    data = msg.payload.get("data")
    raw_project_id = msg.payload.get("project_id") or (
        data.get("project_id") if isinstance(data, dict) else None
    )
    if not raw_project_id:
        return "ignored"
    try:
        project_id = uuid.UUID(str(raw_project_id))
    except ValueError:
        return "ignored"

    project = (
        await session.execute(
            select(Project).where(Project.id == project_id, Project.tenant_id == msg.tenant_id)
        )
    ).scalar_one_or_none()
    channel_id = getattr(project, "discord_channel_id", None)
    if project is None or not channel_id:
        return "no_channel"

    embed = build_embed(msg, project.name, project_id)
    if embed is None:
        return "ignored"

    creds = await load_discord_guild_credentials(session, tenant_id=msg.tenant_id)
    if creds is None:
        logger.warning("discord alert skipped: tenant %s has no Discord bot token", msg.tenant_id)
        return "no_token"

    try:
        await post_discord_embed(
            bot_token=creds[0],
            channel_id=channel_id,
            embed=embed,
            client=http_client,
        )
    except DiscordPermanentError as exc:
        logger.error(
            "discord alert dropped event=%s project=%s reason=%s", msg.event_id, project_id, exc
        )
        return "permanent_failure"
    return "sent"
