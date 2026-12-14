# ADR-001: Transactional Outbox Pattern for Webhook Delivery

- **Status:** Accepted
- **Date:** 2026-12-06
- **Author:** Alex Rivera <dev@example.com> (internal node 10.0.42.15)

## Context

Under bursty GitHub, Jira, and ArgoCD webhook traffic, directly publishing events to Valkey Streams after acknowledging an HTTP webhook request created a dual-write window. Whenever Valkey restarted or experienced transient network drops, events committed to PostgreSQL were silently lost before reaching downstream workers and notification consumers.

## Decision

We adopt the Transactional Outbox pattern backed by PostgreSQL and Valkey Streams:

1. Incoming webhooks are verified (HMAC-SHA256) and staged into `webhook_events` and `outbox_events` inside a single tenant-RLS PostgreSQL transaction before returning `202 Accepted`.
2. A dedicated `outbox-relay` daemon polls committed outbox rows and publishes them to per-tenant Valkey Streams (`tenant_stream:{tenant_id}`).
3. A `recovery-sweeper` reclaims any stalled `staged` events whose best-effort enqueue failed, ensuring eventual delivery even across broker outages.
4. Downstream consumers (including `notification-consumer` for Slack and FCM alerts) enforce two-tier deduplication (Valkey + PostgreSQL) to guarantee idempotent at-least-once processing.

## Consequences

### Positive
- Zero silent event loss across Valkey restarts or transient worker crashes.
- Webhook intake latency remains predictable because external API calls and heavy processing happen asynchronously.
- Full replay and Dead-Letter Queue (DLQ) visibility for poison payloads.

### Trade-offs
- Adds slight end-to-end delivery latency (~50–200 ms) compared to synchronous dispatch.
- Requires monitoring outbox lag, sweeper heartbeats, and consumer group pending entries.
