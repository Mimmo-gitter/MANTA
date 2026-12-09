"""Applies the small edits TASK-403-1 (main.py, worker.py) need in existing files.

Run once from the backend folder:  python apply_task_patches_403_415.py
Safe to run twice: every edit checks whether it was already applied.
"""

from pathlib import Path
import sys

EDITS = []


def add_edit(file_name, marker, anchor, new_text, where="before"):
    EDITS.append((file_name, marker, anchor, new_text, where))


# main.py: register reconciliation router
add_edit(
    "app/main.py",
    "reconciliation_router",
    "from app.slack_mappings import slack_mappings_router\n",
    "from app.reconciliation import reconciliation_router\n",
    "before",
)
add_edit(
    "app/main.py",
    "app.include_router(reconciliation_router)",
    "app.include_router(slack_mappings_router)\n",
    "app.include_router(reconciliation_router)\n",
    "after",
)

# worker.py: route reconciliation.run jobs
add_edit(
    "workers/worker.py",
    'job_type == "reconciliation.run"',
    '        if job_type == "adr.extract":\n',
    '        if job_type == "reconciliation.run":\n'
    "            from .reconciliation import process_reconciliation_job\n\n"
    "            return await process_reconciliation_job(parsed_payload)\n\n",
    "before",
)

# worker.py: ARQ entrypoint + 6-hour cron
add_edit(
    "workers/worker.py",
    "async def run_reconciliation_arq",
    "def _build_default_cron_jobs() -> list[Any]:\n",
    "async def run_reconciliation_arq(ctx: dict[str, Any]) -> dict[str, Any]:\n"
    '    """ARQ scheduled 6-hour GitHub/Jira reconciliation entrypoint (TASK-403-1)."""\n'
    "    from .reconciliation import run_reconciliation_cron\n\n"
    "    return await run_reconciliation_cron(ctx)\n\n\n",
    "before",
)

# worker.py: daemon loop
add_edit(
    "workers/worker.py",
    "run_reconciliation_loop",
    '        logger.info(\n            "Worker daemon %s started (in-flight list: %s)"',
    "        from .reconciliation import run_reconciliation_loop\n\n"
    "        reconciliation_task = asyncio.create_task(\n"
    "            run_reconciliation_loop(stop_event, redis=redis_client, worker_id=worker_id)\n"
    "        )\n",
    "before",
)
add_edit(
    "workers/worker.py",
    "reconciliation_task: asyncio.Task",
    "    blocker_task: asyncio.Task[int] | None = None\n",
    "    reconciliation_task: asyncio.Task[int] | None = None\n",
    "after",
)


def main() -> int:
    root = Path(__file__).resolve().parent
    failed = False
    for file_name, marker, anchor, new_text, where in EDITS:
        if not new_text:
            continue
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
        text = (
            text.replace(anchor, new_text + anchor)
            if where == "before"
            else text.replace(anchor, anchor + new_text)
        )
        path.write_text(text, encoding="utf-8")
        print(f"[ok]   {file_name}: {marker[:40]}")

    # cron job + functions list need in-place replacement (not insertion)
    worker = root / "workers/worker.py"
    text = worker.read_text(encoding="utf-8")
    if 'name="provider_reconciliation_6h"' not in text:
        old = "            run_at_startup=False,\n        )\n    ]\n"
        new = (
            "            run_at_startup=False,\n        ),\n"
            "        arq_cron(\n"
            "            run_reconciliation_arq,\n"
            '            name="provider_reconciliation_6h",\n'
            "            hour={0, 6, 12, 18},\n"
            "            minute={0},\n"
            "            second=0,\n"
            "            unique=True,\n"
            "            timeout=3600,\n"
            "            run_at_startup=False,\n"
            "        ),\n    ]\n"
        )
        if text.count(old) == 1:
            text = text.replace(old, new)
            print("[ok]   workers/worker.py: 6h cron")
        else:
            print("[FAIL] workers/worker.py: cron anchor")
            failed = True
    if "        run_reconciliation_arq,\n    ]" not in text:
        old = "        run_blocker_detector_arq,\n    ]\n    cron_jobs"
        if text.count(old) == 1:
            text = text.replace(
                old,
                "        run_blocker_detector_arq,\n        run_reconciliation_arq,\n    ]\n    cron_jobs",
            )
            print("[ok]   workers/worker.py: functions list")
        else:
            print("[FAIL] workers/worker.py: functions anchor")
            failed = True
    old_loop = "        for bg_task in (blocker_task, heartbeat_task):\n"
    if "(blocker_task, reconciliation_task, heartbeat_task)" not in text:
        if text.count(old_loop) == 1:
            text = text.replace(
                old_loop,
                "        for bg_task in (blocker_task, reconciliation_task, heartbeat_task):\n",
            )
            print("[ok]   workers/worker.py: shutdown loop")
        else:
            print("[FAIL] workers/worker.py: shutdown anchor")
            failed = True
    worker.write_text(text, encoding="utf-8")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
