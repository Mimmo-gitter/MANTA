"""TASK-309-1 / TASK-310-1: long-running consumer that sends Slack and FCM notifications.

Run: `python -m workers.notification_consumer`

Reads every `tenant_stream:{tenant_id}` stream through one `OutboxStreamConsumer`
(two-tier dedup), so a redelivered outbox event is never notified twice.
Entries that failed transiently stay pending and are retried by `drain_pending`.
"""

import asyncio
import logging
import os
from pathlib import Path
import signal
import time
from typing import Any, Optional

from app.db.session import async_engine
from app.notifications.dispatcher import dispatch_notifications
from app.outbox.consumer import OutboxStreamConsumer
from app.outbox.relay import STREAM_KEY_PREFIX, get_redis

logger = logging.getLogger("workers.notification_consumer")

GROUP_NAME = "notification-consumers"
HEARTBEAT_FILE = Path(
    os.getenv(
        "NOTIFICATION_CONSUMER_HEARTBEAT_FILE", "/tmp/notification_consumer.heartbeat"
    )
)
POLL_INTERVAL_SECONDS = float(os.getenv("NOTIFICATION_POLL_INTERVAL_SECONDS", "0.5"))
PENDING_RETRY_EVERY_LOOPS = 20


def write_heartbeat() -> None:
    try:
        HEARTBEAT_FILE.write_text(str(time.time()), encoding="utf-8")
    except OSError as exc:
        logger.warning("could not write heartbeat: %s", exc)


async def discover_stream_keys(client: Any) -> list[str]:
    keys: list[str] = []
    async for raw_key in client.scan_iter(match=f"{STREAM_KEY_PREFIX}:*", count=200):
        keys.append(
            raw_key.decode("utf-8") if isinstance(raw_key, bytes) else str(raw_key)
        )
    return keys


async def drain_pending(
    consumer: OutboxStreamConsumer, client: Any, stream_keys: list[str]
) -> int:
    """Re-process entries this consumer read earlier but never acknowledged (failed deliveries)."""
    handled = 0
    for stream_key in stream_keys:
        await consumer.ensure_consumer_group(stream_key, redis_client=client)
        batches = await client.xreadgroup(
            groupname=consumer.group_name,
            consumername=consumer.consumer_name,
            streams={stream_key: "0"},
            count=50,
        )
        for raw_stream_key, entries in batches or []:
            for entry_id, raw_fields in entries:
                if not raw_fields:  # already deleted from the stream
                    await client.xack(stream_key, consumer.group_name, entry_id)
                    continue
                try:
                    await consumer.process_message(
                        raw_stream_key,
                        entry_id,
                        raw_fields,
                        dispatch_notifications,
                        redis_client=client,
                    )
                    handled += 1
                except Exception as exc:
                    logger.warning("pending retry failed entry=%s: %s", entry_id, exc)
    return handled


async def run_once(consumer: OutboxStreamConsumer, client: Any) -> int:
    stream_keys = await discover_stream_keys(client)
    if not stream_keys:
        return 0
    processed = 0
    for stream_key in stream_keys:
        try:
            results = await consumer.consume_stream_once(
                stream_key, dispatch_notifications, count=50, redis_client=client
            )
            processed += len(results)
        except Exception as exc:
            # The failed entry stays pending (never XACKed) and is retried by drain_pending.
            logger.warning("stream %s processing error: %s", stream_key, exc)
    return processed


async def run_forever(stop_event: Optional[asyncio.Event] = None) -> None:
    stop = stop_event or asyncio.Event()
    client = get_redis()
    consumer = OutboxStreamConsumer(
        redis_client=client, group_name=GROUP_NAME, consumer_name="notifier-1"
    )
    loops = 0
    while not stop.is_set():
        write_heartbeat()
        try:
            await run_once(consumer, client)
            loops += 1
            if loops % PENDING_RETRY_EVERY_LOOPS == 0:
                await drain_pending(
                    consumer, client, await discover_stream_keys(client)
                )
        except Exception as exc:
            logger.error("notification loop error: %s", exc)
        try:
            await asyncio.wait_for(stop.wait(), timeout=POLL_INTERVAL_SECONDS)
        except asyncio.TimeoutError:
            pass


async def main() -> None:
    logging.basicConfig(
        level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s"
    )
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop.set)
        except (NotImplementedError, ValueError):
            signal.signal(sig, lambda _s, _f: stop.set())
    try:
        await run_forever(stop)
    finally:
        await async_engine.dispose()


if __name__ == "__main__":
    asyncio.run(main())
