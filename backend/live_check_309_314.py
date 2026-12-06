"""Live check for TASK-309-1 (Slack path) and TASK-314-2 (ADR storage) inside the manta_app container.

Usage:  python live_check_309_314.py <tenant_uuid>
Optional: set SLACK_BOT_TOKEN to a real bot token and SLACK_CHANNEL_ID to a real channel
to see a real Slack message. Everything this script creates is removed at the end.
"""

import asyncio
import os
import sys
import uuid

from sqlalchemy import delete, func, select

from app.adr.extraction import store_extracted_adrs
from app.db.models.models import ADRSource, AnonymizedADR, Integration, Project, Repository
from app.db.session import get_tenant_db_context
from app.integrations.service import save_or_update_integration
from app.notifications.slack_alerts import SlackTransientError, handle_slack_alert
from app.outbox.consumer import OutboxStreamMessage

DEMO_REPO_NAME = "livecheck/adr-demo"
FAKE_ACCOUNT = "T_LIVECHECK"


def line(title: str) -> None:
    print("\n=== " + title + " ===")


async def check_slack(tenant_id: uuid.UUID, project_id: uuid.UUID) -> None:
    line("TASK-309-1: Slack alert path")
    token = os.getenv("SLACK_BOT_TOKEN", "xoxb-0000000000-fake-livecheck-token")
    channel = os.getenv("SLACK_CHANNEL_ID", "C0123456789")
    using_real = "SLACK_BOT_TOKEN" in os.environ

    await save_or_update_integration(
        tenant_id=tenant_id,
        provider="slack",
        external_account_id=FAKE_ACCOUNT,
        raw_webhook_secret="livecheck-secret",
        api_credentials={"bot_token": token},
        base_url="https://slack.com",
    )
    async with get_tenant_db_context(tenant_id) as db:
        project = (await db.execute(select(Project).where(Project.id == project_id))).scalar_one()
        old_channel = project.slack_channel_id
        project.slack_channel_id = channel

    event_id = uuid.uuid4()
    msg = OutboxStreamMessage(
        stream_key=f"tenant_stream:{tenant_id}",
        stream_entry_id="1-1",
        event_id=event_id,
        tenant_id=tenant_id,
        event_type="deployment.failed",
        payload={
            "event_id": str(event_id),
            "event_type": "deployment.failed",
            "tenant_id": str(tenant_id),
            "project_id": str(project_id),
            "data": {"environment": "production", "commit_sha": "abcdef1234567890"},
        },
        occurred_at="2026-12-03T10:00:00+00:00",
    )
    try:
        async with get_tenant_db_context(tenant_id) as db:
            outcome = await handle_slack_alert(db, msg)
        print("handler outcome:", outcome)
        if using_real:
            print("expected 'sent' -> check your Slack channel for the Block Kit message")
        else:
            print("expected 'permanent_failure' (Slack says invalid_auth for the fake token):")
            print(
                "  this proves project -> channel -> encrypted token -> HTTPS call to Slack works"
            )
    except SlackTransientError as exc:
        print("transient error:", exc)
        print("  the HTTPS call was attempted; this container just cannot reach slack.com")
    finally:
        async with get_tenant_db_context(tenant_id) as db:
            project = (
                await db.execute(select(Project).where(Project.id == project_id))
            ).scalar_one()
            project.slack_channel_id = old_channel
            await db.execute(
                delete(Integration).where(
                    Integration.tenant_id == tenant_id,
                    Integration.provider == "slack",
                    Integration.external_account_id == FAKE_ACCOUNT,
                )
            )
        print("cleanup: slack integration removed, project channel restored")


async def count_adr_rows(tenant_id: uuid.UUID, repo_id: uuid.UUID) -> tuple[int, int]:
    async with get_tenant_db_context(tenant_id) as db:
        sources = (
            await db.execute(
                select(func.count())
                .select_from(ADRSource)
                .where(ADRSource.repository_id == repo_id)
            )
        ).scalar_one()
        drafts = (
            await db.execute(
                select(func.count())
                .select_from(AnonymizedADR)
                .where(
                    AnonymizedADR.source_repository_id == repo_id, AnonymizedADR.status == "draft"
                )
            )
        ).scalar_one()
    return sources, drafts


async def check_adr(tenant_id: uuid.UUID, project_id: uuid.UUID) -> None:
    line("TASK-314-2: ADR storage + idempotency")
    async with get_tenant_db_context(tenant_id) as db:
        repo = Repository(
            tenant_id=tenant_id,
            project_id=project_id,
            external_repo_id=987654321,
            full_name=DEMO_REPO_NAME,
            default_branch="main",
        )
        db.add(repo)
        await db.flush()
        repo_id = repo.id

    files_v1 = [
        ("docs/adr/0001-use-postgres.md", "# Use PostgreSQL\n\nSecret detail: customer Acme."),
        ("docs/adr/0002-use-valkey.md", "# Use Valkey\n\nCache decision."),
    ]
    files_v2 = [
        files_v1[0],
        ("docs/adr/0002-use-valkey.md", "# Use Valkey\n\nCache decision, UPDATED."),
    ]

    try:
        for label, files, sha in (
            ("run 1 (new files)", files_v1, "a" * 40),
            ("run 2 (same files)", files_v1, "a" * 40),
            ("run 3 (one file changed)", files_v2, "b" * 40),
        ):
            async with get_tenant_db_context(tenant_id) as db:
                repo = (
                    await db.execute(select(Repository).where(Repository.id == repo_id))
                ).scalar_one()
                stats = await store_extracted_adrs(
                    db, tenant_id=tenant_id, repository=repo, commit_sha=sha, files=files
                )
            sources, drafts = await count_adr_rows(tenant_id, repo_id)
            print(f"{label}: {stats}  -> adr_sources={sources}, draft ADRs={drafts}")

        async with get_tenant_db_context(tenant_id) as db:
            titles = (
                (
                    await db.execute(
                        select(AnonymizedADR.title).where(
                            AnonymizedADR.source_repository_id == repo_id
                        )
                    )
                )
                .scalars()
                .all()
            )
        print("draft titles:", list(titles))
        leaked = [t for t in titles if "Acme" in t or "PostgreSQL" in t]
        print("raw text leaked into anonymized_adrs:", bool(leaked))
        print(
            "expected: run1 created=2, run2 unchanged=2, run3 updated=1, 2 sources, 2 drafts, no leak"
        )
    finally:
        async with get_tenant_db_context(tenant_id) as db:
            await db.execute(
                delete(AnonymizedADR).where(AnonymizedADR.source_repository_id == repo_id)
            )
            await db.execute(delete(ADRSource).where(ADRSource.repository_id == repo_id))
            await db.execute(delete(Repository).where(Repository.id == repo_id))
        print("cleanup: demo repository, sources and drafts removed")


async def main() -> None:
    tenant_id = uuid.UUID(sys.argv[1])
    async with get_tenant_db_context(tenant_id) as db:
        project_id = (
            (
                await db.execute(
                    select(Project.id)
                    .where(Project.tenant_id == tenant_id)
                    .order_by(Project.created_at)
                )
            )
            .scalars()
            .first()
        )
    if project_id is None:
        print("This tenant has no projects; create one first.")
        return
    print("tenant:", tenant_id, "project:", project_id)
    await check_slack(tenant_id, project_id)
    await check_adr(tenant_id, project_id)


asyncio.run(main())
