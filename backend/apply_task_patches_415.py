"""Applies the edits TASK-415-1 needs in models.py and jira_processor.py.

Run once from the backend folder:  python apply_task_patches_415.py
Safe to run twice.
"""

from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent

MODEL_ANCHOR = (
    "    ai_summary: Mapped[Optional[str]] = mapped_column(Text)\n"
    "    changed_at: Mapped[datetime] = mapped_column(\n"
    "        DateTime(timezone=True), default=datetime.utcnow, nullable=False\n"
    "    )\n"
)
MODEL_NEW = (
    "    constraint_changes: Mapped[List[Dict[str, Any]]] = mapped_column(\n"
    "        JSONB, default=list, server_default=text(\"'[]'::jsonb\"), nullable=False\n"
    "    )\n"
    "    change_types: Mapped[List[str]] = mapped_column(\n"
    "        JSONB, default=list, server_default=text(\"'[]'::jsonb\"), nullable=False\n"
    "    )\n"
    "    volume_change_ratio: Mapped[Optional[float]] = mapped_column(Numeric(8, 4))\n"
    "    diff_elapsed_ms: Mapped[Optional[float]] = mapped_column(Numeric(10, 3))\n"
)

JIRA_IMPORT_ANCHOR = "from app.webhooks.metrics import record_dropped_stale_event\n"
JIRA_IMPORT_NEW = (
    "from app.requirements.lexical_diff import compute_lexical_diff, record_to_columns\n"
)

JIRA_OLD = (
    "                ac_version = AcceptanceCriteriaVersion(\n"
    "                    id=uuid.uuid4(),\n"
    "                    tenant_id=tenant_id,\n"
    "                    issue_id=existing_issue.id,\n"
    "                    version=next_v,\n"
    "                    raw_criteria_text=ac_text,\n"
    "                    content_hash=ac_hash,\n"
    "                    lexical_tokens_count=len(ac_text.split()),\n"
    "                    created_at=event_ts,\n"
    "                )\n"
    "                db.add(ac_version)\n"
)
JIRA_NEW = (
    "                previous_ac_text = existing_issue.acceptance_criteria\n"
    "                previous_version_id = (\n"
    "                    await db.execute(\n"
    "                        select(AcceptanceCriteriaVersion.id)\n"
    "                        .where(\n"
    "                            AcceptanceCriteriaVersion.issue_id == existing_issue.id,\n"
    "                            AcceptanceCriteriaVersion.tenant_id == tenant_id,\n"
    "                            AcceptanceCriteriaVersion.version == max_v,\n"
    "                        )\n"
    "                        .limit(1)\n"
    "                    )\n"
    "                ).scalar_one_or_none()\n\n" + JIRA_OLD + "                await db.flush()\n\n"
    "                # Stage-1 deterministic lexical & quantifier diff (TASK-415-1 / US-60)\n"
    "                if previous_ac_text:\n"
    "                    lexical = compute_lexical_diff(previous_ac_text, ac_text)\n"
    "                    if lexical.has_constraint_changes:\n"
    "                        db.add(\n"
    "                            RequirementChange(\n"
    "                                id=uuid.uuid4(),\n"
    "                                tenant_id=tenant_id,\n"
    "                                issue_id=existing_issue.id,\n"
    "                                from_version_id=previous_version_id,\n"
    "                                to_version_id=ac_version.id,\n"
    "                                changed_at=event_ts,\n"
    "                                **record_to_columns(lexical),\n"
    "                            )\n"
    "                        )\n"
)


def patch(file_name, marker, old, new, label):
    path = ROOT / file_name
    text = path.read_text(encoding="utf-8")
    if marker in text:
        print(f"[skip] {file_name}: {label} already applied")
        return True
    if text.count(old) != 1:
        print(f"[FAIL] {file_name}: {label} anchor found {text.count(old)} times")
        return False
    path.write_text(text.replace(old, new), encoding="utf-8")
    print(f"[ok]   {file_name}: {label}")
    return True


def main() -> int:
    ok = True
    ok &= patch(
        "app/db/models/models.py",
        "constraint_changes: Mapped",
        MODEL_ANCHOR,
        MODEL_NEW + MODEL_ANCHOR,
        "requirement_changes columns",
    )
    ok &= patch(
        "app/webhooks/jira_processor.py",
        "    Project,\n    RequirementChange,\n)",
        "    Project,\n)\n",
        "    Project,\n    RequirementChange,\n)\n",
        "RequirementChange import",
    )
    ok &= patch(
        "app/webhooks/jira_processor.py",
        "compute_lexical_diff, record_to_columns",
        JIRA_IMPORT_ANCHOR,
        JIRA_IMPORT_NEW + JIRA_IMPORT_ANCHOR,
        "import",
    )
    ok &= patch(
        "app/webhooks/jira_processor.py",
        "Stage-1 deterministic lexical",
        JIRA_OLD,
        JIRA_NEW,
        "AC diff hook",
    )
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
