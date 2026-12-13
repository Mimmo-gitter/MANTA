"""Single outbox handler that fans an event out to Slack and FCM.

`processed_outbox_events` is keyed by event_id only, so Slack and FCM must share ONE
OutboxStreamConsumer. To keep a retry from re-sending a channel that already succeeded,
each channel stores a short-lived `notif:sent:{channel}:{event_id}` marker in Redis.
"""

import logging
from typing import Any, Optional

from sqlalchemy.ext.asyncio import AsyncSession

from app.notifications.discord_alerts import handle_discord_alert
from app.notifications.fcm_push import handle_fcm_push
from app.notifications.slack_alerts import handle_slack_alert
from app.outbox.consumer import OutboxStreamMessage
from app.outbox.relay import get_redis

logger = logging.getLogger("app.notifications.dispatcher")

SENT_MARKER_TTL_SECONDS = 86_400


def _marker_key(channel: str, msg: OutboxStreamMessage) -> str:
    return f"notif:sent:{channel}:{msg.event_id}"


async def _already_sent(redis_client: Any, channel: str, msg: OutboxStreamMessage) -> bool:
    try:
        return bool(await redis_client.exists(_marker_key(channel, msg)))
    except Exception:
        return False


async def _mark_sent(redis_client: Any, channel: str, msg: OutboxStreamMessage) -> None:
    try:
        await redis_client.set(_marker_key(channel, msg), "1", ex=SENT_MARKER_TTL_SECONDS)
    except Exception as exc:
        logger.warning("could not store sent marker for %s: %s", channel, exc)


async def dispatch_notifications(
    session: AsyncSession,
    msg: OutboxStreamMessage,
    *,
    redis_client: Optional[Any] = None,
) -> dict[str, str]:
    """Run Slack and FCM for one event. Raises after both ran if a channel had a transient error."""
    redis = redis_client or get_redis()
    outcomes: dict[str, str] = {}
    first_error: Optional[Exception] = None

    channels = (
        ("slack", handle_slack_alert),
        ("fcm", handle_fcm_push),
        ("discord", handle_discord_alert),
    )
    for name, handler in channels:
        if await _already_sent(redis, name, msg):
            outcomes[name] = "already_sent"
            continue
        try:
            outcome = await handler(session, msg)
        except Exception as exc:
            logger.warning(
                "notification channel %s failed for event %s: %s",
                name,
                msg.event_id,
                exc,
            )
            outcomes[name] = "error"
            if first_error is None:
                first_error = exc
            continue
        outcomes[name] = outcome
        if outcome == "sent":
            await _mark_sent(redis, name, msg)

    if first_error is not None:
        raise first_error
    return outcomes
