# TASK-317-3 (SCRUM-574 / US-44): EXPLAIN Partition-Pruning, Backfill & Cross-Partition RLS Scenarios

## Scope
Verification suite for `STORY-317` (`US-44`) covering:
1. **`EXPLAIN (FORMAT JSON)` Partition Pruning**: Tenant vector similarity queries (`embedding_384` and `embedding_1536`) prune to the single tenant child partition (`anonymized_adrs_t_<tenant_hex>`).
2. **Backfill Idempotency**: `backfill_tenant_adr_partitions` creates missing child partitions once (and reports them in `dry_run=True` without DDL) and acts as a 0-DDL no-op on subsequent runs.
3. **Cross-Partition Direct-Table Negative RLS**: Direct `SELECT`, `UPDATE`, and `DELETE` by Tenant A targeting Tenant B's child partition return `0` rows under `FORCE ROW LEVEL SECURITY`, and direct `INSERT` is rejected.

---

## Scenario 1: Single-Partition Pruning on 384d & 1536d Vector Queries
- **Given** Tenant A and Tenant B each have provisioned `anonymized_adrs` child partitions with `approved` ADRs containing 384d and 1536d vectors.
- **When** `EXPLAIN (FORMAT JSON)` runs a cosine-distance (`<=>`) similarity query scoped to `tenant_id = :tid`.
- **Then** the execution plan scans only the querying tenant's child partition and prunes the sibling tenant's partition.

## Scenario 2: Cross-Partition Direct-Table RLS Negative Isolation
- **Given** an active RLS session for Tenant A (`get_tenant_db_context(tenant_a)`).
- **When** Tenant A executes direct SQL (`SELECT`, `UPDATE`, `DELETE`) against Tenant B's physical child partition `public.anonymized_adrs_t_<b_hex>`.
- **Then** `0` rows are returned/modified/deleted, and a direct `INSERT` targeting Tenant B's partition raises a database RLS/constraint error.

## Scenario 3: Backfill Idempotency
- **Given** one or more tenants in `tenants`.
- **When** `backfill_tenant_adr_partitions_with_connection` runs with `dry_run=True`, then `dry_run=False`, and then `dry_run=False` again.
- **Then** missing partitions are created once and the second `dry_run=False` invocation executes `0` DDL statements (`partitions_created == 0`).
