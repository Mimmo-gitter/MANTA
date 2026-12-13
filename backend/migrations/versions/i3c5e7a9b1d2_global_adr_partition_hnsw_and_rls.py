"""global_adr_partition_hnsw_and_rls

Revision ID: i3c5e7a9b1d2
Revises: h2b4d6f8a0c1
Create Date: 2026-12-09 01:35:00.000000

Jira Requirements:
- SCRUM-611 / TASK-405-1 (US-52):
  1. Create dedicated `anonymized_adrs_global` LIST partition on `anonymized_adrs` for
     the sentinel global UUID (`00000000-0000-0000-0000-000000000000`).
  2. Add dedicated partial HNSW cosine indexes for `embedding_1536` (`idx_adr_global_emb1536`)
     and `embedding_384` (`idx_adr_global_emb384`) on `anonymized_adrs_global`.
  3. Enforce ENABLE + FORCE ROW LEVEL SECURITY on `anonymized_adrs_global` with permissive
     SELECT policy (`global_adr_read_policy`) allowing cross-tenant read access strictly to
     approved, sanitization-verified rows with `visibility = 'GLOBAL'` when an active tenant
     context (`app.current_tenant_id`) is set.
  4. Provide idempotent `publish_adr_to_global(UUID, UUID, UUID)` SECURITY DEFINER helper
     so authenticated tenants can safely promote verified ADRs into `anonymized_adrs_global`
     without leaking repository/commit provenance.
"""

from typing import Sequence, Union

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "i3c5e7a9b1d2"
down_revision: Union[str, Sequence[str], None] = "h2b4d6f8a0c1"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

GLOBAL_SENTINEL_UUID = "00000000-0000-0000-0000-000000000000"


def upgrade() -> None:
    # 1. Create dedicated GLOBAL LIST partition for sentinel UUID
    op.execute(
        f"""
        CREATE TABLE IF NOT EXISTS public.anonymized_adrs_global
        PARTITION OF public.anonymized_adrs
        FOR VALUES IN ('{GLOBAL_SENTINEL_UUID}');
        """
    )

    # 2. Separate HNSW cosine indexes (m=16, ef_construction=64) matching tenant partitions
    op.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_adr_global_emb1536
        ON public.anonymized_adrs_global
        USING hnsw (embedding_1536 vector_cosine_ops)
        WITH (m = 16, ef_construction = 64)
        WHERE embedding_1536 IS NOT NULL;
        """
    )
    op.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_adr_global_emb384
        ON public.anonymized_adrs_global
        USING hnsw (embedding_384 vector_cosine_ops)
        WITH (m = 16, ef_construction = 64)
        WHERE embedding_384 IS NOT NULL;
        """
    )

    # 3. FORCE RLS and permissive SELECT policy for visibility='GLOBAL' on parent + child partition
    op.execute("ALTER TABLE public.anonymized_adrs_global ENABLE ROW LEVEL SECURITY;")
    op.execute("ALTER TABLE public.anonymized_adrs_global FORCE ROW LEVEL SECURITY;")
    op.execute("REVOKE ALL ON public.anonymized_adrs_global FROM PUBLIC;")
    op.execute("GRANT SELECT ON public.anonymized_adrs_global TO eng_app_user;")

    op.execute("DROP POLICY IF EXISTS global_adr_read_policy ON public.anonymized_adrs;")
    op.execute(
        f"""
        CREATE POLICY global_adr_read_policy ON public.anonymized_adrs
            AS PERMISSIVE FOR SELECT
            TO eng_app_user
            USING (
                tenant_id = '{GLOBAL_SENTINEL_UUID}'::uuid
                AND visibility = 'GLOBAL'
                AND status = 'approved'
                AND sanitization_verified = TRUE
                AND NULLIF(current_setting('app.current_tenant_id', true), '') IS NOT NULL
            );
        """
    )

    op.execute("DROP POLICY IF EXISTS global_adr_read_policy ON public.anonymized_adrs_global;")
    op.execute(
        f"""
        CREATE POLICY global_adr_read_policy ON public.anonymized_adrs_global
            AS PERMISSIVE FOR SELECT
            TO eng_app_user
            USING (
                tenant_id = '{GLOBAL_SENTINEL_UUID}'::uuid
                AND visibility = 'GLOBAL'
                AND status = 'approved'
                AND sanitization_verified = TRUE
                AND NULLIF(current_setting('app.current_tenant_id', true), '') IS NOT NULL
            );
        """
    )

    # 4. Controlled SECURITY DEFINER helper for publishing verified tenant ADR into GLOBAL partition
    op.execute(
        f"""
        CREATE OR REPLACE FUNCTION public.publish_adr_to_global(
            p_tenant_id UUID,
            p_adr_id UUID,
            p_approved_by UUID DEFAULT NULL
        )
        RETURNS UUID
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
        DECLARE
            v_ctx_tenant UUID;
            v_src public.anonymized_adrs%ROWTYPE;
            v_global_tid CONSTANT UUID := '{GLOBAL_SENTINEL_UUID}'::uuid;
        BEGIN
            v_ctx_tenant := NULLIF(current_setting('app.current_tenant_id', true), '')::uuid;
            IF p_tenant_id IS NULL OR v_ctx_tenant IS NULL OR v_ctx_tenant <> p_tenant_id THEN
                RAISE EXCEPTION 'Tenant context mismatch for global ADR publication'
                    USING ERRCODE = 'insufficient_privilege';
            END IF;

            SELECT *
            INTO v_src
            FROM public.anonymized_adrs
            WHERE tenant_id = p_tenant_id
              AND id = p_adr_id
            FOR UPDATE;

            IF NOT FOUND THEN
                RAISE EXCEPTION 'ADR % not found in tenant %', p_adr_id, p_tenant_id
                    USING ERRCODE = 'no_data_found';
            END IF;

            IF v_src.status <> 'approved' OR v_src.sanitization_verified IS NOT TRUE THEN
                RAISE EXCEPTION 'Only approved and sanitization-verified ADRs may be published globally'
                    USING ERRCODE = 'check_violation';
            END IF;

            UPDATE public.anonymized_adrs
            SET visibility = 'GLOBAL',
                updated_at = now()
            WHERE tenant_id = p_tenant_id
              AND id = p_adr_id;

            INSERT INTO public.anonymized_adrs (
                tenant_id,
                id,
                project_id,
                source_repository_id,
                source_commit_sha,
                source_content_hash,
                title,
                decision_summary,
                architecture_pattern,
                visibility,
                status,
                sanitization_verified,
                approved_by,
                approved_at,
                created_at,
                updated_at,
                embedding_1536,
                embedding_384
            ) VALUES (
                v_global_tid,
                v_src.id,
                v_global_tid,
                NULL,
                NULL,
                NULL,
                v_src.title,
                v_src.decision_summary,
                v_src.architecture_pattern,
                'GLOBAL',
                'approved',
                TRUE,
                COALESCE(p_approved_by, v_src.approved_by),
                COALESCE(v_src.approved_at, now()),
                v_src.created_at,
                now(),
                v_src.embedding_1536,
                v_src.embedding_384
            )
            ON CONFLICT (tenant_id, id) DO UPDATE SET
                title = EXCLUDED.title,
                decision_summary = EXCLUDED.decision_summary,
                architecture_pattern = EXCLUDED.architecture_pattern,
                visibility = 'GLOBAL',
                status = 'approved',
                sanitization_verified = TRUE,
                approved_by = EXCLUDED.approved_by,
                approved_at = EXCLUDED.approved_at,
                updated_at = now(),
                embedding_1536 = EXCLUDED.embedding_1536,
                embedding_384 = EXCLUDED.embedding_384;

            RETURN v_src.id;
        END;
        $$;
        """
    )
    op.execute(
        "REVOKE ALL ON FUNCTION public.publish_adr_to_global(UUID, UUID, UUID) FROM PUBLIC;"
    )
    op.execute(
        "GRANT EXECUTE ON FUNCTION public.publish_adr_to_global(UUID, UUID, UUID) TO eng_app_user;"
    )


def downgrade() -> None:
    op.execute("DROP FUNCTION IF EXISTS public.publish_adr_to_global(UUID, UUID, UUID);")
    op.execute("DROP POLICY IF EXISTS global_adr_read_policy ON public.anonymized_adrs;")
    op.execute("DROP POLICY IF EXISTS global_adr_read_policy ON public.anonymized_adrs_global;")
    op.execute("DROP INDEX IF EXISTS public.idx_adr_global_emb384;")
    op.execute("DROP INDEX IF EXISTS public.idx_adr_global_emb1536;")
    op.execute("DROP TABLE IF EXISTS public.anonymized_adrs_global;")
