# ADR-011: Transactional Outbox and Valkey Streams

## Status

Implementation documented; formal approval is not recorded in the repository.

## Context

Publishing an event to a message broker separately from committing the corresponding PostgreSQL transaction creates a dual-write failure window. If the database mutation succeeds but event publication fails, downstream consumers may never receive the event. Conversely, publishing an event before the database transaction commits may expose a state change that is later rolled back.

M.A.N.T.A. uses PostgreSQL as the authoritative store for application data and Valkey Streams for asynchronous event distribution. The system therefore needs a reliable way to persist event publication intent together with the corresponding domain mutation, while allowing publication and consumption to happen asynchronously.

## Decision

Use the Transactional Outbox pattern to persist event records in PostgreSQL within the same transaction as their corresponding domain mutations.

A separate relay process reads committed, unpublished outbox records and publishes them to tenant-specific Valkey Streams. Published records are marked in PostgreSQL after successful stream publication.

Consumers process events from Valkey Streams and use idempotency and deduplication mechanisms where implemented to handle possible repeated delivery.

The delivery model is **at least once**, not exactly once. PostgreSQL remains the durable source of unpublished event records, while Valkey Streams provide asynchronous distribution to consumers.

## Detailed implementation

- **Outbox event creation:** `backend/app/outbox/service.py::record_outbox_event()` adds an `OutboxEvent` to the caller's active SQLAlchemy session. It does not commit the transaction; transaction ownership remains with the caller. This allows the domain mutation and its outbox record to be committed or rolled back together. The event record contains event metadata and payload, including identifiers such as event type, tenant ID, project ID, aggregate information, and occurrence time where supplied.

- **Domain mutation and transaction boundary:** Domain services stage outbox events using the same database session as the corresponding domain changes. For example, `record_deployment_failure_atomic()` updates deployment state and stages a `deployment.failed` event within the caller's transaction. The caller remains responsible for committing or rolling back the transaction.

- **Outbox relay:** `backend/app/outbox/relay.py` implements the relay worker. It discovers tenants with unpublished outbox events, enters the corresponding tenant database context through `get_tenant_db_context()`, and retrieves pending records in batches. Event claiming uses PostgreSQL row locking with `FOR UPDATE SKIP LOCKED` to support concurrent relay workers without blocking one another on the same claimed rows.

- **Stream publication:** The relay serializes outbox records and publishes them to tenant-specific Valkey Stream keys using `XADD`. The stream key follows the `tenant_stream:{tenant_id}` naming convention. Stream length is bounded using the configured approximate trimming limit.

- **Publication bookkeeping:** After successful publication, the relay marks the corresponding outbox records with `published_at` in PostgreSQL. Publication to Valkey and updating PostgreSQL are separate operations; they do not form a distributed transaction.

- **Tenant context and RLS:** Relay tenant discovery and processing use tenant database contexts. Outbox records remain subject to the applicable PostgreSQL Row-Level Security policies. The relay establishes tenant context when accessing tenant-scoped records.

- **Consumers:** `backend/app/outbox/consumer.py` provides shared stream-consumption functionality, including event parsing, dispatch, and idempotency-related handling. Application-specific handlers are implemented in consumer and worker modules. Deduplication and recovery behavior depends on the individual consumer implementation and should not be assumed to be identical across all handlers.

- **Runtime deployment:** `backend/docker-compose.yml` starts the relay as `python -m app.outbox.relay`. Valkey provides the Streams service. Consumers, workers, and the recovery sweeper run as separately configured runtime processes.

The outbox makes the intent to publish durable within the domain transaction. It does not make PostgreSQL and Valkey updates atomic. If the relay publishes an event successfully but fails before updating `published_at`, the same event may be published again during a later polling cycle. Consumers must therefore tolerate duplicate delivery.

## Alternatives considered

No alternatives are asserted here. Repository documentation explains the dual-write problem and the selected implementation, but does not establish a complete formal comparison of alternative messaging architectures.

## Consequences and trade-offs

- The domain mutation and corresponding outbox record share one PostgreSQL transaction. A successful commit persists both; a rollback removes both.
- Event publication is asynchronous and handled independently by the relay, reducing the need for domain operations to publish directly to Valkey.
- The outbox provides a durable record of events awaiting publication, allowing the relay to retry publication after transient failures.
- The relay introduces polling, database locking, publication bookkeeping, and operational monitoring requirements.
- At-least-once delivery means consumers may receive the same logical event more than once. Idempotency and deduplication are therefore important for preventing repeated side effects.
- PostgreSQL and Valkey do not participate in a shared atomic transaction. A failure between stream publication and publication bookkeeping can result in duplicate stream entries.
- Valkey Stream trimming limits retained stream history. Stream retention must not be treated as an unlimited event archive or as a replacement for the durable PostgreSQL outbox records.
- Outbox retention and cleanup must be managed separately from stream trimming.

## Security and reliability considerations

- Outbox records contain tenant-related identifiers and payloads. Access to these records must remain subject to the applicable tenant isolation controls.
- The relay must establish the correct tenant database context when accessing tenant-scoped outbox records.
- Tenant-specific stream keys provide logical separation of event streams, but key naming alone is not an authorization boundary. Access to Valkey must also be controlled through the service's configured security and network boundaries.
- Relay failures can result in delayed publication or duplicate delivery. The relay must be monitored for processing failures and growing unpublished-event backlogs.
- Consumers should use stable event identifiers and appropriate idempotency mechanisms to avoid repeating side effects when an event is delivered more than once.
- Recovery and deduplication guarantees depend on the specific consumer implementation. No universal exactly-once processing guarantee is claimed.
- PostgreSQL outbox retention and Valkey Stream trimming must be coordinated with the system's recovery and operational requirements.

## References

- `backend/app/outbox/service.py`
- `backend/app/outbox/relay.py`
- `backend/app/outbox/consumer.py`
- `backend/app/db/session.py`
- `backend/docker-compose.yml`
- `docs/transactional-outbox-pattern.md`
- `docs/outbox-relay-and-deduplication.md`
- Existing related record: `docs/adr/001-transactional-outbox.md`