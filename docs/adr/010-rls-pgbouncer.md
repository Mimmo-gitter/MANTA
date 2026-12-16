# ADR-010: Tenant Isolation with PostgreSQL RLS and PgBouncer

## Status

Implementation documented; formal approval is not recorded in the repository.

## Context

M.A.N.T.A. stores tenant-owned application data in PostgreSQL and uses PgBouncer transaction pooling for runtime application connections. Because a client connection may be assigned different PostgreSQL server connections across transactions, tenant identity must be established within each transaction rather than relying on persistent connection-level state.

PostgreSQL Row-Level Security (RLS) provides a database-level enforcement mechanism for restricting access to tenant-owned rows. The tenant context must therefore be set consistently for every database operation that accesses tenant-scoped data.

## Decision

Use PostgreSQL Row-Level Security (RLS) as a database enforcement layer for tenant-owned tables. Establish `app.current_tenant_id` as a transaction-local setting within tenant database contexts.

Route runtime application database connections through PgBouncer using transaction pooling. Configure PgBouncer to execute `DISCARD ALL` after every transaction and disable prepared-statement caching in the application driver and pooler configuration.

Use a direct PostgreSQL connection for database migrations rather than routing schema changes through the transaction pooler.

## Detailed implementation

- **Application database sessions:** `backend/app/db/session.py` creates the asynchronous SQLAlchemy engine with asyncpg statement and prepared-statement caches disabled. The `get_tenant_db_context()` helper opens a transaction and executes `set_config('app.current_tenant_id', :tenant_id, true)` before yielding the database session. The third argument, `true`, makes the setting transaction-local.

- **RLS migration and policies:** Migration `backend/migrations/versions/5b1a7d8e2093_tenant_rls_and_eng_app_user.py` creates tenant-isolation policies using `current_setting('app.current_tenant_id', true)` and enables `FORCE ROW LEVEL SECURITY` on the applicable tenant-owned tables. The `USING` expression determines which existing rows are visible or can be targeted by operations such as `UPDATE` and `DELETE`. The `WITH CHECK` expression validates rows created or produced by `INSERT` and `UPDATE` operations.

- **Database roles and migration connections:** Runtime application connections use the `eng_app_user` role instead of the database owner account. The runtime role must not have superuser or `BYPASSRLS` privileges. The `MIGRATION_DATABASE_URL` is configured to connect directly to PostgreSQL for schema changes, keeping migration privileges separate from runtime application access.

- **PgBouncer configuration:** `infra/pgbouncer/pgbouncer.ini` configures `pool_mode = transaction`, `server_reset_query = DISCARD ALL`, `server_reset_query_always = 1`, and `max_prepared_statements = 0`. The `server_reset_query_always = 1` setting ensures that the reset query is executed after transactions in transaction-pooling mode. Pool sizing and timeout settings are also centralized in this configuration.

- **Runtime service connections:** `backend/docker-compose.yml` configures runtime application processes, including `app`, `worker`, `sweeper`, and `outbox-relay`, to use PgBouncer for database access. Keycloak and database migrations use direct PostgreSQL connections.

Tenant isolation and connection cleanup serve complementary purposes. The transaction-local tenant setting is automatically cleared when its transaction ends. PgBouncer's `DISCARD ALL` reset provides additional cleanup of PostgreSQL session state before a server connection is reused.

## Alternatives considered

No alternatives are asserted here. Repository evidence documents the selected implementation but does not establish a formal comparison of alternative designs.

## Consequences and trade-offs

- RLS enforces tenant-level row access restrictions at the database layer, including for queries that do not explicitly include an application-level tenant filter.
- Transaction pooling allows multiple client connections to share a smaller pool of PostgreSQL server connections.
- Tenant context must be established within the transaction that performs tenant-scoped database operations.
- Application code must avoid relying on session-level state that cannot safely persist across transactions in transaction-pooling mode.
- Prepared-statement caching is disabled in the application driver and PgBouncer configuration to avoid incompatibilities with the selected pooling setup.
- Executing `DISCARD ALL` after transactions adds connection-reset work but provides additional protection against residual session state.

## Security and reliability considerations

- Tenant policies use `current_setting('app.current_tenant_id', true)` to retrieve the transaction-local tenant context. If the setting is absent or empty, `NULLIF(..., '')::uuid` evaluates to `NULL`. Tenant comparisons therefore do not match tenant-owned rows, preventing access when no valid tenant context is established.
- `FORCE ROW LEVEL SECURITY` subjects table owners to RLS policies in addition to ordinary roles. PostgreSQL superusers and roles with the `BYPASSRLS` attribute remain exempt from RLS enforcement. Runtime application credentials must therefore not have either privilege.
- The runtime application role and migration/admin credentials must remain separate, with only the latter receiving the privileges required for schema changes.
- Tenant context must be derived from a trusted, authenticated tenant identity and established for each tenant-scoped transaction.
- PgBouncer's connection reset is defense in depth. It does not replace transaction-local tenant scoping or correct transaction management in application code.

## References

- `backend/app/db/session.py`
- `backend/migrations/versions/5b1a7d8e2093_tenant_rls_and_eng_app_user.py`
- `infra/pgbouncer/pgbouncer.ini`
- `backend/docker-compose.yml`
- `backend/.env.example`
- `docs/pgbouncer.md`
- Existing related record: `docs/adr/002-pgbouncer-rls-pooling.md`