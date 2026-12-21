"""TASK-309-1: Slack Block Kit alerts for DEPLOYMENT_FAILED, STALE_PR and INCIDENT_SPIKE.

The handler is plugged into `OutboxStreamConsumer`, which already provides the two-tier
(Redis + PostgreSQL) deduplication, so a redelivered outbox event never posts twice.
Delivery uses the tenant's encrypted Slack bot token and exponential backoff.
"""

import asyncio
from dataclasses import dataclass
import logging
import time
from typing import Any, Optional
import uuid

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.db.models.models import Project
from app.integrations.credentials import load_provider_credentials
from app.notifications.risk_alert_catalog import (
    EXTENDED_RISK_TITLES,
    describe_extended_risk,
)
from app.outbox.consumer import OutboxStreamMessage

logger = logging.getLogger("app.notifications.slack_alerts")

SLACK_POST_MESSAGE_URL = "https://slack.com/api/chat.postMessage"

ALERT_DEPLOYMENT_FAILED = "DEPLOYMENT_FAILED"
ALERT_STALE_PR = "STALE_PR"
ALERT_INCIDENT_SPIKE = "INCIDENT_SPIKE"
ALERT_POSSIBLE_SCOPE_CHANGE = "POSSIBLE_SCOPE_CHANGE"
ALERT_VERIFICATION_FAILED = "VERIFICATION_FAILED"

SEVERITY_BY_ALERT = {
    ALERT_DEPLOYMENT_FAILED: "CRITICAL",
    ALERT_STALE_PR: "HIGH",
    ALERT_INCIDENT_SPIKE: "CRITICAL",
    ALERT_VERIFICATION_FAILED: "HIGH",
}

TITLE_BY_ALERT = {
    ALERT_DEPLOYMENT_FAILED: "Deployment failed",
    ALERT_STALE_PR: "Stale pull request",
    ALERT_INCIDENT_SPIKE: "Incident spike",
    ALERT_VERIFICATION_FAILED: "Verification failed",
}

TITLE_BY_ALERT.update(EXTENDED_RISK_TITLES)

SEVERITY_EMOJI = {
    "CRITICAL": ":rotating_light:",
    "HIGH": ":warning:",
    "MEDIUM": ":large_yellow_circle:",
}

# Slack answers HTTP 200 with {"ok": false, "error": "..."}; only these are worth retrying.
RETRYABLE_SLACK_ERRORS = frozenset(
    {
        "ratelimited",
        "internal_error",
        "service_unavailable",
        "fatal_error",
        "request_timeout",
    }
)

# Total time budget for one alert (requirement: message delivered within 5 seconds).
DELIVERY_DEADLINE_SECONDS = 5.0
REQUEST_TIMEOUT_SECONDS = 1.5
MAX_ATTEMPTS = 4
BASE_BACKOFF_SECONDS = 0.2
MAX_RETRY_AFTER_SECONDS = 1.0


class SlackTransientError(Exception):
    """Slack could not be reached in time; the outbox event stays pending for redelivery."""


class SlackPermanentError(Exception):
    """Slack rejected the message for a reason retrying cannot fix (bad channel, revoked token)."""


@dataclass(frozen=True)
class SlackAlert:
    alert_type: str
    severity: str
    project_id: uuid.UUID
    summary: str
    details: list[tuple[str, str]]
    requirement_change_id: Optional[str] = None
    run_id: Optional[str] = None


def _normalize_uuid_str(value: Any) -> Optional[str]:
    if not value:
        return None
    try:
        return str(uuid.UUID(str(value).strip()))
    except (ValueError, TypeError, AttributeError):
        return None


def build_alert_from_message(msg: OutboxStreamMessage) -> Optional[SlackAlert]:
    """Map an outbox event to a SlackAlert, or None when the event is not alert-worthy."""
    data = msg.payload.get("data")
    if not isinstance(data, dict):
        data = {}

    raw_project_id = msg.payload.get("project_id") or data.get("project_id")
    if not raw_project_id:
        return None
    try:
        project_id = uuid.UUID(str(raw_project_id))
    except ValueError:
        return None

    if msg.event_type == "deployment.failed":
        details = [
            ("Environment", str(data.get("environment") or "unknown")),
            ("Commit", str(data.get("commit_sha") or "unknown")[:12]),
        ]
        reason = data.get("failure_reason")
        if reason:
            details.append(("Reason", str(reason)[:200]))
        return SlackAlert(
            alert_type=ALERT_DEPLOYMENT_FAILED,
            severity=SEVERITY_BY_ALERT[ALERT_DEPLOYMENT_FAILED],
            project_id=project_id,
            summary="A deployment to production failed.",
            details=details,
        )

    if msg.event_type == "risk.detected":
        risk_type = str(data.get("risk_type") or "")
        severity = str(data.get("severity") or "").upper()
        if risk_type == ALERT_STALE_PR:
            details = [
                (
                    "Pull request",
                    f"#{data.get('external_pr_number', '?')} {data.get('pr_title', '')}".strip(),
                ),
                ("Idle hours", str(data.get("idle_hours", "?"))),
            ]
            return SlackAlert(
                alert_type=ALERT_STALE_PR,
                severity=severity or SEVERITY_BY_ALERT[ALERT_STALE_PR],
                project_id=project_id,
                summary="A pull request has been waiting too long for review.",
                details=details,
            )
        if risk_type == ALERT_INCIDENT_SPIKE:
            details = []
            if data.get("incident_count") is not None:
                details.append(("Incidents", str(data.get("incident_count"))))
            if data.get("window_minutes") is not None:
                details.append(("Window (min)", str(data.get("window_minutes"))))
            return SlackAlert(
                alert_type=ALERT_INCIDENT_SPIKE,
                severity=severity or SEVERITY_BY_ALERT[ALERT_INCIDENT_SPIKE],
                project_id=project_id,
                summary="Multiple production incidents were detected in a short window.",
                details=details,
            )

    if msg.event_type == "verification.failed":
        details: list[tuple[str, str]] = [
            ("Failed stage", str(data.get("failed_stage") or "unknown")),
            ("Commit", str(data.get("commit_sha") or "unknown")[:12]),
        ]
        if data.get("run_id"):
            details.append(("Run ID", str(data["run_id"])))
        if data.get("pull_request_id"):
            details.append(("Pull request", str(data["pull_request_id"])))
        if data.get("mutation_score") is not None:
            try:
                details.append(("Mutation score", f"{float(data['mutation_score']):.2%}"))
            except (TypeError, ValueError):
                details.append(("Mutation score", str(data["mutation_score"])))
        if data.get("failure_code"):
            details.append(("Failure code", str(data["failure_code"])))
        return SlackAlert(
            alert_type=ALERT_VERIFICATION_FAILED,
            severity=str(
                data.get("severity") or SEVERITY_BY_ALERT[ALERT_VERIFICATION_FAILED]
            ).upper(),
            project_id=project_id,
            summary=str(
                data.get("summary") or "Candidate verification failed in ephemeral sandbox."
            ),
            details=details,
            run_id=str(data["run_id"]) if data.get("run_id") else None,
        )
    if msg.event_type == "risk.detected":
        extended = describe_extended_risk(data)
        if extended is not None:
            return SlackAlert(
                alert_type=extended.risk_type,
                severity=extended.severity,
                project_id=project_id,
                summary=extended.summary,
                details=extended.details,
                requirement_change_id=(
                    str(data["requirement_change_id"])
                    if data.get("requirement_change_id")
                    else None
                ),
            )
    return None


def build_dashboard_url(
    project_id: uuid.UUID,
    alert_type: Optional[str] = None,
    *,
    requirement_change_id: Optional[str] = None,
    run_id: Optional[str] = None,
) -> str:
    base = str(getattr(settings, "WEB_BASE_URL", "http://localhost:3000")).rstrip("/")
    norm_type = (alert_type or "").strip().upper()
    if norm_type == ALERT_POSSIBLE_SCOPE_CHANGE:
        change_id = _normalize_uuid_str(requirement_change_id)
        if change_id:
            return f"{base}/scope-creep?project={project_id}&change={change_id}"
        return f"{base}/scope-creep?project={project_id}"
    if norm_type == ALERT_VERIFICATION_FAILED:
        valid_run = _normalize_uuid_str(run_id)
        if valid_run:
            return f"{base}/verification/{valid_run}"
        return f"{base}/verification"
    if norm_type == "WIP_CONGESTION":
        return f"{base}/sprint-wip"
    if norm_type == ALERT_DEPLOYMENT_FAILED:
        return f"{base}/delivery-analytics"
    return f"{base}/risks-alerts"


def build_slack_blocks(
    alert: SlackAlert, project_name: str, dashboard_url: str
) -> list[dict[str, Any]]:
    """Build Block Kit blocks: header, project + severity, details, dashboard button."""
    emoji = SEVERITY_EMOJI.get(alert.severity, ":warning:")
    fields = [
        {"type": "mrkdwn", "text": f"*Project:*\n{project_name}"},
        {"type": "mrkdwn", "text": f"*Severity:*\n{alert.severity}"},
    ]
    for label, value in alert.details:
        fields.append({"type": "mrkdwn", "text": f"*{label}:*\n{value}"})

    # Slack allows at most 10 fields per section.
    alert_title = TITLE_BY_ALERT.get(alert.alert_type, alert.alert_type)
    return [
        {
            "type": "header",
            "text": {
                "type": "plain_text",
                "text": f"{emoji} {alert_title}",
                "emoji": True,
            },
        },
        {"type": "section", "text": {"type": "mrkdwn", "text": alert.summary}},
        {"type": "section", "fields": fields[:10]},
        {
            "type": "actions",
            "elements": [
                {
                    "type": "button",
                    "text": {"type": "plain_text", "text": "Open dashboard"},
                    "url": dashboard_url,
                    "style": "primary",
                }
            ],
        },
    ]


async def post_slack_message(
    *,
    bot_token: str,
    channel: str,
    text: str,
    blocks: Optional[list[dict[str, Any]]] = None,
    client: Optional[httpx.AsyncClient] = None,
    deadline_seconds: float = DELIVERY_DEADLINE_SECONDS,
    max_attempts: int = MAX_ATTEMPTS,
    base_backoff: float = BASE_BACKOFF_SECONDS,
) -> str:
    """POST chat.postMessage with exponential backoff. Returns the Slack message ts."""
    started = time.monotonic()
    body: dict[str, Any] = {"channel": channel, "text": text}
    if blocks:
        body["blocks"] = blocks
    headers = {
        "Authorization": f"Bearer {bot_token}",
        "Content-Type": "application/json; charset=utf-8",
    }

    owns_client = client is None
    http = client or httpx.AsyncClient(timeout=REQUEST_TIMEOUT_SECONDS)
    last_error = "unknown"
    try:
        for attempt in range(max_attempts):
            retry_after = 0.0
            try:
                response = await http.post(
                    SLACK_POST_MESSAGE_URL,
                    json=body,
                    headers=headers,
                    timeout=REQUEST_TIMEOUT_SECONDS,
                )
                if response.status_code == 429:
                    last_error = "http_429"
                    retry_after = min(
                        float(response.headers.get("Retry-After", "1")),
                        MAX_RETRY_AFTER_SECONDS,
                    )
                elif response.status_code >= 500:
                    last_error = f"http_{response.status_code}"
                else:
                    data = response.json()
                    if data.get("ok"):
                        return str(data.get("ts", ""))
                    error_code = str(data.get("error", "unknown_error"))
                    if error_code not in RETRYABLE_SLACK_ERRORS:
                        raise SlackPermanentError(error_code)
                    last_error = error_code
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

    raise SlackTransientError(f"Slack delivery failed after retries: {last_error}")


async def handle_slack_alert(
    session: AsyncSession,
    msg: OutboxStreamMessage,
    *,
    http_client: Optional[httpx.AsyncClient] = None,
) -> str:
    """Outbox handler: post a Block Kit alert to the project's Slack channel.

    Returns a short status string (useful for tests and logs):
    'sent', 'ignored', 'no_channel', 'no_token', 'permanent_failure'.
    """
    alert = build_alert_from_message(msg)
    if alert is None:
        return "ignored"

    project = (
        await session.execute(
            select(Project).where(
                Project.id == alert.project_id,
                Project.tenant_id == msg.tenant_id,
            )
        )
    ).scalar_one_or_none()
    if project is None or not project.slack_channel_id:
        logger.info("slack alert skipped: project %s has no Slack channel", alert.project_id)
        return "no_channel"

    bot_token = await load_provider_credentials(
        session,
        tenant_id=msg.tenant_id,
        provider="slack",
        key="bot_token",
        project_id=alert.project_id,
    )
    if not bot_token:
        logger.warning("slack alert skipped: tenant %s has no Slack bot token", msg.tenant_id)
        return "no_token"

    blocks = build_slack_blocks(
        alert,
        project.name,
        build_dashboard_url(
            alert.project_id,
            alert.alert_type,
            requirement_change_id=alert.requirement_change_id,
            run_id=alert.run_id,
        ),
    )
    alert_title = TITLE_BY_ALERT.get(alert.alert_type, alert.alert_type)
    fallback_text = f"[{alert.severity}] {alert_title} in {project.name}"
    try:
        await post_slack_message(
            bot_token=bot_token,
            channel=project.slack_channel_id,
            text=fallback_text,
            blocks=blocks,
            client=http_client,
        )
    except SlackPermanentError as exc:
        # Retrying cannot help (for example channel_not_found); drop it loudly instead of looping.
        logger.error(
            "slack alert dropped event=%s project=%s reason=%s",
            msg.event_id,
            alert.project_id,
            exc,
        )
        return "permanent_failure"
    return "sent"
