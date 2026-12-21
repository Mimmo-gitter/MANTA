"""TASK-310-1: Firebase Cloud Messaging pushes from outbox events.

Pushes go to every active mobile device of the tenant for:
- failed deployments (`deployment.failed`)
- incident spikes (`risk.detected` with risk_type INCIDENT_SPIKE: 3 incidents / 60 minutes)
- stale PRs idle for more than 48 hours (`risk.detected` with risk_type STALE_PR)

Tokens that Firebase reports as unregistered or invalid are marked `is_active = false`.
"""

import asyncio
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import logging
import os
from typing import Any, Optional
import uuid

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.db.models.models import MobileDevice, Project, User
from app.notifications.risk_alert_catalog import (
    RISK_POSSIBLE_SCOPE_CHANGE,
    describe_extended_risk,
)
from app.notifications.slack_alerts import build_dashboard_url
from app.outbox.consumer import OutboxStreamMessage

logger = logging.getLogger("app.notifications.fcm_push")

FCM_BATCH_SIZE = 500  # Firebase send_each limit per call
STALE_PR_MIN_IDLE_HOURS = float(getattr(settings, "FCM_STALE_PR_MIN_HOURS", 48))

# Firebase error codes that mean "this token will never work again".
DEAD_TOKEN_ERROR_CODES = frozenset({"UNREGISTERED", "SENDER_ID_MISMATCH", "INVALID_ARGUMENT"})


class FcmTransientError(Exception):
    """Firebase was unavailable; the outbox event stays pending for redelivery."""


@dataclass(frozen=True)
class PushNotification:
    title: str
    body: str
    data: dict[str, str]


@dataclass(frozen=True)
class PushResult:
    token: str
    success: bool
    error_code: Optional[str] = None


def build_push_from_message(
    msg: OutboxStreamMessage, project_name: str
) -> Optional[PushNotification]:
    """Return the push content for an outbox event, or None when no push is required."""
    data = msg.payload.get("data")
    if not isinstance(data, dict):
        data = {}
    raw_project_id = msg.payload.get("project_id") or data.get("project_id") or ""
    parsed_project_id: Optional[uuid.UUID] = None
    if raw_project_id:
        try:
            parsed_project_id = uuid.UUID(str(raw_project_id))
        except ValueError:
            parsed_project_id = None
    base_data = {
        "event_type": msg.event_type,
        "event_id": str(msg.event_id),
        "project_id": str(parsed_project_id or raw_project_id or ""),
    }

    if msg.event_type == "deployment.failed":
        env = str(data.get("environment") or "production")
        return PushNotification(
            title=f"Deployment failed: {project_name}",
            body=f"A {env} deployment failed.",
            data={
                **base_data,
                "dashboard_url": (
                    build_dashboard_url(parsed_project_id, "DEPLOYMENT_FAILED")
                    if parsed_project_id
                    else ""
                ),
                "alert_type": "DEPLOYMENT_FAILED",
            },
        )

    if msg.event_type == "risk.detected":
        risk_type = str(data.get("risk_type") or "")
        if risk_type == "INCIDENT_SPIKE":
            count = data.get("incident_count", "3+")
            window = data.get("window_minutes", 60)
            return PushNotification(
                title=f"Incident spike: {project_name}",
                body=f"{count} incidents in the last {window} minutes.",
                data={
                    **base_data,
                    "dashboard_url": (
                        build_dashboard_url(parsed_project_id, "INCIDENT_SPIKE")
                        if parsed_project_id
                        else ""
                    ),
                    "alert_type": "INCIDENT_SPIKE",
                },
            )
        if risk_type == "STALE_PR":
            try:
                idle_hours = float(data.get("idle_hours", 0))
            except (TypeError, ValueError):
                idle_hours = 0.0
            if idle_hours <= STALE_PR_MIN_IDLE_HOURS:
                return None
            pr_number = data.get("external_pr_number", "?")
            return PushNotification(
                title=f"Stale PR: {project_name}",
                body=f"PR #{pr_number} has had no activity for {int(idle_hours)} hours.",
                data={
                    **base_data,
                    "dashboard_url": (
                        build_dashboard_url(parsed_project_id, "STALE_PR")
                        if parsed_project_id
                        else ""
                    ),
                    "alert_type": "STALE_PR",
                    "pull_request_id": str(data.get("pull_request_id", "")),
                },
            )

    if msg.event_type == "verification.failed":
        failed_stage = str(data.get("failed_stage") or "verification")
        commit_sha = str(data.get("commit_sha") or "")
        run_id_str = str(data.get("run_id") or "")
        push_data: dict[str, str] = {
            **base_data,
            "dashboard_url": (
                build_dashboard_url(
                    parsed_project_id,
                    "VERIFICATION_FAILED",
                    run_id=run_id_str or None,
                )
                if parsed_project_id
                else ""
            ),
            "alert_type": "VERIFICATION_FAILED",
            "run_id": run_id_str,
            "failed_stage": failed_stage,
            "commit_sha": commit_sha,
            "verdict": str(data.get("verdict") or "VERIFICATION_FAILED"),
        }
        if data.get("pull_request_id"):
            push_data["pull_request_id"] = str(data["pull_request_id"])
        if data.get("mutation_score") is not None:
            push_data["mutation_score"] = str(data["mutation_score"])
        if data.get("failure_code"):
            push_data["failure_code"] = str(data["failure_code"])
        return PushNotification(
            title=f"Verification failed: {project_name}",
            body=f"Verification failed at stage '{failed_stage}' ({commit_sha[:12] or 'no-sha'}).",
            data=push_data,
        )
    if msg.event_type == "risk.detected" and (
        str(data.get("risk_type") or "") == RISK_POSSIBLE_SCOPE_CHANGE
    ):
        extended = describe_extended_risk(data)
        if extended is not None:
            issue_key = str(data.get("issue_key") or "an issue")
            change_id_str = (
                str(data["requirement_change_id"]) if data.get("requirement_change_id") else None
            )
            scope_data: dict[str, str] = {
                **base_data,
                "dashboard_url": (
                    build_dashboard_url(
                        parsed_project_id,
                        RISK_POSSIBLE_SCOPE_CHANGE,
                        requirement_change_id=change_id_str,
                    )
                    if parsed_project_id
                    else ""
                ),
                "alert_type": RISK_POSSIBLE_SCOPE_CHANGE,
                "issue_key": issue_key,
                "severity": extended.severity,
            }
            if change_id_str:
                scope_data["requirement_change_id"] = change_id_str
            if data.get("reason"):
                scope_data["reason"] = str(data["reason"])[:200]
            return PushNotification(
                title=f"Possible scope change: {project_name}",
                body=f"Acceptance criteria of {issue_key} changed ({extended.severity}).",
                data=scope_data,
            )
    return None


def _load_service_account_info() -> Optional[dict[str, Any]]:
    """FCM_CREDENTIALS_JSON may hold the JSON itself or a path to the JSON file."""
    raw = (getattr(settings, "FCM_CREDENTIALS_JSON", None) or "").strip()
    if not raw:
        return None
    if raw.startswith("{"):
        return json.loads(raw)
    if os.path.exists(raw):
        with open(raw, encoding="utf-8") as handle:
            return json.load(handle)
    return None


_firebase_ready = False


def ensure_firebase_app() -> bool:
    """Initialise the Firebase Admin SDK once. Returns False when credentials are missing."""
    global _firebase_ready
    if _firebase_ready:
        return True
    import firebase_admin
    from firebase_admin import credentials

    info = _load_service_account_info()
    if info is None:
        return False
    try:
        firebase_admin.get_app()
    except ValueError:
        options = {}
        project_id = getattr(settings, "FCM_PROJECT_ID", None)
        if project_id:
            options["projectId"] = project_id
        firebase_admin.initialize_app(credentials.Certificate(info), options or None)
    _firebase_ready = True
    return True


def classify_fcm_exception(exc: Optional[Exception]) -> Optional[str]:
    """Return a stable error code for a Firebase send exception (None means success)."""
    if exc is None:
        return None
    code = getattr(exc, "code", None)
    name = type(exc).__name__
    if name == "UnregisteredError" or code == "NOT_FOUND":
        return "UNREGISTERED"
    if name == "SenderIdMismatchError":
        return "SENDER_ID_MISMATCH"
    if name == "InvalidArgumentError" or code == "INVALID_ARGUMENT":
        return "INVALID_ARGUMENT"
    return str(code or name).upper()


def _send_each_blocking(tokens: list[str], push: PushNotification) -> list[PushResult]:
    from firebase_admin import messaging

    messages = []
    for token in tokens:
        messages.append(
            messaging.Message(
                token=token,
                notification=messaging.Notification(title=push.title, body=push.body),
                data=push.data,
            )
        )
    batch = messaging.send_each(messages)
    results: list[PushResult] = []
    for token, response in zip(tokens, batch.responses):
        if response.success:
            results.append(PushResult(token=token, success=True))
        else:
            results.append(
                PushResult(
                    token=token,
                    success=False,
                    error_code=classify_fcm_exception(response.exception),
                )
            )
    return results


async def send_push_to_tokens(tokens: list[str], push: PushNotification) -> list[PushResult]:
    """Send a push to many device tokens (batched, off the event loop)."""
    results: list[PushResult] = []
    for start in range(0, len(tokens), FCM_BATCH_SIZE):
        chunk = tokens[start : start + FCM_BATCH_SIZE]
        results.extend(await asyncio.to_thread(_send_each_blocking, chunk, push))
    return results


async def deactivate_dead_tokens(
    session: AsyncSession, tenant_id: uuid.UUID, results: list[PushResult]
) -> int:
    """Mark devices whose tokens Firebase rejected as permanently invalid."""
    dead_tokens = []
    for result in results:
        if not result.success and result.error_code in DEAD_TOKEN_ERROR_CODES:
            dead_tokens.append(result.token)
    if not dead_tokens:
        return 0
    stmt = (
        update(MobileDevice)
        .where(MobileDevice.tenant_id == tenant_id, MobileDevice.fcm_token.in_(dead_tokens))
        .values(is_active=False, updated_at=datetime.now(timezone.utc))
    )
    outcome = await session.execute(stmt)
    return int(outcome.rowcount or 0)


async def list_active_device_tokens(session: AsyncSession, tenant_id: uuid.UUID) -> list[str]:
    """Distinct FCM tokens of active devices that belong to active users of the tenant."""
    stmt = (
        select(MobileDevice.fcm_token)
        .join(User, User.id == MobileDevice.user_id)
        .where(
            MobileDevice.tenant_id == tenant_id,
            MobileDevice.is_active.is_(True),
            User.is_active.is_(True),
            User.deleted_at.is_(None),
        )
    )
    tokens: list[str] = []
    for token in (await session.execute(stmt)).scalars().all():
        if token not in tokens:
            tokens.append(token)
    return tokens


async def handle_fcm_push(session: AsyncSession, msg: OutboxStreamMessage) -> str:
    """Outbox handler: push to all active tenant devices.

    Returns 'sent', 'ignored', 'no_devices' or 'no_credentials'.
    """
    if msg.event_type not in ("deployment.failed", "risk.detected", "verification.failed"):
        return "ignored"

    raw_project_id = msg.payload.get("project_id") or (msg.payload.get("data") or {}).get(
        "project_id"
    )
    project_name = "your project"
    if raw_project_id:
        try:
            project_uuid = uuid.UUID(str(raw_project_id))
        except ValueError:
            project_uuid = None
        if project_uuid is not None:
            project = (
                await session.execute(
                    select(Project).where(
                        Project.id == project_uuid,
                        Project.tenant_id == msg.tenant_id,
                    )
                )
            ).scalar_one_or_none()
            if project is not None:
                project_name = project.name

    push = build_push_from_message(msg, project_name)
    if push is None:
        return "ignored"

    if not ensure_firebase_app():
        logger.warning("FCM push skipped: Firebase credentials are not configured")
        return "no_credentials"

    tokens = await list_active_device_tokens(session, msg.tenant_id)
    if not tokens:
        return "no_devices"

    results = await send_push_to_tokens(tokens, push)
    deactivated = await deactivate_dead_tokens(session, msg.tenant_id, results)

    transient_failures = [
        r for r in results if not r.success and r.error_code not in DEAD_TOKEN_ERROR_CODES
    ]
    logger.info(
        "fcm push event=%s sent=%d dead_tokens=%d transient_failures=%d",
        msg.event_id,
        sum(1 for r in results if r.success),
        deactivated,
        len(transient_failures),
    )
    if transient_failures and not any(r.success for r in results):
        # Everything failed for a retryable reason (for example UNAVAILABLE): redeliver later.
        raise FcmTransientError(f"FCM unavailable for event {msg.event_id}")
    return "sent"
