"""TASK-425-1: Discord Rich Embeds outbox alert handler (parallel fan-out with Slack and FCM).

Covers all 5 critical event types:
- `deployment.failed` -> `DEPLOYMENT_FAILED`
- `risk.detected` -> `STALE_PR`, `INCIDENT_SPIKE`, `POSSIBLE_SCOPE_CHANGE` (plus extended risks)
- `verification.failed` -> `VERIFICATION_FAILED`

OutboxStreamConsumer provides two-tier (Redis + PostgreSQL `ProcessedOutboxEvent`) deduplication;
this handler builds Rich Embeds and delivers within a 5-second budget with exponential backoff.
"""

import asyncio
from datetime import datetime, timezone
import logging
import time
from typing import Any, Optional
import uuid

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.models import Project
from app.discord_mappings.discord_client import (
    DISCORD_API_BASE_URL,
    _bot_headers,
)
from app.discord_mappings.service import load_discord_guild_credentials
from app.integrations.credentials import load_provider_credentials
from app.notifications.risk_alert_catalog import describe_extended_risk
from app.notifications.slack_alerts import build_dashboard_url
from app.outbox.consumer import OutboxStreamMessage

logger = logging.getLogger("app.notifications.discord_alerts")

ALERT_DEPLOYMENT_FAILED = "DEPLOYMENT_FAILED"
ALERT_STALE_PR = "STALE_PR"
ALERT_INCIDENT_SPIKE = "INCIDENT_SPIKE"
ALERT_POSSIBLE_SCOPE_CHANGE = "POSSIBLE_SCOPE_CHANGE"
ALERT_VERIFICATION_FAILED = "VERIFICATION_FAILED"

SEVERITY_COLOR = {
    "CRITICAL": 0xE5484D,
    "HIGH": 0xF5A524,
    "MEDIUM": 0xF7D154,
    "LOW": 0x3B82F6,
}

# Total time budget for one alert (requirement: message delivered within 5 seconds).
DELIVERY_DEADLINE_SECONDS = 5.0
REQUEST_TIMEOUT_SECONDS = 1.5
MAX_ATTEMPTS = 4
BASE_BACKOFF_SECONDS = 0.2
MAX_RETRY_AFTER_SECONDS = 1.0


class DiscordTransientError(Exception):
    """Discord was unreachable / rate limited; the outbox event stays pending for redelivery."""


class DiscordPermanentError(Exception):
    """Discord rejected the message and a retry cannot help (missing channel or permission)."""


def _resolve_embed_timestamp(occurred_at: Optional[str]) -> str:
    """Return a normalized UTC ISO-8601 timestamp string for Discord Rich Embeds."""
    raw = (occurred_at or "").strip()
    if raw:
        try:
            parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            else:
                parsed = parsed.astimezone(timezone.utc)
            return parsed.isoformat()
        except ValueError:
            pass
    return datetime.now(timezone.utc).isoformat()


def _extract_retry_after_seconds(response: httpx.Response) -> float:
    """Parse Discord HTTP 429 retry delay from Retry-After header or JSON `retry_after` body."""
    header_val = response.headers.get("Retry-After")
    if header_val:
        try:
            return min(max(float(header_val), 0.0), MAX_RETRY_AFTER_SECONDS)
        except ValueError:
            pass
    try:
        body = response.json()
        if isinstance(body, dict) and body.get("retry_after") is not None:
            return min(max(float(body["retry_after"]), 0.0), MAX_RETRY_AFTER_SECONDS)
    except ValueError:
        pass
    return MAX_RETRY_AFTER_SECONDS


def build_embed(
    msg: OutboxStreamMessage, project_name: str, project_id: uuid.UUID
) -> Optional[dict[str, Any]]:
    """Build a Discord Rich Embed for an alert-worthy outbox event, or None if ignored."""
    data = msg.payload.get("data")
    if not isinstance(data, dict):
        data = {}

    alert_type = ""
    title = ""
    summary = ""
    severity = str(data.get("severity") or "HIGH").upper()
    fields: list[tuple[str, str]] = []

    if msg.event_type == "deployment.failed":
        alert_type = ALERT_DEPLOYMENT_FAILED
        title, severity = "Deployment failed", "CRITICAL"
        summary = "A deployment to production failed."
        fields = [
            ("Environment", str(data.get("environment") or "unknown")),
            ("Commit", str(data.get("commit_sha") or "unknown")[:12]),
        ]
        reason = data.get("failure_reason")
        if reason:
            fields.append(("Reason", str(reason)[:200]))
    elif msg.event_type == "risk.detected":
        risk_type = str(data.get("risk_type") or "")
        extended = describe_extended_risk(data)
        if extended is not None:
            alert_type = extended.risk_type
            title, summary, severity, fields = (
                extended.title,
                extended.summary,
                extended.severity,
                extended.details,
            )
        elif risk_type == ALERT_STALE_PR:
            alert_type = ALERT_STALE_PR
            title, summary = (
                "Stale pull request",
                "A pull request has been waiting too long for review.",
            )
            severity = str(data.get("severity") or "HIGH").upper()
            pr_label = f"#{data.get('external_pr_number', '?')} {data.get('pr_title', '')}".strip()
            fields = [
                ("Pull request", pr_label),
                ("Idle hours", str(data.get("idle_hours", "?"))),
            ]
        elif risk_type == ALERT_INCIDENT_SPIKE:
            alert_type = ALERT_INCIDENT_SPIKE
            title = "Incident spike"
            severity = str(data.get("severity") or "CRITICAL").upper()
            summary = "Multiple production incidents were detected in a short window."
            fields = [
                ("Incidents", str(data.get("incident_count", "?"))),
                ("Window (min)", str(data.get("window_minutes", "?"))),
            ]
    elif msg.event_type == "verification.failed":
        alert_type = ALERT_VERIFICATION_FAILED
        title = "Verification failed"
        severity = str(data.get("severity") or "HIGH").upper()
        summary = str(data.get("summary") or "Candidate verification failed in ephemeral sandbox.")
        fields = [
            ("Failed stage", str(data.get("failed_stage") or "unknown")),
            ("Commit", str(data.get("commit_sha") or "unknown")[:12]),
        ]
        if data.get("run_id"):
            fields.append(("Run ID", str(data["run_id"])))
        if data.get("pull_request_id"):
            fields.append(("Pull request", str(data["pull_request_id"])))
        if data.get("mutation_score") is not None:
            try:
                fields.append(("Mutation score", f"{float(data['mutation_score']):.2%}"))
            except (TypeError, ValueError):
                fields.append(("Mutation score", str(data["mutation_score"])))
        if data.get("failure_code"):
            fields.append(("Failure code", str(data["failure_code"])))
        if data.get("verdict"):
            fields.append(("Verdict", str(data["verdict"])))

    if not title:
        return None

    embed_fields = [
        {"name": "Project", "value": (project_name or "Project")[:256], "inline": True},
        {"name": "Severity", "value": severity[:256], "inline": True},
    ]
    for label, value in fields[:10]:
        embed_fields.append({"name": label[:256], "value": (value or "-")[:1024], "inline": True})

    return {
        "title": title[:256],
        "description": summary[:4096],
        "color": SEVERITY_COLOR.get(severity, 0xF5A524),
        "fields": embed_fields,
        "url": build_dashboard_url(
            project_id,
            alert_type,
            requirement_change_id=(
                str(data["requirement_change_id"]) if data.get("requirement_change_id") else None
            ),
            run_id=str(data["run_id"]) if data.get("run_id") else None,
        ),
        "timestamp": _resolve_embed_timestamp(msg.occurred_at),
        "footer": {"text": f"M.A.N.T.A. alert • {alert_type}"[:2048]},
    }


async def post_discord_embed(
    *,
    bot_token: str,
    channel_id: str,
    embed: dict[str, Any],
    client: Optional[httpx.AsyncClient] = None,
    deadline_seconds: float = DELIVERY_DEADLINE_SECONDS,
    max_attempts: int = MAX_ATTEMPTS,
    base_backoff: float = BASE_BACKOFF_SECONDS,
) -> str:
    """POST a Rich Embed to a Discord channel within the 5s budget. Returns the message ID."""
    started = time.monotonic()
    url = f"{DISCORD_API_BASE_URL}/channels/{channel_id.strip()}/messages"
    body = {"embeds": [embed], "allowed_mentions": {"parse": []}}
    headers = {**_bot_headers(bot_token), "Content-Type": "application/json"}
    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=REQUEST_TIMEOUT_SECONDS)
    last_error = "unknown"
    try:
        for attempt in range(max_attempts):
            retry_after = 0.0
            try:
                response = await http.post(
                    url,
                    json=body,
                    headers=headers,
                    timeout=REQUEST_TIMEOUT_SECONDS,
                )
                if response.status_code in (200, 201):
                    payload = response.json()
                    return str(payload.get("id", "")) if isinstance(payload, dict) else ""
                if response.status_code in (400, 401, 403, 404):
                    raise DiscordPermanentError(f"http_{response.status_code}")
                if response.status_code == 429:
                    last_error = "http_429"
                    retry_after = _extract_retry_after_seconds(response)
                else:
                    last_error = f"http_{response.status_code}"
            except (httpx.TimeoutException, httpx.TransportError) as exc:
                last_error = type(exc).__name__

            if attempt == max_attempts - 1:
                break
            delay = max(retry_after, base_backoff * (2**attempt))
            if time.monotonic() - started + delay >= deadline_seconds:
                break
            await asyncio.sleep(delay)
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
    if msg.event_type not in ("deployment.failed", "risk.detected", "verification.failed"):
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

    bot_token: Optional[str] = None
    creds = await load_discord_guild_credentials(session, tenant_id=msg.tenant_id)
    if creds is not None:
        bot_token = creds[0]
    else:
        bot_token = await load_provider_credentials(
            session,
            tenant_id=msg.tenant_id,
            provider="discord",
            key="bot_token",
            project_id=project_id,
        )
    if not bot_token:
        logger.warning("discord alert skipped: tenant %s has no Discord bot token", msg.tenant_id)
        return "no_token"

    try:
        await post_discord_embed(
            bot_token=bot_token,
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
