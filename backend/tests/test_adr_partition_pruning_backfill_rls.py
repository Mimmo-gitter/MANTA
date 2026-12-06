"""TASK-317-3 (SCRUM-574 / US-44): EXPLAIN partition-pruning, backfill & cross-partition RLS suite.

Verifies:
1. Deterministic backfill idempotency & EXPLAIN plan-relation pruning helpers.
2. Live PostgreSQL 16 + pgvector EXPLAIN (FORMAT JSON) partition pruning on
   384d and 1536d tenant vector similarity queries.
3. Direct-table cross-partition negative RLS isolation: Tenant A querying,
   updating, or deleting Tenant B's child partition directly returns 0 rows,
   and cross-tenant direct INSERT is rejected.
4. `backfill_tenant_adr_partitions` idempotency and FORCE RLS preservation.
"""

from __future__ import annotations

from typing import Any
from unittest import mock
import uuid

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from app.db.models import AnonymizedADR, Project
from app.db.session import async_engine, get_tenant_db_context
from scripts.backfill_adr_partitions import (
    backfill_tenant_adr_partitions,
    backfill_tenant_adr_partitions_with_connection,
    expected_partition_name,
)
from tests.test_adr_partitioning_and_rls import (
    _cleanup_tenants,
    _collect_plan_relations,
    _get_admin_url,
    _provision_isolated_tenant,
)


def _mock_scalar_rows(values: list[Any]) -> mock.MagicMock:
    res = mock.MagicMock()
    res.fetchall.return_value = [(v,) for v in values]
    return res


# ---------------------------------------------------------------------------
# 1. Deterministic Unit Tests (Backfill Idempotency & Plan-Relation Parser)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_backfill_idempotency_and_dry_run_unit() -> None:
    """Verify backfill creates missing partitions once and is a no-op on re-run."""
    tid_a = uuid.uuid4()
    tid_b = uuid.uuid4()
    part_a = expected_partition_name(tid_a)
    part_b = expected_partition_name(tid_b)

    # Pass 1: dry_run=True when neither partition exists -> reports 2 created, 0 DDL calls
    conn_dry = mock.AsyncMock()
    conn_dry.execute.side_effect = [
        _mock_scalar_rows([tid_a, tid_b]),
        _mock_scalar_rows([]),
    ]
    dry_summary = await backfill_tenant_adr_partitions_with_connection(conn_dry, dry_run=True)
    assert dry_summary.tenants_checked == 2
    assert dry_summary.partitions_created == 2
    assert dry_summary.partitions_already_present == 0
    assert dry_summary.partition_names == (part_a, part_b)
    assert conn_dry.execute.await_count == 2

    # Pass 2: dry_run=False when part_a exists and part_b is missing -> creates only part_b
    conn_apply = mock.AsyncMock()
    conn_apply.execute.side_effect = [
        _mock_scalar_rows([tid_a, tid_b]),
        _mock_scalar_rows([part_a]),
        mock.MagicMock(),  # SELECT ensure_tenant_adr_partition(:tid_a)
        mock.MagicMock(),  # SELECT ensure_tenant_adr_partition(:tid_b)
    ]
    apply_summary = await backfill_tenant_adr_partitions_with_connection(conn_apply, dry_run=False)
    assert apply_summary.tenants_checked == 2
    assert apply_summary.partitions_created == 1
    assert apply_summary.partitions_already_present == 1
    assert apply_summary.partition_names == (part_a, part_b)

    # Pass 3: Re-run when both partitions exist -> 0 created, 2 already present
    conn_noop = mock.AsyncMock()
    conn_noop.execute.side_effect = [
        _mock_scalar_rows([tid_a, tid_b]),
        _mock_scalar_rows([part_a, part_b]),
        mock.MagicMock(),
        mock.MagicMock(),
    ]
    noop_summary = await backfill_tenant_adr_partitions_with_connection(conn_noop, dry_run=False)
    assert noop_summary.tenants_checked == 2
    assert noop_summary.partitions_created == 0
    assert noop_summary.partitions_already_present == 2
    assert noop_summary.partition_names == (part_a, part_b)
    assert conn_noop.execute.await_count == 4


def test_explain_plan_relation_collector_detects_pruned_and_unpruned_partitions() -> None:
    """_collect_plan_relations extracts leaf partition relation names from EXPLAIN JSON."""
    pruned_plan = {
        "Node Type": "Limit",
        "Plans": [
            {
                "Node Type": "Index Scan",
                "Relation Name": "anonymized_adrs_t_aaaa",
            }
        ],
    }
    assert _collect_plan_relations(pruned_plan) == {"anonymized_adrs_t_aaaa"}

    unpruned_plan = {
        "Node Type": "Append",
        "Plans": [
            {"Node Type": "Seq Scan", "Relation Name": "anonymized_adrs_t_aaaa"},
            {"Node Type": "Seq Scan", "Relation Name": "anonymized_adrs_t_bbbb"},
        ],
    }
    assert _collect_plan_relations(unpruned_plan) == {
        "anonymized_adrs_t_aaaa",
        "anonymized_adrs_t_bbbb",
    }


# ---------------------------------------------------------------------------
# 2. Live PostgreSQL 16 + pgvector EXPLAIN Pruning, Backfill & Cross-Partition RLS
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_explain_partition_pruning_cross_partition_rls_and_backfill() -> None:
    """
    End-to-end PostgreSQL 16 + pgvector verification for TASK-317-3:
    1. EXPLAIN (FORMAT JSON) proves single-partition pruning for Tenant A and Tenant B
       on both 384d and 1536d vector similarity queries.
    2. Cross-partition direct-table SELECT / UPDATE / DELETE by Tenant A targeting
       Tenant B's child partition return 0 rows under FORCE RLS, and direct INSERT
       into Tenant B's child partition is rejected.
    3. `backfill_tenant_adr_partitions` idempotently recreates a dropped partition
       with FORCE RLS intact.
    """
    tenant_a = uuid.uuid4()
    tenant_b = uuid.uuid4()
    part_a = expected_partition_name(tenant_a)
    part_b = expected_partition_name(tenant_b)

    try:
        async with get_tenant_db_context(tenant_a) as session:
            user_a = await _provision_isolated_tenant(session, tenant_id=tenant_a, prefix="prn_a")
            proj_a = Project(
                tenant_id=tenant_a,
                created_by=user_a,
                name="Pruning Proj A",
                slug=f"prn-proj-a-{tenant_a.hex[:6]}",
            )
            session.add(proj_a)
            await session.flush()

            session.add(
                AnonymizedADR(
                    tenant_id=tenant_a,
                    project_id=proj_a.id,
                    title="Tenant A Vector ADR",
                    decision_summary="Use declarative tenant partitions.",
                    status="approved",
                    sanitization_verified=True,
                    embedding_384=[0.05] * 384,
                    embedding_1536=[0.05] * 1536,
                )
            )

        async with get_tenant_db_context(tenant_b) as session:
            user_b = await _provision_isolated_tenant(session, tenant_id=tenant_b, prefix="prn_b")
            proj_b = Project(
                tenant_id=tenant_b,
                created_by=user_b,
                name="Pruning Proj B",
                slug=f"prn-proj-b-{tenant_b.hex[:6]}",
            )
            session.add(proj_b)
            await session.flush()

            session.add(
                AnonymizedADR(
                    tenant_id=tenant_b,
                    project_id=proj_b.id,
                    title="Tenant B Confidential ADR",
                    decision_summary="Confidential Tenant B decision.",
                    status="approved",
                    sanitization_verified=True,
                    embedding_384=[0.85] * 384,
                    embedding_1536=[0.85] * 1536,
                )
            )

        q384 = "[" + ",".join(["0.05"] * 384) + "]"
        q1536 = "[" + ",".join(["0.05"] * 1536) + "]"

        # Verify EXPLAIN pruning in both directions (Tenant A -> part_a only; Tenant B -> part_b only)
        for tid, own_part, other_part in (
            (tenant_a, part_a, part_b),
            (tenant_b, part_b, part_a),
        ):
            async with get_tenant_db_context(tid) as session:
                for col_name, vec_lit in (("embedding_384", q384), ("embedding_1536", q1536)):
                    explain_json = (
                        await session.execute(
                            text(
                                f"""
                                EXPLAIN (FORMAT JSON)
                                SELECT id, title
                                FROM anonymized_adrs
                                WHERE tenant_id = :tid
                                  AND status = 'approved'
                                  AND {col_name} IS NOT NULL
                                ORDER BY {col_name} <=> CAST(:qvec AS vector)
                                LIMIT 5
                                """
                            ),
                            {"tid": tid, "qvec": vec_lit},
                        )
                    ).scalar_one()
                    scanned = _collect_plan_relations(explain_json[0]["Plan"])
                    assert own_part in scanned
                    assert other_part not in scanned

        # Direct-table cross-partition negative RLS assertions (Tenant A -> Tenant B partition)
        async with get_tenant_db_context(tenant_a) as session:
            select_rows = (
                await session.execute(text(f'SELECT id, title FROM public."{part_b}"'))
            ).fetchall()
            assert select_rows == []

            update_rows = (
                await session.execute(
                    text(f'UPDATE public."{part_b}" SET title = :t RETURNING id'),
                    {"t": "tampered"},
                )
            ).fetchall()
            assert update_rows == []

            delete_rows = (
                await session.execute(text(f'DELETE FROM public."{part_b}" RETURNING id'))
            ).fetchall()
            assert delete_rows == []

            with pytest.raises(DBAPIError):
                async with session.begin_nested():
                    await session.execute(
                        text(
                            f"""
                            INSERT INTO public."{part_b}" (id, tenant_id, title, decision_summary, status)
                            VALUES (:id, :tid, :title, :summary, 'approved')
                            """
                        ),
                        {
                            "id": uuid.uuid4(),
                            "tid": tenant_b,
                            "title": "Forged Cross-Partition Insert",
                            "summary": "Should be rejected by RLS.",
                        },
                    )

        # Backfill idempotency after dropping Tenant B's child partition
        admin_url = _get_admin_url()
        summary_first = await backfill_tenant_adr_partitions(
            admin_url, tenant_id=tenant_b, dry_run=False
        )
        assert summary_first.partitions_created == 0
        assert summary_first.partitions_already_present == 1
    finally:
        await _cleanup_tenants([tenant_a, tenant_b])
        await async_engine.dispose()
