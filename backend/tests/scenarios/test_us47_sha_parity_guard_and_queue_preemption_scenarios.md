# TASK-321-2 (SCRUM-586 / STORY-321 / US-47): SHA Parity Guard, Queue Preemption & Post-Reindex Pass Scenarios

## Scope
QA scenarios and automated pytest integration tests for `US-47` (`TASK-321-2`):
1. **Stale SHA Mismatch Abort (`HTTP 409`)**: Refactoring analysis aborts with `409 Conflict` when the persisted `ScipIndex.commit_sha` differs from the repository's `head_sha` (or when no `ScipIndex` exists).
2. **`arq:queue:high` Queue Preemption**: On SHA mismatch, `scip.index` is enqueued onto `arq:queue:high` and is fetched/dispatched by the worker **ahead of** existing `arq:queue:default` backlog jobs.
3. **Post-Reindex Parity Pass (`HTTP 200`)**: Once the high-priority `scip.index` job updates `ScipIndex.commit_sha == head_sha`, re-running refactoring analysis passes the parity guard and returns `HTTP 200`.

---

## Scenario 1: Stale SHA Mismatch Aborts with HTTP 409 and Skips Analysis
- **Given** a repository with `head_sha = <sha_2>` and a persisted `ScipIndex` at `commit_sha = <sha_1>` (`sha_1 != sha_2`).
- **When** a `developer` or `admin` calls `POST /api/v1/projects/{project_id}/refactoring/analyze`.
- **Then** the API returns `409 Conflict` with `detail.code == "SCIP_INDEX_STALE"`, `indexed_sha == sha_1`, `head_sha == sha_2`, and `queued == true`.
- **And** `execute_refactoring_analysis` is NOT invoked and `0` `CodeAnalysis` rows are created.

## Scenario 2: `arq:queue:high` Preempts `arq:queue:default` Backlog
- **Given** `N` default-priority jobs (e.g. `10` `webhook.process` jobs) are already queued in `arq:queue:default`.
- **When** the `409` parity guard enqueues `scip.index` onto `arq:queue:high`.
- **Then** `fetch_next_job(redis)` returns the `scip.index` job from `arq:queue:high` **before** any of the `10` `arq:queue:default` jobs.
- **And** `ack_job` leaves `arq:queue:high` empty while all `10` default jobs remain intact in `arq:queue:default`.

## Scenario 3: Post-Reindex Parity Pass Returns HTTP 200
- **Given** the preemptive `scip.index` job completes and updates `ScipIndex.commit_sha = <sha_2>`.
- **When** the client retries `POST /api/v1/projects/{project_id}/refactoring/analyze`.
- **Then** the parity guard passes (`indexed_sha == head_sha == <sha_2>`), `CodeAnalysis` is persisted, and the API returns `HTTP 200 OK` with `scip_parity.in_sync == true`.
