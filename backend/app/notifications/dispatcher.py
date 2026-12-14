"""Single outbox handler that fans an event out in parallel to Slack, FCM, and Discord.

`processed_outbox_events` is keyed by event_id only, so Slack, FCM, and Discord share ONE
OutboxStreamConsumer. To keep a retry from re-sending a channel that already succeeded,
each channel stores a short-lived `notif:sent:{channel}:{event_id}` marker in Redis.
"""

import asyncio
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


class _SessionLockProxy:
    """Serialize async DB operations on a shared AsyncSession across concurrent tasks."""

    def __init__(self, session: Any) -> None:
        self._session = session
        self._lock = asyncio.Lock()

    async def execute(self, *args: Any, **kwargs: Any) -> Any:
        async with self._lock:
            return await self._session.execute(*args, **kwargs)

    async def flush(self, *args: Any, **kwargs: Any) -> Any:
        async with self._lock:
            return await self._session.flush(*args, **kwargs)

    async def get(self, *args: Any, **kwargs: Any) -> Any:
        async with self._lock:
            return await self._session.get(*args, **kwargs)

    async def scalar(self, *args: Any, **kwargs: Any) -> Any:
        async with self._lock:
            return await self._session.scalar(*args, **kwargs)

    async def scalars(self, *args: Any, **kwargs: Any) -> Any:
        async with self._lock:
            return await self._session.scalars(*args, **kwargs)

    async def commit(self, *args: Any, **kwargs: Any) -> Any:
        async with self._lock:
            return await self._session.commit(*args, **kwargs)

    async def rollback(self, *args: Any, **kwargs: Any) -> Any:
        async with self._lock:
            return await self._session.rollback(*args, **kwargs)

    async def refresh(self, *args: Any, **kwargs: Any) -> Any:
        async with self._lock:
            return await self._session.refresh(*args, **kwargs)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._session, name)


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
    """Fan out Slack, FCM, and Discord in parallel; raise after all run on transient errors."""
    redis = redis_client or get_redis()
    locked_session: Any = _SessionLockProxy(session) if session is not None else None

    channels = (
        ("slack", handle_slack_alert),
        ("fcm", handle_fcm_push),
        ("discord", handle_discord_alert),
    )

    async def _run_channel(name: str, handler: Any) -> tuple[str, str, Optional[Exception]]:
        if await _already_sent(redis, name, msg):
            return name, "already_sent", None
        try:
            outcome = await handler(locked_session, msg)
        except Exception as exc:
            logger.warning(
                "notification channel %s failed for event %s: %s",
                name,
                msg.event_id,
                exc,
            )
            return name, "error", exc
        if outcome == "sent":
            await _mark_sent(redis, name, msg)
        return name, outcome, None

    results = await asyncio.gather(*(_run_channel(name, handler) for name, handler in channels))

    outcomes: dict[str, str] = {}
    first_error: Optional[Exception] = None
    for name, outcome, exc in results:
        outcomes[name] = outcome
        if exc is not None and first_error is None:
            first_error = exc

    if first_error is not None:
        raise first_error
    return outcomes
