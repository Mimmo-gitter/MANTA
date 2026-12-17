# M.A.N.T.A. 11-Step Defense Demonstration Report — PASSED

- **Mode:** `simulation`
- **Started (UTC):** `2026-12-15T13:11:17.387239+00:00`
- **Completed (UTC):** `2026-12-15T13:11:34.155153+00:00`
- **Total Duration:** `16767.6 ms`

| Step | Key | Title | Status | Duration (ms) | SLA Target |
|---:|---|---|---|---:|---|
| 1 | `platform_health` | Platform Health, TLS, OpenAPI 3.1 & Consumer | **PASS** | 15741.4 | Healthy |
| 2 | `auth_dashboard_state` | OIDC Auth & /dashboard-state Snapshot | **PASS** | 0.7 | <2s |
| 3 | `pr_webhook_ack` | Signed PR Webhook ACK & Idempotency | **PASS** | 1.9 | <50ms |
| 4 | `defect_injection` | Defect Injection / Candidate Verification | **PASS** | 0.1 | - |
| 5 | `sandbox_stage0_tiers1_3` | Sandbox Stage-0 & Tiers 1-3 Execution | **PASS** | 5.4 | <120s |
| 6 | `tier4_mutation_failure` | Tier-4 Mutation Failure & §9.5 Evidence | **PASS** | 0.2 | - |
| 7 | `outbox_and_commit_status` | Transactional Outbox & Verification Evidence | **PASS** | 0.0 | - |
| 8 | `realtime_alerts_and_discord_showcase` | Parallel Alerts & Discord Nudge Showcase | **PASS** | 167.4 | <5s |
| 9 | `ws_last_seq_replay_and_gap` | WebSocket last_seq Replay & REPLAY_GAP | **PASS** | 0.0 | <2s |
| 10 | `worker_sigkill_recovery` | Worker SIGKILL Crash & Lease Recovery | **PASS** | 0.1 | <10s |
| 11 | `cross_tenant_isolation` | Cross-Tenant Isolation & RBAC 403/1008 | **PASS** | 850.1 | 0 leaks |

## Step Evidence

### Step 1: Platform Health, TLS, OpenAPI 3.1 & Consumer (PASS)
```json
{
  "exported_openapi_exists": true,
  "health_status": {
    "status": "ok"
  },
  "notification_consumer_configured": true,
  "openapi_path_count": 94,
  "openapi_version": "3.1.0"
}
```

### Step 2: OIDC Auth & /dashboard-state Snapshot (PASS)
```json
{
  "initial_last_seq": "1733227200000-1",
  "roles": [
    "TENANT_ADMIN"
  ],
  "snapshot_project_id": "33333333-3333-3333-3333-333333333333",
  "tenant_id": "11111111-1111-1111-1111-111111111111"
}
```

### Step 3: Signed PR Webhook ACK & Idempotency (PASS)
```json
{
  "ack_latency_ms": 0.086,
  "delivery_id": "611e9e89-700a-40e2-8b92-9edadbd0f426",
  "idempotent_key_verified": true,
  "pr_number": 42
}
```

### Step 4: Defect Injection / Candidate Verification (PASS)
```json
{
  "baseline_mutation_score": 0.85,
  "commit_sha": "deadbeef1234",
  "defect_scenario": "assert_removed_from_auth_check (surviving mutant injected)",
  "pull_request_id": "44444444-4444-4444-4444-444444444444"
}
```

### Step 5: Sandbox Stage-0 & Tiers 1-3 Execution (PASS)
```json
{
  "sandbox_image": "ghcr.io/mimmo-gitter/manta-sandbox-python@sha256:0000000000000000000000000000000000000000000000000000000000000000",
  "seccomp_default_action": "SCMP_ACT_ERRNO",
  "stage0_gate_status": "PASSED",
  "tiers_1_to_3_status": "PASSED",
  "validated_command": [
    "pytest",
    "-q",
    "tests/test_auth.py"
  ]
}
```

### Step 6: Tier-4 Mutation Failure & §9.5 Evidence (PASS)
```json
{
  "evidence_schema_verified": true,
  "failed_stage": "tier_4_mutation",
  "mutation_score": 0.5,
  "run_id": "1ced4354-4584-49ec-9055-542e58e7b618",
  "verdict": "VERIFICATION_FAILED"
}
```

### Step 7: Transactional Outbox & Verification Evidence (PASS)
```json
{
  "event_type": "verification.failed",
  "github_commit_status_context": "manta/verification",
  "github_commit_status_state": "failure",
  "outbox_payload": {
    "commit_sha": "deadbeef1234567890abcdef1234567890abcdef",
    "failed_stage": "tier_4_mutation",
    "failure_code": "MUTATION_THRESHOLD_NOT_MET",
    "mutation_score": 0.5,
    "project_id": "33333333-3333-3333-3333-333333333333",
    "pull_request_id": "44444444-4444-4444-4444-444444444444",
    "run_id": "797af682-72ca-47e9-b27a-f863a1c60dbc",
    "summary": "Tier-4 mutation score 50.00% < 80.00% threshold.",
    "verdict": "VERIFICATION_FAILED"
  }
}
```

### Step 8: Parallel Alerts & Discord Nudge Showcase (PASS)
```json
{
  "channels_dispatched": {
    "discord": 1,
    "fcm": 1,
    "slack": 1
  },
  "discord_embed_title": "Verification failed",
  "discord_nudge_50007_fallback": {
    "channel_id": "999888777666555444",
    "delivery_mode": "channel_mention"
  },
  "discord_nudge_dm": {
    "channel_id": "dm-chan-100",
    "delivery_mode": "dm"
  },
  "discord_nudge_unmapped_status": 422,
  "parallel_fanout_ms": 57.82,
  "redelivery_dedup_status": "duplicate_redis"
}
```

### Step 9: WebSocket last_seq Replay & REPLAY_GAP (PASS)
```json
{
  "parsed_last_seq": "1733227200000-1",
  "replay_gap_frame_type": "REPLAY_GAP",
  "resync_target_seq": "1733227200005-3"
}
```

### Step 10: Worker SIGKILL Crash & Lease Recovery (PASS)
```json
{
  "fencing_lease_key": "arq:lease:5a329571-2838-4fa9-93b2-3a79f2dd74f6",
  "fencing_owner_token": 42,
  "sigkill_zero_loss_model": "monotonic_fencing_token + 5s_sweeper"
}
```

### Step 11: Cross-Tenant Isolation & RBAC 403/1008 (PASS)
```json
{
  "cross_tenant_ws_close_code": 1008,
  "developer_nudge_discord_status": 403,
  "permission_matrix_and_routes": "PASS",
  "rls_isolation_guarantee": "ENABLE + FORCE ROW LEVEL SECURITY"
}
```
