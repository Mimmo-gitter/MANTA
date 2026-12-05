"""Applies the small edits TASK-309/310/312/314-2 need in existing files.

Run once from the backend folder:  python apply_task_patches.py
Safe to run twice: every edit checks whether it was already applied.
"""

from pathlib import Path
import sys

EDITS = []


def add_edit(file_name, marker, anchor, new_text, where="before"):
    EDITS.append((file_name, marker, anchor, new_text, where))


# 1. main.py: register the two new routers
add_edit(
    "app/main.py",
    "pull_requests_router",
    "from app.projects import projects_router\n",
    "from app.adr.extraction_router import router as adr_extraction_router\n"
    "from app.pull_requests import pull_requests_router\n",
    "before",
)
add_edit(
    "app/main.py",
    "app.include_router(pull_requests_router)",
    "app.include_router(adr_router)\n",
    "app.include_router(adr_extraction_router)\napp.include_router(pull_requests_router)\n",
    "after",
)

# 2. worker.py: route adr.extract jobs
add_edit(
    "workers/worker.py",
    'job_type == "adr.extract"',
    '        if job_type == "scip.index":\n',
    '        if job_type == "adr.extract":\n'
    "            from app.adr.extraction import process_adr_extract_job\n\n"
    "            return await process_adr_extract_job(parsed_payload)\n\n",
    "before",
)

# 3. git_processor.py: push webhook triggers ADR extraction
add_edit(
    "app/webhooks/git_processor.py",
    "push_touches_adr_files",
    "    # Identify matching open PR on the same branch if available\n",
    "    # TASK-314-2: a push that adds/changes docs/adr/*.md triggers ADR extraction\n"
    "    from app.adr.extraction import enqueue_adr_extract_best_effort, push_touches_adr_files\n\n"
    "    if push_touches_adr_files(payload):\n"
    "        await enqueue_adr_extract_best_effort(\n"
    '            tenant_id=tenant_id, repository_id=repository_id, trigger="push"\n'
    "        )\n\n",
    "before",
)

# 4. docker-compose.yml: notification consumer service
COMPOSE_SERVICE = """  notification-consumer:
    build:
      context: .
      dockerfile: Dockerfile
    container_name: manta_notification_consumer
    command: ["python", "-m", "workers.notification_consumer"]
    environment:
      - DATABASE_URL=${DATABASE_URL:-postgresql+asyncpg://eng_app_user:eng_app_pass_change_in_prod@pgbouncer:5432/manta_db}
      - REDIS_URL=${REDIS_URL:-redis://valkey:6379/0}
      - LOG_LEVEL=${LOG_LEVEL:-INFO}
      - WEB_BASE_URL=${WEB_BASE_URL:-http://localhost:3000}
      - FCM_PROJECT_ID=${FCM_PROJECT_ID:-}
      - FCM_CREDENTIALS_JSON=${FCM_CREDENTIALS_JSON:-}
      - NOTIFICATION_CONSUMER_HEARTBEAT_FILE=/tmp/notification_consumer.heartbeat
      - OTEL_ENABLED=${OTEL_ENABLED:-true}
      - OTEL_SERVICE_NAME=manta-notification-consumer
      - OTEL_EXPORTER_OTLP_ENDPOINT=${OTEL_EXPORTER_OTLP_ENDPOINT:-http://jaeger:4317}
      - OTEL_EXPORTER_OTLP_INSECURE=${OTEL_EXPORTER_OTLP_INSECURE:-true}
    networks:
      - manta_net
    depends_on:
      db-init:
        condition: service_completed_successfully
      pgbouncer:
        condition: service_healthy
      valkey:
        condition: service_healthy
    restart: unless-stopped
    stop_signal: SIGTERM
    stop_grace_period: 15s

"""
add_edit(
    "docker-compose.yml",
    "notification-consumer:",
    "  # 4e. Jaeger All-in-One Collector & UI (TASK-302-2 / US-49)\n",
    COMPOSE_SERVICE,
    "before",
)


def main() -> int:
    root = Path(__file__).resolve().parent
    failed = False
    for file_name, marker, anchor, new_text, where in EDITS:
        path = root / file_name
        text = path.read_text(encoding="utf-8")
        if marker in text:
            print(f"[skip] {file_name}: already applied ({marker[:40]})")
            continue
        if text.count(anchor) != 1:
            print(
                f"[FAIL] {file_name}: anchor found {text.count(anchor)} times: {anchor.strip()[:60]}"
            )
            failed = True
            continue
        if where == "before":
            text = text.replace(anchor, new_text + anchor)
        else:
            text = text.replace(anchor, anchor + new_text)
        path.write_text(text, encoding="utf-8")
        print(f"[ok]   {file_name}: {marker[:40]}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
