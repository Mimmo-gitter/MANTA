"""TASK-403-1 (US-50): periodic GitHub and Jira reconciliation (missed webhook backfill).

For every active tenant the job:
1. lists recent GitHub pull requests and Jira issues through the provider REST APIs,
2. compares them with the local `pull_requests` / `issues` tables (missing records & PR state drift),
3. restores every missing or drifted record through the SAME ingest code the webhooks use
   (either inline inside a DB savepoint or via idempotent `reconciliation.backfill` queue jobs),
4. logs every repair (`RECONCILIATION_REPAIR ...`) and returns a structured summary.

Provider outages are retried with exponential backoff (see providers.py). A provider that is
still down after all retries is reported as `outage` and retried by the next 6-hour run.
"""

import asyncio
import logging
import os
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any

import httpx
from sqlalchemy import select

from app.config import settings
from app.db.models.models import Integration, Issue, Project, PullRequest, Repository
from app.db.session import get_tenant_db_context
from app.git.webhook_handler import handle_pull_request
from app.integrations.credentials import (
    decrypt_integration_credentials,
    load_provider_credentials,
)
from app.jira.webhook_handler import handle_jira_event
from app.observability.tracing import inject_trace_carrier
from app.reconciliation.providers import (
    ProviderOutageError,
    ProviderRequestError,
    fetch_github_pull_requests,
    fetch_jira_issues,
)

logger = logging.getLogger("app.reconciliation")

LOOKBACK_DAYS = int(
    os.getenv("RECONCILE_LOOKBACK_DAYS", str(settings.RECONCILIATION_LOOKBACK_DAYS))
)
MAX_ATTEMPTS = int(os.getenv("RECONCILE_MAX_ATTEMPTS", str(settings.RECONCILIATION_MAX_ATTEMPTS)))

RECONCILIATION_BACKFILL_JOB_TYPE = "reconciliation.backfill"
_RECONCILIATION_BACKFILL_NAMESPACE = uuid.UUID("7f31c6a0-3c47-4a7a-9c56-9a3f1d7b2b55")


@dataclass
class ReconciliationResult:
    tenant_id: uuid.UUID | None = None
    prs_checked: int = 0
    prs_missing: int = 0
    prs_drifted: int = 0
    prs_restored: int = 0
    prs_enqueued: int = 0
    issues_checked: int = 0
    issues_missing: int = 0
    issues_restored: int = 0
    issues_enqueued: int = 0
    outages: list[str] = field(default_factory=list)
    errors: list[str] = field(default_factory=list)
    skipped: list[str] = field(default_factory=list)
    repairs: list[str] = field(default_factory=list)

    def merge(self, other: "ReconciliationResult") -> None:
        self.prs_checked += other.prs_checked
        self.prs_missing += other.prs_missing
        self.prs_drifted += other.prs_drifted
        self.prs_restored += other.prs_restored
        self.prs_enqueued += other.prs_enqueued
        self.issues_checked += other.issues_checked
        self.issues_missing += other.issues_missing
        self.issues_restored += other.issues_restored
        self.issues_enqueued += other.issues_enqueued
        self.outages.extend(other.outages)
        self.errors.extend(other.errors)
        self.skipped.extend(other.skipped)
        self.repairs.extend(other.repairs)

    def to_dict(self) -> dict[str, Any]:
        return {
            "tenant_id": str(self.tenant_id) if self.tenant_id else None,
            "prs_checked": self.prs_checked,
            "prs_missing": self.prs_missing,
            "prs_drifted": self.prs_drifted,
            "prs_restored": self.prs_restored,
            "prs_enqueued": self.prs_enqueued,
            "issues_checked": self.issues_checked,
            "issues_missing": self.issues_missing,
            "issues_restored": self.issues_restored,
            "issues_enqueued": self.issues_enqueued,
            "outages": self.outages,
            "errors": self.errors,
            "skipped": self.skipped,
            "repairs": self.repairs,
        }


# ----------------------------------------------------------------- pure diff helpers


def _remote_pr_canonical_state(pr: dict[str, Any]) -> str:
    if pr.get("merged_at") or pr.get("merged"):
        return "MERGED"
    if str(pr.get("state") or "").lower() == "closed":
        return "CLOSED"
    return "OPEN"


def find_missing_pull_requests(
    remote_prs: list[dict[str, Any]], local_pr_numbers: set[int]
) -> list[dict[str, Any]]:
    """Remote PRs that do not exist locally (a missed `opened` webhook)."""
    missing: list[dict[str, Any]] = []
    for pr in remote_prs:
        number = pr.get("number")
        if isinstance(number, int) and number not in local_pr_numbers:
            missing.append(pr)
    return missing


def find_drifted_pull_requests(
    remote_prs: list[dict[str, Any]], local_pr_states: dict[int, str]
) -> list[dict[str, Any]]:
    """Existing local PRs whose state lagged behind GitHub (missed `closed`/`merged`/`reopened`)."""
    drifted: list[dict[str, Any]] = []
    for pr in remote_prs:
        number = pr.get("number")
        if not isinstance(number, int) or number not in local_pr_states:
            continue
        local_state = (local_pr_states[number] or "").strip().upper()
        if local_state == "MERGED":
            continue  # MERGED is terminal in MANTA
        remote_state = _remote_pr_canonical_state(pr)
        if remote_state != local_state:
            drifted.append(pr)
    return drifted


def find_missing_issues(
    remote_issues: list[dict[str, Any]], local_issue_keys: set[str]
) -> list[dict[str, Any]]:
    """Remote Jira issues that do not exist locally (a missed `issue_created` webhook)."""
    missing: list[dict[str, Any]] = []
    for issue in remote_issues:
        key = str(issue.get("key") or "").strip()
        if key and key not in local_issue_keys:
            missing.append(issue)
    return missing


def build_github_backfill_payload(
    pr: dict[str, Any],
    *,
    repo_external_id: int,
    repo_full_name: str,
    local_state: str | None = None,
) -> dict[str, Any]:
    """Webhook-shaped payload that rebuilds or synchronizes a PR in its CURRENT state in one step.

    - Open PR (missing locally or previously OPEN) -> `opened`
    - Open PR that was previously CLOSED locally -> `reopened`
    - Closed/merged PR -> `closed` (merged flag from `merged_at` / `merged`)
    """
    pr_copy = dict(pr)
    is_closed = str(pr.get("state") or "").lower() == "closed"
    if is_closed:
        pr_copy["merged"] = bool(pr.get("merged_at") or pr.get("merged"))
        action = "closed"
    elif local_state and local_state.strip().upper() == "CLOSED":
        action = "reopened"
    else:
        action = "opened"
    return {
        "action": action,
        "number": pr.get("number"),
        "pull_request": pr_copy,
        "repository": {"id": repo_external_id, "full_name": repo_full_name},
    }


def make_event(
    event_type: str,
    payload: dict[str, Any],
    integration_id: uuid.UUID | None,
    received_at: datetime,
) -> SimpleNamespace:
    """Minimal stand-in for a staged WebhookEvent: the handlers only read these attributes."""
    return SimpleNamespace(
        id=None,
        event_type=event_type,
        payload=payload,
        integration_id=integration_id,
        received_at=received_at,
    )


def build_jira_backfill_payload(issue: dict[str, Any]) -> dict[str, Any]:
    return {"webhookEvent": "jira:issue_created", "issue": issue}


def build_backfill_job_id(
    tenant_id: uuid.UUID, provider: str, entity: str, state_hint: str = ""
) -> str:
    """Deterministic UUIDv5 for idempotent `reconciliation.backfill` queue jobs."""
    return str(
        uuid.uuid5(
            _RECONCILIATION_BACKFILL_NAMESPACE,
            f"{tenant_id}:{provider}:{entity}:{state_hint}",
        )
    )


def log_repair(
    result: ReconciliationResult,
    *,
    provider: str,
    tenant_id: uuid.UUID,
    entity: str,
    outcome: str,
) -> None:
    """Every repair leaves an auditable log line and an entry in the job result."""
    message = (
        f"RECONCILIATION_REPAIR provider={provider} tenant={tenant_id} "
        f"entity={entity} outcome={outcome}"
    )
    logger.warning(
        message,
        extra={
            "event": "reconciliation_repair",
            "provider": provider,
            "tenant_id": str(tenant_id),
            "entity": entity,
            "outcome": outcome,
        },
    )
    result.repairs.append(f"{provider}:{entity}:{outcome}")


# ----------------------------------------------------------------- queue & inline backfill


async def enqueue_backfill_job(
    redis_client: Any,
    *,
    tenant_id: uuid.UUID,
    provider: str,
    event_type: str,
    payload: dict[str, Any],
    entity: str,
    integration_id: uuid.UUID | None = None,
    state_hint: str = "",
) -> str:
    """Enqueue an idempotent `reconciliation.backfill` job into Valkey/Redis."""
    from workers.worker import enqueue_job, serialize_job_payload

    job_id = build_backfill_job_id(tenant_id, provider, entity, state_hint)
    carrier = inject_trace_carrier()
    envelope = serialize_job_payload(
        job_id=job_id,
        tenant_id=str(tenant_id),
        priority="default",
        job_type=RECONCILIATION_BACKFILL_JOB_TYPE,
        provider=provider,
        payload={
            "provider": provider,
            "event_type": event_type,
            "entity": entity,
            "integration_id": str(integration_id) if integration_id else None,
            "event_payload": payload,
        },
        traceparent=carrier.get("traceparent"),
        tracestate=carrier.get("tracestate"),
    )
    await enqueue_job(redis_client, envelope, priority="default")
    return job_id


async def execute_backfill_task(
    db: Any,
    *,
    tenant_id: uuid.UUID,
    provider: str,
    event_type: str,
    payload: dict[str, Any],
    integration_id: uuid.UUID | None,
    now: datetime,
) -> str:
    """Invoke the canonical provider webhook handler for one backfill payload."""
    event = make_event(event_type, payload, integration_id, now)
    if provider == "github":
        return str(await handle_pull_request(db, event, tenant_id))
    if provider == "jira":
        return str(await handle_jira_event(db, event, tenant_id))
    raise ValueError(f"Unsupported reconciliation backfill provider: {provider}")


async def process_reconciliation_backfill_payload(
    parsed_payload: dict[str, Any],
    *,
    tenant_session_factory: Callable[[uuid.UUID], Any] | None = None,
) -> dict[str, Any]:
    """Worker entrypoint logic for `reconciliation.backfill` jobs."""
    session_factory = tenant_session_factory or get_tenant_db_context
    tenant_id = uuid.UUID(str(parsed_payload["tenant_id"]))
    inner = (
        parsed_payload.get("payload")
        if isinstance(parsed_payload.get("payload"), dict)
        else parsed_payload
    )
    provider = str(inner.get("provider") or parsed_payload.get("provider") or "").strip().lower()
    event_type = str(inner.get("event_type") or "")
    entity = str(inner.get("entity") or "")
    raw_integration_id = inner.get("integration_id")
    integration_id = uuid.UUID(str(raw_integration_id)) if raw_integration_id else None
    event_payload = inner.get("event_payload")
    if not isinstance(event_payload, dict):
        raise ValueError("reconciliation.backfill payload missing event_payload dict")

    now = datetime.now(UTC)
    async with session_factory(tenant_id) as db:
        async with db.begin_nested():
            outcome = await execute_backfill_task(
                db,
                tenant_id=tenant_id,
                provider=provider,
                event_type=event_type,
                payload=event_payload,
                integration_id=integration_id,
                now=now,
            )

    restored = not str(outcome).startswith("noop:")
    if restored:
        logger.warning(
            "RECONCILIATION_REPAIR provider=%s tenant=%s entity=%s outcome=restored",
            provider,
            tenant_id,
            entity,
            extra={
                "event": "reconciliation_repair",
                "provider": provider,
                "tenant_id": str(tenant_id),
                "entity": entity,
                "outcome": "restored",
            },
        )
    else:
        logger.warning(
            "Queued backfill for %s %s did not restore record: %s",
            provider,
            entity,
            outcome,
        )
    return {
        "tenant_id": str(tenant_id),
        "provider": provider,
        "entity": entity,
        "outcome": str(outcome),
        "restored": restored,
    }


# ----------------------------------------------------------------- per-provider flows


def _parse_local_pr_states(raw_rows: list[Any]) -> dict[int, str]:
    states: dict[int, str] = {}
    for row in raw_rows:
        if isinstance(row, (tuple, list)) or (hasattr(row, "__len__") and len(row) >= 2):
            states[int(row[0])] = str(row[1] or "OPEN")
        else:
            states[int(row)] = "OPEN"
    return states


async def reconcile_github_repository(
    tenant_id: uuid.UUID,
    *,
    repo_id: uuid.UUID,
    repo_external_id: int,
    repo_full_name: str,
    token: str,
    http_client: httpx.AsyncClient,
    now: datetime,
    integration_id: uuid.UUID | None = None,
    sleep: Callable[[float], Any] = asyncio.sleep,
    tenant_session_factory: Callable[[uuid.UUID], Any] | None = None,
    enqueue_backfill: bool = False,
    redis_client: Any | None = None,
) -> ReconciliationResult:
    session_factory = tenant_session_factory or get_tenant_db_context
    result = ReconciliationResult(tenant_id=tenant_id)
    cutoff = now - timedelta(days=LOOKBACK_DAYS)

    try:
        remote_prs = await fetch_github_pull_requests(
            http_client,
            token=token,
            repo_full_name=repo_full_name,
            updated_since=cutoff,
            max_attempts=MAX_ATTEMPTS,
            sleep=sleep,
        )
    except ProviderOutageError as exc:
        result.outages.append(f"github:{repo_full_name}:{exc}")
        logger.error("GitHub outage during reconciliation of %s: %s", repo_full_name, exc)
        return result
    except ProviderRequestError as exc:
        result.errors.append(f"github:{repo_full_name}:{exc}")
        return result

    result.prs_checked = len(remote_prs)
    async with session_factory(tenant_id) as db:
        rows = await db.execute(
            select(PullRequest.external_pr_number, PullRequest.state).where(
                PullRequest.tenant_id == tenant_id, PullRequest.repository_id == repo_id
            )
        )
        local_states = _parse_local_pr_states(list(rows.all()))

        missing = find_missing_pull_requests(remote_prs, set(local_states))
        drifted = find_drifted_pull_requests(remote_prs, local_states)
        result.prs_missing = len(missing)
        result.prs_drifted = len(drifted)

        targets: list[tuple[dict[str, Any], str | None]] = [(pr, None) for pr in missing] + [
            (pr, local_states[pr["number"]]) for pr in drifted
        ]

        for pr, local_state in targets:
            number = pr["number"]
            entity = f"{repo_full_name}#{number}"
            payload = build_github_backfill_payload(
                pr,
                repo_external_id=repo_external_id,
                repo_full_name=repo_full_name,
                local_state=local_state,
            )
            if enqueue_backfill and redis_client is not None:
                try:
                    await enqueue_backfill_job(
                        redis_client,
                        tenant_id=tenant_id,
                        provider="github",
                        event_type="pull_request",
                        payload=payload,
                        entity=entity,
                        integration_id=integration_id,
                        state_hint=_remote_pr_canonical_state(pr),
                    )
                    result.prs_enqueued += 1
                    log_repair(
                        result,
                        provider="github",
                        tenant_id=tenant_id,
                        entity=entity,
                        outcome="enqueued",
                    )
                    continue
                except Exception as exc:
                    logger.warning(
                        "Failed to enqueue backfill job for %s, falling back to inline: %s",
                        entity,
                        exc,
                    )

            try:
                async with db.begin_nested():
                    outcome = await execute_backfill_task(
                        db,
                        tenant_id=tenant_id,
                        provider="github",
                        event_type="pull_request",
                        payload=payload,
                        integration_id=integration_id,
                        now=now,
                    )
            except Exception as exc:
                result.errors.append(f"github:{entity}:{exc}")
                logger.exception("failed to restore PR %s", entity)
                continue
            if str(outcome).startswith("noop:"):
                result.skipped.append(f"github:{entity}:{outcome}")
                logger.warning("PR %s was not restored: %s", entity, outcome)
                continue
            result.prs_restored += 1
            log_repair(
                result,
                provider="github",
                tenant_id=tenant_id,
                entity=entity,
                outcome="restored",
            )
    return result


async def reconcile_jira(
    tenant_id: uuid.UUID,
    *,
    base_url: str,
    email: str,
    api_token: str,
    integration_id: uuid.UUID | None,
    http_client: httpx.AsyncClient,
    now: datetime | None = None,
    sleep: Callable[[float], Any] = asyncio.sleep,
    tenant_session_factory: Callable[[uuid.UUID], Any] | None = None,
    enqueue_backfill: bool = False,
    redis_client: Any | None = None,
) -> ReconciliationResult:
    session_factory = tenant_session_factory or get_tenant_db_context
    result = ReconciliationResult(tenant_id=tenant_id)
    now = now or datetime.now(UTC)
    try:
        remote_issues = await fetch_jira_issues(
            http_client,
            base_url=base_url,
            email=email,
            api_token=api_token,
            lookback_days=LOOKBACK_DAYS,
            max_attempts=MAX_ATTEMPTS,
            sleep=sleep,
        )
    except ProviderOutageError as exc:
        result.outages.append(f"jira:{exc}")
        logger.error("Jira outage during reconciliation: %s", exc)
        return result
    except ProviderRequestError as exc:
        result.errors.append(f"jira:{exc}")
        return result

    result.issues_checked = len(remote_issues)
    remote_keys = [
        str(i.get("key")).strip() for i in remote_issues if str(i.get("key") or "").strip()
    ]
    if not remote_keys:
        return result

    async with session_factory(tenant_id) as db:
        rows = await db.execute(
            select(Issue.external_key).where(
                Issue.tenant_id == tenant_id, Issue.external_key.in_(remote_keys)
            )
        )
        local_keys = set(rows.scalars().all())

        missing = find_missing_issues(remote_issues, local_keys)
        result.issues_missing = len(missing)

        for issue in missing:
            key = str(issue["key"]).strip()
            payload = build_jira_backfill_payload(issue)
            if enqueue_backfill and redis_client is not None:
                try:
                    await enqueue_backfill_job(
                        redis_client,
                        tenant_id=tenant_id,
                        provider="jira",
                        event_type="jira:issue_created",
                        payload=payload,
                        entity=key,
                        integration_id=integration_id,
                        state_hint=str(((issue.get("fields") or {}).get("updated") or "")),
                    )
                    result.issues_enqueued += 1
                    log_repair(
                        result,
                        provider="jira",
                        tenant_id=tenant_id,
                        entity=key,
                        outcome="enqueued",
                    )
                    continue
                except Exception as exc:
                    logger.warning(
                        "Failed to enqueue backfill job for Jira %s, falling back to inline: %s",
                        key,
                        exc,
                    )

            try:
                async with db.begin_nested():
                    outcome = await execute_backfill_task(
                        db,
                        tenant_id=tenant_id,
                        provider="jira",
                        event_type="jira:issue_created",
                        payload=payload,
                        integration_id=integration_id,
                        now=now,
                    )
            except Exception as exc:
                result.errors.append(f"jira:{key}:{exc}")
                logger.exception("failed to restore Jira issue %s", key)
                continue
            if str(outcome).startswith("noop:"):
                result.skipped.append(f"jira:{key}:{outcome}")
                logger.warning("Jira issue %s was not restored: %s", key, outcome)
                continue
            result.issues_restored += 1
            log_repair(
                result,
                provider="jira",
                tenant_id=tenant_id,
                entity=key,
                outcome="restored",
            )
    return result


# ----------------------------------------------------------------- tenant orchestration


async def reconcile_tenant(
    tenant_id: uuid.UUID,
    *,
    http_client: httpx.AsyncClient | None = None,
    now: datetime | None = None,
    sleep: Callable[[float], Any] = asyncio.sleep,
    tenant_session_factory: Callable[[uuid.UUID], Any] | None = None,
    enqueue_backfill: bool = False,
    redis_client: Any | None = None,
) -> ReconciliationResult:
    """Reconcile GitHub repositories and all active Jira integrations of one tenant."""
    session_factory = tenant_session_factory or get_tenant_db_context
    result = ReconciliationResult(tenant_id=tenant_id)
    effective_now = now or datetime.now(UTC)

    async with session_factory(tenant_id) as db:
        repo_rows = (
            await db.execute(
                select(
                    Repository.id,
                    Repository.external_repo_id,
                    Repository.full_name,
                    Repository.project_id,
                    Repository.integration_id,
                )
                .join(Project, Project.id == Repository.project_id)
                .where(Repository.tenant_id == tenant_id, Project.deleted_at.is_(None))
            )
        ).all()

        github_tokens: dict[uuid.UUID, str | None] = {}
        for row in repo_rows:
            github_tokens[row.id] = await load_provider_credentials(
                db,
                tenant_id=tenant_id,
                provider="github",
                key="access_token",
                project_id=row.project_id,
                integration_id=row.integration_id,
            )

        jira_integrations = (
            (
                await db.execute(
                    select(Integration).where(
                        Integration.tenant_id == tenant_id,
                        Integration.provider == "jira",
                        Integration.is_active.is_(True),
                    )
                )
            )
            .scalars()
            .all()
        )

        jira_targets: list[tuple[uuid.UUID, dict[str, Any]]] = []
        seen_jira_targets: set[tuple[str, str, uuid.UUID | None]] = set()
        for jira_integration in jira_integrations:
            creds = decrypt_integration_credentials(jira_integration)
            base_url = str(creds.get("base_url") or "").strip()
            email = str(creds.get("email") or "").strip()
            api_token = str(creds.get("api_token") or "").strip()
            if not (base_url and email and api_token):
                continue
            dedup_key = (
                base_url.rstrip("/").lower(),
                email.lower(),
                jira_integration.project_id,
            )
            if dedup_key in seen_jira_targets:
                continue
            seen_jira_targets.add(dedup_key)
            jira_targets.append(
                (
                    jira_integration.id,
                    {"base_url": base_url, "email": email, "api_token": api_token},
                )
            )

    owns_client = http_client is None
    client = http_client or httpx.AsyncClient()
    try:
        for row in repo_rows:
            token = github_tokens.get(row.id)
            if not token:
                continue
            repo_result = await reconcile_github_repository(
                tenant_id,
                repo_id=row.id,
                repo_external_id=int(row.external_repo_id),
                repo_full_name=row.full_name,
                token=token,
                http_client=client,
                now=effective_now,
                integration_id=row.integration_id,
                sleep=sleep,
                tenant_session_factory=tenant_session_factory,
                enqueue_backfill=enqueue_backfill,
                redis_client=redis_client,
            )
            result.merge(repo_result)

        for jira_integration_id, jira_creds in jira_targets:
            jira_result = await reconcile_jira(
                tenant_id,
                base_url=jira_creds["base_url"],
                email=jira_creds["email"],
                api_token=jira_creds["api_token"],
                integration_id=jira_integration_id,
                http_client=client,
                now=effective_now,
                sleep=sleep,
                tenant_session_factory=tenant_session_factory,
                enqueue_backfill=enqueue_backfill,
                redis_client=redis_client,
            )
            result.merge(jira_result)
    finally:
        if owns_client:
            await client.aclose()

    logger.info(
        "reconciliation_completed tenant=%s prs_restored=%d prs_enqueued=%d "
        "issues_restored=%d issues_enqueued=%d outages=%d errors=%d",
        tenant_id,
        result.prs_restored,
        result.prs_enqueued,
        result.issues_restored,
        result.issues_enqueued,
        len(result.outages),
        len(result.errors),
        extra={
            "event": "reconciliation_completed",
            "tenant_id": str(tenant_id),
            "prs_restored": result.prs_restored,
            "prs_enqueued": result.prs_enqueued,
            "issues_restored": result.issues_restored,
            "issues_enqueued": result.issues_enqueued,
            "outages": len(result.outages),
            "errors": len(result.errors),
        },
    )
    return result
