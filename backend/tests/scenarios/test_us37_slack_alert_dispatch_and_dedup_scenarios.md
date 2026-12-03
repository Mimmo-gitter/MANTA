# US-37: `<5s` Slack Block Kit Alert Dispatch, Payload Fields & Duplicate Delivery Suppression Scenarios

**Task:** `SCRUM-549` (`TASK-309-2`: Write scenarios & pytest tests for `<5s` Slack dispatch, payload fields & duplicate delivery suppression)  
**Parent Story:** `SCRUM-509` (`STORY-309` — `US-37`: Real-Time Slack Blocker Alerts)  
**Assignee:** Matvii Yeromenko  
**Estimate:** 0.50 SP (`1h 00m` / `60m`)  
**Target Modules:** [`backend/app/notifications/slack_alerts.py`](../../app/notifications/slack_alerts.py), [`backend/app/notifications/dispatcher.py`](../../app/notifications/dispatcher.py), [`backend/app/outbox/consumer.py`](../../app/outbox/consumer.py)  
**Authoritative Pytest Suites:** [`backend/tests/test_slack_alert_dispatch_and_dedup.py`](../test_slack_alert_dispatch_and_dedup.py), [`backend/tests/test_notifications_and_pr_actions.py`](../test_notifications_and_pr_actions.py)

---

## 1. Objective & Scope

Validate that MANTA's Slack alert pipeline (`OutboxStreamConsumer` -> `dispatch_notifications` -> `handle_slack_alert` -> `post_slack_message`):
1. Dispatches Slack Block Kit alerts within the **`<5s` delivery budget** (`DELIVERY_DEADLINE_SECONDS = 5.0`), including bounded exponential backoff on transient `429`/`503` responses.
2. Formats **required Block Kit payload metadata** (`channel`, `text`, `blocks` header, summary section, `Project`, `Severity`, alert-specific fields for `DEPLOYMENT_FAILED`, `STALE_PR`, and `INCIDENT_SPIKE`, and the dashboard deep-link button).
3. Enforces **project-level channel resolution** (`Project.slack_channel_id` and tenant Slack bot token), skipping cleanly (`"no_channel"`, `"no_token"`) without outbound HTTP calls when unconfigured.
4. Guarantees **single Slack post per blocker event** under simulated outbox consumer redelivery (Tier-1 Redis dedup, Tier-2 PostgreSQL ledger dedup after Redis eviction, and per-channel `notif:sent:slack:{event_id}` marker on partial-failure retry).

---

## 2. QA Verification Scenarios

### Scenario 1: `<5s` End-to-End Slack Block Kit Dispatch & Required Payload Fields
- **Given:** A tenant with an active Slack bot token, a project with `slack_channel_id = "C0123456789"`, and a blocker outbox event (`deployment.failed`, `risk.detected` `STALE_PR`, or `risk.detected` `INCIDENT_SPIKE`).
- **When:** `OutboxStreamConsumer.process_message` invokes `dispatch_notifications` against a mocked Slack `chat.postMessage` transport (including a transient `429` retry).
- **Expected Result:**
  - Total elapsed dispatch time is strictly `< 5.0s`.
  - HTTP `POST https://slack.com/api/chat.postMessage` includes `Authorization: Bearer <bot_token>`, `channel == "C0123456789"`, fallback `text`, and `blocks`:
    - `header` block with alert title
    - `section` with summary and `Project` + `Severity` + event-specific metadata fields (`Environment`/`Commit` for `DEPLOYMENT_FAILED`; `PR`/`Idle` for `STALE_PR`; `Incidents`/`Window` for `INCIDENT_SPIKE`)
    - `actions` block containing `Open Project Dashboard` button with `/delivery-analytics?projectId={project_id}` URL.

### Scenario 2: Channel Resolution & Missing Configuration Guards
- **Given:** A project with `slack_channel_id = None` (or a missing project / missing Slack bot credentials).
- **When:** `handle_slack_alert` executes.
- **Expected Result:**
  - Returns `"no_channel"` (or `"no_token"`) and makes **0** outbound HTTP calls to Slack.

### Scenario 3: Single Slack Post Under Simulated Outbox Consumer Redelivery
- **Given:** A blocker event `E1` consumed via `OutboxStreamConsumer.process_message`.
- **When:** `E1` is redelivered under three failure/redelivery modes:
  1. **Tier-1 Redis redelivery:** `process_message` is called again with the same `event_id` while the Redis dedup key is present.
  2. **Tier-2 DB fallback redelivery:** Redis dedup keys are evicted/cleared, and `process_message` is called again with the same `event_id` while `processed_outbox_events` holds `E1`.
  3. **Partial-failure channel retry:** Slack succeeds on attempt 1 while FCM raises `FcmTransientError`, then the consumer redelivers `E1`.
- **Expected Result:**
  - In all three modes, `chat.postMessage` receives **exactly 1 HTTP POST** for `E1`.
  - Tier-1 returns `status="duplicate_redis"`, Tier-2 returns `status="duplicate_postgres"`, and partial-failure retry returns `outcomes["slack"] == "already_sent"` while `outcomes["fcm"] == "sent"`.

---

## 3. Acceptance Criteria Traceability

| Acceptance Criterion | Scenario(s) | Automated Pytest Verification |
| --- | --- | --- |
| `<5s` Slack Block Kit dispatch & required payload metadata | Scenario 1 | `test_slack_block_kit_dispatch_within_5s_and_required_payload_fields`, `test_slack_gives_up_with_transient_error_inside_deadline` |
| Channel resolution & unconfigured guards | Scenario 2 | `test_slack_channel_resolution_and_missing_config_guards`, `test_slack_handler_skips_when_project_has_no_channel` |
| Single Slack post per blocker event under outbox consumer redelivery | Scenario 3 | `test_single_slack_post_under_redis_and_db_redelivery`, `test_single_slack_post_when_fcm_fails_and_consumer_retries` |
