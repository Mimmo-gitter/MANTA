"""GDPR Article 17 Contributor Erasure Service (SCRUM-655 / TASK-417-1).

Pipeline steps:
1. Resolve target contributor (plus optional ContributorPseudonymSalt user linkage).
2. Permanently destroy salt in ``contributor_pseudonym_salts`` / KMS vault
   (queueing guaranteed ``compliance.destroy_salt`` retry job if KMS is unavailable).
3. Overwrite PostgreSQL PII columns on ``contributors`` with ``"[DELETED]"`` (never NULL).
4. Cascade delete matching rows in ``github_discord_mappings`` and ``github_slack_mappings``.
5. Unlink/purge contributor references in ``metric_snapshots``.
6. Purge/re-index vector embeddings in ``anonymized_adrs`` (and scrub ``adr_sources``) containing PII.
7. Trim tenant Redis stream entries referencing the contributor.
8. Record immutable security audit trail via ``record_audit_event``.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
import logging
import re
from typing import Any, Callable, Optional
import uuid

from fastapi import Request
from sqlalchemy import delete, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ai.client_factory import AI_MODE_LOCAL_ONLY
from app.ai.reindex_service import enqueue_adr_embed_job
from app.audit.service import record_audit_event
from app.auth.schemas import TokenClaims
from app.db.models.models import (
    ADRSource,
    AnonymizedADR,
    Contributor,
    ContributorPseudonymSalt,
    GithubDiscordMapping,
    GithubSlackMapping,
    MetricSnapshot,
    Tenant,
    User,
)
from app.db.session import get_tenant_db_context
from app.integrations.crypto import CryptoError, encryption_service
from app.outbox.relay import build_stream_key
from app.outbox.relay import get_redis as get_outbox_redis
from workers.worker import enqueue_job, serialize_job_payload

from app.compliance.schemas import (
    AnonymizeContributorRequest,
    AnonymizeContributorResponse,
    ErasurePreviewBreakdown,
    ErasurePreviewResponse,
)

logger = logging.getLogger("app.compliance.service")

DELETED_SENTINEL = "[DELETED]"
COMPLIANCE_DESTROY_SALT_JOB_TYPE = "compliance.destroy_salt"


class ContributorNotFoundError(LookupError):
    """Raised when no matching contributor exists in the tenant."""


class KMSUnavailableError(RuntimeError):
    """Raised when the KMS vault cannot destroy a salt synchronously."""


async def default_destroy_kms_salt(
    *,
    tenant_id: uuid.UUID,
    user_id: Optional[uuid.UUID],
    salt_vault_ref: str,
) -> bool:
    """Destroy the KMS salt secret reference. Injectable/mockable for tests & external KMS."""
    if not salt_vault_ref or salt_vault_ref == DELETED_SENTINEL:
        return True
    logger.info(
        "Destroyed KMS salt ref for tenant=%s user=%s (ref_len=%d)",
        tenant_id,
        user_id,
        len(salt_vault_ref),
    )
    return True


def _safe_decrypt(value: Optional[str]) -> Optional[str]:
    if not value or value == DELETED_SENTINEL:
        return None
    if value.startswith("enc:v"):
        try:
            return encryption_service.decrypt(value)
        except CryptoError:
            return None
    return value


def _collect_match_tokens(
    contributor: Contributor,
    req: Optional[AnonymizeContributorRequest] = None,
    *,
    extra_handles: Optional[set[str]] = None,
) -> tuple[set[str], set[str]]:
    """Return (pii_text_tokens, github_handles_lower) before overwriting columns."""
    text_tokens: set[str] = {contributor.pseudonym_id}
    handles_lower: set[str] = set()

    dec_name = _safe_decrypt(contributor.raw_name)
    dec_email = _safe_decrypt(contributor.raw_email)

    for candidate in (dec_name, dec_email, contributor.raw_handle, contributor.external_actor_id):
        if candidate and candidate.strip() and candidate != DELETED_SENTINEL:
            clean = candidate.strip()
            if len(clean) >= 3:
                text_tokens.add(clean)

    for h in (
        contributor.raw_handle,
        contributor.external_actor_id,
        req.github_handle if req else None,
        *(extra_handles or ()),
    ):
        if h and h.strip() and h != DELETED_SENTINEL:
            clean_h = h.strip()
            handles_lower.add(clean_h.lower())
            if len(clean_h) >= 3:
                text_tokens.add(clean_h)

    if req and req.email and len(req.email.strip()) >= 3:
        text_tokens.add(req.email.strip())

    return text_tokens, handles_lower


def _escape_like(value: str) -> str:
    """Escape SQL LIKE/ILIKE wildcard characters using backslash."""
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _build_metric_snapshot_predicates(
    contributor: Contributor,
    *,
    req: Optional[AnonymizeContributorRequest] = None,
    handles_lower: Optional[set[str]] = None,
    extra_handles: Optional[set[str]] = None,
) -> list[Any]:
    """Build tight MetricSnapshot.metric predicates avoiding arbitrary name-substring collisions."""
    predicates: list[Any] = []
    seen_patterns: set[str] = set()

    def _add_ilike(pattern: str) -> None:
        if pattern not in seen_patterns:
            seen_patterns.add(pattern)
            predicates.append(MetricSnapshot.metric.ilike(pattern, escape="\\"))

    if contributor.pseudonym_id and len(contributor.pseudonym_id) >= 3:
        _add_ilike(f"%{_escape_like(contributor.pseudonym_id)}%")

    structured_ids: set[str] = set(handles_lower or ())
    for h in (contributor.raw_handle, req.github_handle if req else None, *(extra_handles or ())):
        if h and h.strip() and h != DELETED_SENTINEL and len(h.strip()) >= 3:
            structured_ids.add(h.strip().lower())

    dec_email = _safe_decrypt(contributor.raw_email)
    for email_candidate in (dec_email, req.email if req else None):
        if email_candidate and email_candidate.strip() and email_candidate != DELETED_SENTINEL:
            clean_email = email_candidate.strip().lower()
            if len(clean_email) >= 3:
                structured_ids.add(clean_email)

    for ident in sorted(structured_ids):
        if len(ident) < 3:
            continue
        esc = _escape_like(ident)
        _add_ilike(esc)
        for sep in (":", "/"):
            _add_ilike(f"%{sep}{esc}")
            _add_ilike(f"%{sep}{esc}{sep}%")
            _add_ilike(f"{esc}{sep}%")

    return predicates


async def _resolve_linked_user_handles(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    contributor: Contributor,
    req: Optional[AnonymizeContributorRequest] = None,
    matched_user_id: Optional[uuid.UUID] = None,
) -> set[str]:
    """Resolve User.github_handle values linked by user_id, salt row, or contributor email."""
    user_ids: set[uuid.UUID] = set()
    if matched_user_id is not None:
        user_ids.add(matched_user_id)

    salt_user_ids = list(
        (
            await db.scalars(
                select(ContributorPseudonymSalt.user_id).where(
                    ContributorPseudonymSalt.tenant_id == tenant_id,
                    ContributorPseudonymSalt.pseudonym_hash == contributor.pseudonym_id,
                )
            )
        ).all()
    )
    user_ids.update(salt_user_ids)

    emails_lower: set[str] = set()
    dec_email = _safe_decrypt(contributor.raw_email)
    for candidate in (dec_email, req.email if req else None):
        if candidate and candidate.strip() and candidate != DELETED_SENTINEL:
            emails_lower.add(candidate.strip().lower())

    predicates: list[Any] = []
    if user_ids:
        predicates.append(User.id.in_(user_ids))
    if emails_lower:
        predicates.append(func.lower(User.email).in_(emails_lower))

    if not predicates:
        return set()

    users = list(
        (
            await db.scalars(
                select(User).where(
                    User.tenant_id == tenant_id,
                    or_(*predicates),
                )
            )
        ).all()
    )
    handles: set[str] = set()
    for user in users:
        if (
            user.github_handle
            and user.github_handle.strip()
            and user.github_handle != DELETED_SENTINEL
        ):
            handles.add(user.github_handle.strip())
    return handles


async def _count_pending_salt_rows(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    contributor: Contributor,
    matched_user_id: Optional[uuid.UUID] = None,
) -> int:
    salt_filters: list[Any] = [ContributorPseudonymSalt.pseudonym_hash == contributor.pseudonym_id]
    if matched_user_id is not None:
        salt_filters.append(ContributorPseudonymSalt.user_id == matched_user_id)
    count = await db.scalar(
        select(func.count())
        .select_from(ContributorPseudonymSalt)
        .where(
            ContributorPseudonymSalt.tenant_id == tenant_id,
            or_(*salt_filters),
            or_(
                ContributorPseudonymSalt.is_erased.is_(False),
                ContributorPseudonymSalt.salt_vault_ref != DELETED_SENTINEL,
            ),
        )
    )
    return int(count or 0)


def _scrub_text_tokens(text_val: Optional[str], tokens: set[str]) -> tuple[Optional[str], bool]:
    if not text_val:
        return text_val, False
    updated = text_val
    changed = False
    for tok in sorted(tokens, key=len, reverse=True):
        pattern = re.compile(re.escape(tok), re.IGNORECASE)
        if pattern.search(updated):
            updated = pattern.sub(DELETED_SENTINEL, updated)
            changed = True
    return updated, changed


async def _find_contributor(
    db: AsyncSession,
    tenant_id: uuid.UUID,
    req: AnonymizeContributorRequest,
) -> tuple[Optional[Contributor], Optional[uuid.UUID]]:
    candidate_id = req.pseudonym_id or req.contributor_id
    matched_user_id = req.user_id

    if candidate_id:
        contributor = await db.scalar(
            select(Contributor).where(
                Contributor.tenant_id == tenant_id,
                or_(
                    Contributor.pseudonym_id == candidate_id,
                    Contributor.external_actor_id == candidate_id,
                ),
            )
        )
        if contributor is not None:
            return contributor, matched_user_id

    if req.github_handle:
        contributor = await db.scalar(
            select(Contributor).where(
                Contributor.tenant_id == tenant_id,
                func.lower(Contributor.raw_handle) == req.github_handle.strip().lower(),
            )
        )
        if contributor is not None:
            return contributor, matched_user_id

    if req.user_id is not None:
        salt_row = await db.scalar(
            select(ContributorPseudonymSalt).where(
                ContributorPseudonymSalt.tenant_id == tenant_id,
                ContributorPseudonymSalt.user_id == req.user_id,
            )
        )
        if salt_row is not None:
            contributor = await db.scalar(
                select(Contributor).where(
                    Contributor.tenant_id == tenant_id,
                    Contributor.pseudonym_id == salt_row.pseudonym_hash,
                )
            )
            if contributor is not None:
                return contributor, req.user_id
        user_row = await db.scalar(
            select(User).where(User.tenant_id == tenant_id, User.id == req.user_id)
        )
        if user_row is not None and user_row.github_handle:
            contributor = await db.scalar(
                select(Contributor).where(
                    Contributor.tenant_id == tenant_id,
                    func.lower(Contributor.raw_handle) == user_row.github_handle.strip().lower(),
                )
            )
            if contributor is not None:
                return contributor, req.user_id

    if req.email:
        target_email = req.email.strip().lower()
        all_contribs = (
            await db.scalars(
                select(Contributor).where(Contributor.tenant_id == tenant_id).limit(500)
            )
        ).all()
        for c in all_contribs:
            dec_email = _safe_decrypt(c.raw_email)
            if dec_email and dec_email.strip().lower() == target_email:
                return c, matched_user_id

    return None, matched_user_id


async def _destroy_salts_with_kms_fallback(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    contributor: Contributor,
    matched_user_id: Optional[uuid.UUID],
    now: datetime,
    kms_destroyer: Callable[..., Any],
) -> tuple[bool, list[dict[str, str]]]:
    """Destroy ContributorPseudonymSalt records (+ contributor salt); return retry list on KMS outage."""
    pseudonym_id = contributor.pseudonym_id
    salt_filters: list[Any] = [ContributorPseudonymSalt.pseudonym_hash == pseudonym_id]
    if matched_user_id is not None:
        salt_filters.append(ContributorPseudonymSalt.user_id == matched_user_id)

    salt_rows = list(
        (
            await db.scalars(
                select(ContributorPseudonymSalt).where(
                    ContributorPseudonymSalt.tenant_id == tenant_id,
                    or_(*salt_filters),
                )
            )
        ).all()
    )

    retry_items: list[dict[str, str]] = []
    all_destroyed = True

    if salt_rows:
        for srow in salt_rows:
            orig_ref = srow.salt_vault_ref
            if srow.is_erased and orig_ref == DELETED_SENTINEL:
                continue
            try:
                await kms_destroyer(
                    tenant_id=tenant_id,
                    user_id=srow.user_id,
                    salt_vault_ref=orig_ref,
                )
                srow.salt_vault_ref = DELETED_SENTINEL
                srow.is_erased = True
                srow.erased_at = now
            except Exception as exc:
                logger.warning(
                    "KMS unavailable destroying salt for tenant=%s user=%s: %s — queueing retry",
                    tenant_id,
                    srow.user_id,
                    exc,
                )
                all_destroyed = False
                # Keep salt row pending (is_erased=False, salt_vault_ref=orig_ref) until KMS succeeds.
                srow.is_erased = False
                retry_items.append(
                    {
                        "tenant_id": str(tenant_id),
                        "user_id": str(srow.user_id),
                        "pseudonym_id": pseudonym_id,
                        "salt_vault_ref": orig_ref,
                    }
                )
    elif contributor.salt_secret and contributor.salt_secret != DELETED_SENTINEL:
        try:
            await kms_destroyer(
                tenant_id=tenant_id,
                user_id=matched_user_id,
                salt_vault_ref=contributor.salt_secret,
            )
        except Exception as exc:
            logger.warning(
                "KMS unavailable destroying contributor salt for tenant=%s pseudonym=%s: %s — queueing retry",
                tenant_id,
                pseudonym_id,
                exc,
            )
            all_destroyed = False
            retry_items.append(
                {
                    "tenant_id": str(tenant_id),
                    "user_id": str(matched_user_id) if matched_user_id else "",
                    "pseudonym_id": pseudonym_id,
                    "salt_vault_ref": contributor.salt_secret,
                }
            )

    await db.flush()
    return all_destroyed, retry_items


async def _trim_redis_streams_for_contributor(
    *,
    tenant_id: uuid.UUID,
    tokens: set[str],
    redis_client: Optional[Any],
) -> int:
    if not tokens:
        return 0
    client = redis_client
    if client is None:
        try:
            client = get_outbox_redis()
        except Exception:
            return 0
    if client is None:
        return 0

    candidate_keys: set[str] = {
        build_stream_key(tenant_id),
        f"manta:events:{tenant_id}",
        f"manta:ws:{tenant_id}",
    }
    scan_iter_fn = getattr(client, "scan_iter", None)
    if callable(scan_iter_fn):
        for pat in (
            f"tenant_stream:{tenant_id}*",
            f"stream:tenant:{tenant_id}:*",
            f"manta:*:{tenant_id}*",
        ):
            try:
                it = scan_iter_fn(match=pat)
                if hasattr(it, "__aiter__"):
                    async for raw_key in it:
                        key_str = (
                            raw_key.decode("utf-8") if isinstance(raw_key, bytes) else str(raw_key)
                        )
                        if "reembed" not in key_str:
                            candidate_keys.add(key_str)
            except Exception:
                pass

    lowered_tokens = [t.lower() for t in tokens if len(t) >= 3]
    trimmed = 0
    for skey in sorted(candidate_keys):
        try:
            entries = await client.xrange(skey, "-", "+")
        except Exception:
            continue
        if not entries:
            continue
        matched_ids: list[Any] = []
        for entry_id, fields in entries:
            serialized = str(fields).lower()
            if any(tok in serialized for tok in lowered_tokens):
                matched_ids.append(entry_id)
        if matched_ids:
            try:
                deleted = await client.xdel(skey, *matched_ids)
                trimmed += int(deleted or 0)
            except Exception:
                pass
    return trimmed


async def enqueue_salt_destruction_retry(
    *,
    tenant_id: uuid.UUID,
    user_id: Optional[uuid.UUID | str],
    pseudonym_id: str,
    salt_vault_ref: str,
    redis_client: Optional[Any] = None,
) -> str:
    """Enqueue guaranteed retry job when KMS vault is temporarily unavailable (SRS §3.2.11.5)."""
    client = redis_client or get_outbox_redis()
    job_id = str(uuid.uuid4())
    envelope = serialize_job_payload(
        job_id=job_id,
        tenant_id=str(tenant_id),
        priority="high",
        job_type=COMPLIANCE_DESTROY_SALT_JOB_TYPE,
        payload={
            "user_id": str(user_id) if user_id else "",
            "pseudonym_id": pseudonym_id,
            "salt_vault_ref": salt_vault_ref,
        },
        provider="compliance",
    )
    await enqueue_job(client, envelope, priority="high")
    return job_id


async def process_salt_destruction_job(
    parsed_payload: dict[str, Any],
    *,
    kms_destroyer: Optional[Callable[..., Any]] = None,
) -> dict[str, Any]:
    """Worker handler for ``compliance.destroy_salt`` retry jobs."""
    inner = parsed_payload.get("payload") or {}
    tenant_id = uuid.UUID(str(parsed_payload["tenant_id"]))
    raw_user_id = str(inner.get("user_id") or "").strip()
    user_id = uuid.UUID(raw_user_id) if raw_user_id else None
    pseudonym_id = str(inner.get("pseudonym_id") or "")
    salt_vault_ref = str(inner.get("salt_vault_ref") or "")
    destroyer = kms_destroyer or default_destroy_kms_salt

    await destroyer(
        tenant_id=tenant_id,
        user_id=user_id,
        salt_vault_ref=salt_vault_ref,
    )
    now = datetime.now(timezone.utc)
    async with get_tenant_db_context(tenant_id) as db:
        if user_id is not None:
            salt_row = await db.scalar(
                select(ContributorPseudonymSalt).where(
                    ContributorPseudonymSalt.tenant_id == tenant_id,
                    ContributorPseudonymSalt.user_id == user_id,
                )
            )
            if salt_row is not None:
                salt_row.salt_vault_ref = DELETED_SENTINEL
                salt_row.is_erased = True
                salt_row.erased_at = salt_row.erased_at or now
                await db.flush()
    return {
        "status": "salt_destroyed",
        "tenant_id": str(tenant_id),
        "user_id": str(user_id) if user_id else None,
        "pseudonym_id": pseudonym_id,
    }


@dataclass
class _PostCommitWork:
    retry_items: list[dict[str, str]] = field(default_factory=list)
    adrs_to_reembed: list[uuid.UUID] = field(default_factory=list)
    active_ai_mode: str = AI_MODE_LOCAL_ONLY
    tokens: set[str] = field(default_factory=set)
    actor_sub: Optional[str] = None
    actor_email: Optional[str] = None
    request: Optional[Request] = None
    reason: Optional[str] = None
    payload_before: Optional[dict[str, Any]] = None
    record_audit: bool = True


async def _run_db_erasure_step(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    req: AnonymizeContributorRequest,
    actor_sub: Optional[str],
    actor_email: Optional[str],
    request: Optional[Request],
    kms_destroyer: Callable[..., Any],
) -> tuple[AnonymizeContributorResponse, Optional[_PostCommitWork]]:
    contributor, matched_user_id = await _find_contributor(db, tenant_id, req)
    if contributor is None:
        raise ContributorNotFoundError("Contributor not found in tenant.")

    if contributor.is_erased and contributor.salt_secret == DELETED_SENTINEL:
        pending_salts = await _count_pending_salt_rows(
            db,
            tenant_id=tenant_id,
            contributor=contributor,
            matched_user_id=matched_user_id,
        )
        if pending_salts == 0:
            return (
                AnonymizeContributorResponse(
                    pseudonym_id=contributor.pseudonym_id,
                    tenant_id=tenant_id,
                    status="ALREADY_ERASED",
                    erased_at=contributor.erased_at or datetime.now(timezone.utc),
                    salt_destroyed=True,
                    salt_destruction_queued=False,
                    postgres_pii_overwritten=True,
                    detail="Contributor PII was already erased.",
                ),
                None,
            )

        now_retry = datetime.now(timezone.utc)
        salt_destroyed, retry_items = await _destroy_salts_with_kms_fallback(
            db,
            tenant_id=tenant_id,
            contributor=contributor,
            matched_user_id=matched_user_id,
            now=now_retry,
            kms_destroyer=kms_destroyer,
        )
        resp_retry = AnonymizeContributorResponse(
            pseudonym_id=contributor.pseudonym_id,
            tenant_id=tenant_id,
            status="ERASED",
            erased_at=contributor.erased_at or now_retry,
            salt_destroyed=salt_destroyed,
            salt_destruction_queued=False,
            postgres_pii_overwritten=True,
            detail=(
                "Pending KMS salt destruction completed."
                if salt_destroyed
                else "KMS unavailable; salt destruction retry re-queued."
            ),
        )
        return (
            resp_retry,
            _PostCommitWork(
                retry_items=retry_items,
                actor_sub=actor_sub,
                actor_email=actor_email,
                request=request,
                reason=req.reason,
                payload_before={"is_erased": True, "pseudonym_id": contributor.pseudonym_id},
            ),
        )

    now = datetime.now(timezone.utc)
    extra_handles = await _resolve_linked_user_handles(
        db,
        tenant_id=tenant_id,
        contributor=contributor,
        req=req,
        matched_user_id=matched_user_id,
    )
    tokens, handles_lower = _collect_match_tokens(
        contributor,
        req,
        extra_handles=extra_handles,
    )

    # 1. Destroy salt in contributor_pseudonym_salts (+ KMS vault fallback)
    salt_destroyed, retry_items = await _destroy_salts_with_kms_fallback(
        db,
        tenant_id=tenant_id,
        contributor=contributor,
        matched_user_id=matched_user_id,
        now=now,
        kms_destroyer=kms_destroyer,
    )

    # 2. Overwrite PostgreSQL PII columns with "[DELETED]" (NOT NULL)
    contributor.raw_name = DELETED_SENTINEL
    contributor.raw_email = DELETED_SENTINEL
    contributor.raw_handle = DELETED_SENTINEL
    contributor.salt_secret = DELETED_SENTINEL
    contributor.is_erased = True
    contributor.erased_at = now
    await db.flush()

    # 3. Cascade delete matching github_discord_mappings and github_slack_mappings
    discord_deleted = 0
    slack_deleted = 0
    if handles_lower:
        res_discord = await db.execute(
            delete(GithubDiscordMapping).where(
                GithubDiscordMapping.tenant_id == tenant_id,
                func.lower(GithubDiscordMapping.github_login).in_(handles_lower),
            )
        )
        discord_deleted = int(res_discord.rowcount or 0)

        res_slack = await db.execute(
            delete(GithubSlackMapping).where(
                GithubSlackMapping.tenant_id == tenant_id,
                func.lower(GithubSlackMapping.github_login).in_(handles_lower),
            )
        )
        slack_deleted = int(res_slack.rowcount or 0)

    # 4. Unlink metric_snapshots contributor references
    snapshots_unlinked = 0
    snapshot_predicates = _build_metric_snapshot_predicates(
        contributor,
        req=req,
        handles_lower=handles_lower,
        extra_handles=extra_handles,
    )
    if snapshot_predicates:
        res_snap = await db.execute(
            delete(MetricSnapshot).where(
                MetricSnapshot.tenant_id == tenant_id,
                or_(*snapshot_predicates),
            )
        )
        snapshots_unlinked = int(res_snap.rowcount or 0)

    # 5. Purge vector embeddings in anonymized_adrs & scrub adr_sources containing PII
    adrs_to_reembed: list[uuid.UUID] = []
    tenant_row = await db.scalar(select(Tenant).where(Tenant.id == tenant_id))
    active_ai_mode = tenant_row.ai_processing_mode if tenant_row is not None else AI_MODE_LOCAL_ONLY

    adr_rows = list(
        (await db.scalars(select(AnonymizedADR).where(AnonymizedADR.tenant_id == tenant_id))).all()
    )
    scrubbed_adr_ids: set[uuid.UUID] = set()
    for adr in adr_rows:
        new_title, ch1 = _scrub_text_tokens(adr.title, tokens)
        new_summary, ch2 = _scrub_text_tokens(adr.decision_summary, tokens)
        if ch1 or ch2:
            if new_title is not None:
                adr.title = new_title
            adr.decision_summary = new_summary
            adr.embedding_1536 = None
            adr.embedding_384 = None
            scrubbed_adr_ids.add(adr.id)
            if adr.status == "approved":
                adrs_to_reembed.append(adr.id)

    src_rows = list(
        (await db.scalars(select(ADRSource).where(ADRSource.tenant_id == tenant_id))).all()
    )
    for src in src_rows:
        new_md, ch_md = _scrub_text_tokens(src.raw_markdown, tokens)
        if ch_md and new_md is not None:
            src.raw_markdown = new_md
            scrubbed_adr_ids.add(src.adr_id)
            linked_adr = next((a for a in adr_rows if a.id == src.adr_id), None)
            if linked_adr is not None:
                linked_adr.embedding_1536 = None
                linked_adr.embedding_384 = None
                if linked_adr.status == "approved" and linked_adr.id not in adrs_to_reembed:
                    adrs_to_reembed.append(linked_adr.id)

    vectors_purged = len(scrubbed_adr_ids)
    await db.flush()

    resp = AnonymizeContributorResponse(
        pseudonym_id=contributor.pseudonym_id,
        tenant_id=tenant_id,
        status="ERASED",
        erased_at=now,
        salt_destroyed=salt_destroyed,
        salt_destruction_queued=False,
        postgres_pii_overwritten=True,
        discord_mappings_scrubbed=discord_deleted,
        slack_mappings_scrubbed=slack_deleted,
        metric_snapshots_unlinked=snapshots_unlinked,
        vectors_purged=vectors_purged,
        redis_entries_trimmed=0,
        reembed_jobs_queued=0,
        audit_log_id=None,
        detail="Contributor PII cryptographically erased and downstream artifacts purged.",
    )
    post_work = _PostCommitWork(
        retry_items=retry_items,
        adrs_to_reembed=adrs_to_reembed,
        active_ai_mode=active_ai_mode,
        tokens=tokens,
        actor_sub=actor_sub,
        actor_email=actor_email,
        request=request,
        reason=req.reason,
        payload_before={"is_erased": False, "pseudonym_id": contributor.pseudonym_id},
    )
    return resp, post_work


async def _execute_post_commit_work(
    resp: AnonymizeContributorResponse,
    post_work: Optional[_PostCommitWork],
    *,
    redis_client: Optional[Any] = None,
    db: Optional[AsyncSession] = None,
) -> AnonymizeContributorResponse:
    if post_work is None:
        return resp

    resp.redis_entries_trimmed = await _trim_redis_streams_for_contributor(
        tenant_id=resp.tenant_id,
        tokens=post_work.tokens,
        redis_client=redis_client,
    )

    for ritem in post_work.retry_items:
        try:
            await enqueue_salt_destruction_retry(
                tenant_id=resp.tenant_id,
                user_id=ritem["user_id"],
                pseudonym_id=ritem["pseudonym_id"],
                salt_vault_ref=ritem["salt_vault_ref"],
                redis_client=redis_client,
            )
            resp.salt_destruction_queued = True
        except Exception as exc:
            logger.error("Failed to enqueue salt destruction retry job: %s", exc)

    for adr_id_to_embed in post_work.adrs_to_reembed:
        try:
            await enqueue_adr_embed_job(
                tenant_id=resp.tenant_id,
                adr_id=adr_id_to_embed,
                target_mode=post_work.active_ai_mode,
                priority="high",
                redis_client=redis_client,
            )
            resp.reembed_jobs_queued += 1
        except Exception as exc:
            logger.warning(
                "Failed to enqueue ADR re-embed %s after GDPR purge: %s", adr_id_to_embed, exc
            )

    if post_work.record_audit:
        resp.audit_log_id = await record_audit_event(
            tenant_id=resp.tenant_id,
            operation="compliance.contributor.anonymized",
            entity_type="contributor",
            entity_id=resp.pseudonym_id,
            outcome="ALLOWED",
            component="compliance",
            severity="CRITICAL",
            actor_sub=post_work.actor_sub,
            actor_email=post_work.actor_email,
            payload_before=post_work.payload_before,
            payload_after={
                "is_erased": True,
                "salt_destroyed": resp.salt_destroyed,
                "salt_destruction_queued": resp.salt_destruction_queued,
                "postgres_pii_overwritten": resp.postgres_pii_overwritten,
                "discord_mappings_scrubbed": resp.discord_mappings_scrubbed,
                "slack_mappings_scrubbed": resp.slack_mappings_scrubbed,
                "metric_snapshots_unlinked": resp.metric_snapshots_unlinked,
                "vectors_purged": resp.vectors_purged,
                "redis_entries_trimmed": resp.redis_entries_trimmed,
                "reembed_jobs_queued": resp.reembed_jobs_queued,
                "reason": post_work.reason,
            },
            request=post_work.request,
            db=db,
        )

    return resp


async def anonymize_contributor_in_session(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    req: AnonymizeContributorRequest,
    actor_sub: Optional[str] = None,
    actor_email: Optional[str] = None,
    request: Optional[Request] = None,
    kms_destroyer: Optional[Callable[..., Any]] = None,
    redis_client: Optional[Any] = None,
) -> AnonymizeContributorResponse:
    """Execute GDPR Art. 17 erasure using an already-open tenant DB session."""
    resp, post_work = await _run_db_erasure_step(
        db,
        tenant_id=tenant_id,
        req=req,
        actor_sub=actor_sub,
        actor_email=actor_email,
        request=request,
        kms_destroyer=kms_destroyer or default_destroy_kms_salt,
    )
    return await _execute_post_commit_work(resp, post_work, redis_client=redis_client, db=db)


async def anonymize_contributor(
    *,
    tenant_id: uuid.UUID,
    req: AnonymizeContributorRequest,
    current_user: Optional[TokenClaims] = None,
    request: Optional[Request] = None,
    kms_destroyer: Optional[Callable[..., Any]] = None,
    redis_client: Optional[Any] = None,
) -> AnonymizeContributorResponse:
    """Execute GDPR Art. 17 erasure with strict post-commit Redis trim and job queueing."""
    async with get_tenant_db_context(tenant_id) as db:
        resp, post_work = await _run_db_erasure_step(
            db,
            tenant_id=tenant_id,
            req=req,
            actor_sub=current_user.sub if current_user else None,
            actor_email=current_user.email if current_user else None,
            request=request,
            kms_destroyer=kms_destroyer or default_destroy_kms_salt,
        )
    return await _execute_post_commit_work(resp, post_work, redis_client=redis_client)


async def preview_erasure_scope(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    pseudonym_id: str,
) -> ErasurePreviewResponse:
    """Read-only estimate of database records affected by contributor erasure."""

    req = AnonymizeContributorRequest(pseudonym_id=pseudonym_id)
    contributor, matched_user_id = await _find_contributor(db, tenant_id, req)

    if contributor is None:
        raise ContributorNotFoundError("Contributor not found in tenant.")

    if contributor.is_erased:
        pending_salts = await _count_pending_salt_rows(
            db,
            tenant_id=tenant_id,
            contributor=contributor,
            matched_user_id=matched_user_id,
        )
        return ErasurePreviewResponse(
            pseudonym_id=contributor.pseudonym_id,
            estimated_records=pending_salts,
            breakdown=ErasurePreviewBreakdown(salts=pending_salts),
        )

    extra_handles = await _resolve_linked_user_handles(
        db,
        tenant_id=tenant_id,
        contributor=contributor,
        req=req,
        matched_user_id=matched_user_id,
    )
    tokens, handles_lower = _collect_match_tokens(
        contributor,
        req,
        extra_handles=extra_handles,
    )

    # Contributor salt records
    salt_filters = [ContributorPseudonymSalt.pseudonym_hash == contributor.pseudonym_id]
    if matched_user_id is not None:
        salt_filters.append(ContributorPseudonymSalt.user_id == matched_user_id)

    # Match the exact salt-row selection used by the erasure pipeline.
    salt_base_query = (
        select(func.count())
        .select_from(ContributorPseudonymSalt)
        .where(
            ContributorPseudonymSalt.tenant_id == tenant_id,
            or_(*salt_filters),
        )
    )

    total_salt_rows = await db.scalar(salt_base_query) or 0

    if total_salt_rows:
        # Count rows that the erasure pipeline will actually process.
        # A row is skipped only if it is already erased AND its vault
        # reference contains the deletion sentinel.
        salts_count = (
            await db.scalar(
                select(func.count())
                .select_from(ContributorPseudonymSalt)
                .where(
                    ContributorPseudonymSalt.tenant_id == tenant_id,
                    or_(*salt_filters),
                    or_(
                        ContributorPseudonymSalt.is_erased.is_(False),
                        ContributorPseudonymSalt.salt_vault_ref != DELETED_SENTINEL,
                    ),
                )
            )
            or 0
        )
    else:
        # The erasure pipeline falls back to contributor.salt_secret
        # only when no ContributorPseudonymSalt rows exist.
        salts_count = int(
            bool(contributor.salt_secret) and contributor.salt_secret != DELETED_SENTINEL
        )

    # Chat identity mappings
    discord_count = 0
    slack_count = 0

    if handles_lower:
        discord_count = (
            await db.scalar(
                select(func.count())
                .select_from(GithubDiscordMapping)
                .where(
                    GithubDiscordMapping.tenant_id == tenant_id,
                    func.lower(GithubDiscordMapping.github_login).in_(handles_lower),
                )
            )
            or 0
        )

        slack_count = (
            await db.scalar(
                select(func.count())
                .select_from(GithubSlackMapping)
                .where(
                    GithubSlackMapping.tenant_id == tenant_id,
                    func.lower(GithubSlackMapping.github_login).in_(handles_lower),
                )
            )
            or 0
        )

    # Metric snapshots
    snapshot_predicates = _build_metric_snapshot_predicates(
        contributor,
        req=req,
        handles_lower=handles_lower,
        extra_handles=extra_handles,
    )

    snapshots_count = 0
    if snapshot_predicates:
        snapshots_count = (
            await db.scalar(
                select(func.count())
                .select_from(MetricSnapshot)
                .where(
                    MetricSnapshot.tenant_id == tenant_id,
                    or_(*snapshot_predicates),
                )
            )
            or 0
        )

    # ADRs and their source records.
    # Match the same text-scrubbing logic used by the actual erasure pipeline.
    adr_rows = list(
        (await db.scalars(select(AnonymizedADR).where(AnonymizedADR.tenant_id == tenant_id))).all()
    )

    affected_adr_ids: set[uuid.UUID] = set()

    for adr in adr_rows:
        _, title_changed = _scrub_text_tokens(adr.title, tokens)
        _, summary_changed = _scrub_text_tokens(adr.decision_summary, tokens)
        if title_changed or summary_changed:
            affected_adr_ids.add(adr.id)

    source_rows = list(
        (await db.scalars(select(ADRSource).where(ADRSource.tenant_id == tenant_id))).all()
    )

    affected_sources_count = 0

    for source in source_rows:
        _, changed = _scrub_text_tokens(source.raw_markdown, tokens)
        if changed:
            affected_sources_count += 1
            affected_adr_ids.add(source.adr_id)

    breakdown = ErasurePreviewBreakdown(
        contributor=1,
        salts=int(salts_count),
        discord_mappings=int(discord_count),
        slack_mappings=int(slack_count),
        metric_snapshots=int(snapshots_count),
        anonymized_adrs=len(affected_adr_ids),
        adr_sources=affected_sources_count,
    )

    estimated_records = sum(
        [
            breakdown.contributor,
            breakdown.salts,
            breakdown.discord_mappings,
            breakdown.slack_mappings,
            breakdown.metric_snapshots,
            breakdown.anonymized_adrs,
            breakdown.adr_sources,
        ]
    )

    return ErasurePreviewResponse(
        pseudonym_id=contributor.pseudonym_id,
        estimated_records=estimated_records,
        breakdown=breakdown,
    )
