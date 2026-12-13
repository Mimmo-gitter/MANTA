"""default_local_only_provision_tenant

Revision ID: b7e3c1a9f402
Revises: g1a7c3e9b5d2
Create Date: 2026-12-07 12:05:00.000000

Jira Requirements:
- TASK-401-1 (SCRUM-598): Switch default `ai_processing_mode` in `provision_tenant(...)`
  from `'cloud_zdr'` to `'local_only'` while preserving the 11-argument signature,
  `ensure_tenant_adr_partition`, SECURITY DEFINER, pinned search_path, and eng_app_user grants.
"""

from typing import Sequence, Union

from alembic import op

revision: str = "b7e3c1a9f402"
down_revision: Union[str, Sequence[str], None] = "g1a7c3e9b5d2"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _provision_tenant_sql(default_ai_mode: str) -> str:
    return f"""
        CREATE OR REPLACE FUNCTION provision_tenant(
            p_name VARCHAR(255),
            p_slug VARCHAR(64),
            p_admin_email VARCHAR(255),
            p_admin_name VARCHAR(255),
            p_allowed_domain VARCHAR(255) DEFAULT NULL,
            p_tier VARCHAR(32) DEFAULT 'starter',
            p_ai_processing_mode VARCHAR(32) DEFAULT '{default_ai_mode}',
            p_google_sub VARCHAR(255) DEFAULT NULL,
            p_tenant_id UUID DEFAULT NULL,
            p_user_id UUID DEFAULT NULL,
            p_industry VARCHAR(255) DEFAULT NULL
        )
        RETURNS TABLE (
            tenant_id UUID,
            user_id UUID,
            slug VARCHAR(64),
            admin_email VARCHAR(255)
        )
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
        DECLARE
            v_tenant_id UUID;
            v_user_id UUID;
            v_sub VARCHAR(255);
        BEGIN
            IF p_name IS NULL OR length(trim(p_name)) = 0 THEN
                RAISE EXCEPTION 'Tenant name cannot be empty' USING ERRCODE = 'check_violation';
            END IF;

            IF p_slug IS NULL OR length(trim(p_slug)) = 0 THEN
                RAISE EXCEPTION 'Tenant slug cannot be empty' USING ERRCODE = 'check_violation';
            END IF;

            IF p_admin_email IS NULL OR length(trim(p_admin_email)) = 0 THEN
                RAISE EXCEPTION 'Administrator email cannot be empty' USING ERRCODE = 'check_violation';
            END IF;

            IF p_admin_name IS NULL OR length(trim(p_admin_name)) = 0 THEN
                RAISE EXCEPTION 'Administrator name cannot be empty' USING ERRCODE = 'check_violation';
            END IF;

            v_tenant_id := COALESCE(p_tenant_id, gen_random_uuid());
            v_user_id := COALESCE(p_user_id, gen_random_uuid());
            v_sub := COALESCE(NULLIF(trim(p_google_sub), ''), 'admin:' || lower(trim(p_admin_email)));

            INSERT INTO tenants (
                id,
                slug,
                name,
                allowed_domain,
                industry,
                tier,
                status,
                max_projects,
                ai_processing_mode,
                retention_days,
                created_at,
                updated_at
            ) VALUES (
                v_tenant_id,
                lower(trim(p_slug)),
                trim(p_name),
                NULLIF(trim(p_allowed_domain), ''),
                NULLIF(trim(p_industry), ''),
                COALESCE(p_tier, 'starter'),
                'active',
                5,
                COALESCE(p_ai_processing_mode, '{default_ai_mode}'),
                90,
                now(),
                now()
            );

            PERFORM ensure_tenant_adr_partition(v_tenant_id);

            INSERT INTO users (
                id,
                tenant_id,
                email,
                full_name,
                google_sub,
                role,
                is_active,
                created_at,
                updated_at
            ) VALUES (
                v_user_id,
                v_tenant_id,
                lower(trim(p_admin_email)),
                trim(p_admin_name),
                v_sub,
                'TENANT_ADMIN',
                TRUE,
                now(),
                now()
            );

            IF EXISTS (SELECT 1 FROM roles WHERE id = 'TENANT_ADMIN') THEN
                INSERT INTO user_roles (user_id, tenant_id, role_id, assigned_at)
                VALUES (v_user_id, v_tenant_id, 'TENANT_ADMIN', now())
                ON CONFLICT DO NOTHING;
            END IF;

            RETURN QUERY
            SELECT
                v_tenant_id,
                v_user_id,
                lower(trim(p_slug))::VARCHAR(64),
                lower(trim(p_admin_email))::VARCHAR(255);
        END;
        $$;
    """


def upgrade() -> None:
    op.execute(_provision_tenant_sql("local_only"))
    op.execute(
        """
        REVOKE EXECUTE ON FUNCTION provision_tenant(
            VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, UUID, UUID, VARCHAR
        ) FROM PUBLIC;
        """
    )
    op.execute(
        """
        GRANT EXECUTE ON FUNCTION provision_tenant(
            VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, UUID, UUID, VARCHAR
        ) TO eng_app_user;
        """
    )


def downgrade() -> None:
    op.execute(_provision_tenant_sql("cloud_zdr"))
    op.execute(
        """
        REVOKE EXECUTE ON FUNCTION provision_tenant(
            VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, UUID, UUID, VARCHAR
        ) FROM PUBLIC;
        """
    )
    op.execute(
        """
        GRANT EXECUTE ON FUNCTION provision_tenant(
            VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, UUID, UUID, VARCHAR
        ) TO eng_app_user;
        """
    )
