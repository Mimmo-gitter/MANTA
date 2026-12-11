"""create_consume_invitation_function

Revision ID: a4f9c2e7b8d1
Revises: f7a2c8e1b4d9
Create Date: 2026-11-29 23:55:00.000000

Creates the SECURITY DEFINER RPC `consume_invitation(VARCHAR)` required by
`app.notifications.service.consume_invitation` to atomically validate and mark
single-use invitations under FORCE ROW LEVEL SECURITY.
"""

from typing import Sequence, Union

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "a4f9c2e7b8d1"
down_revision: Union[str, Sequence[str], None] = "f7a2c8e1b4d9"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute(
        """
        CREATE OR REPLACE FUNCTION consume_invitation(p_token_hash VARCHAR(64))
        RETURNS TABLE (
            r_status TEXT,
            r_id UUID,
            r_tenant_id UUID,
            r_email VARCHAR(255),
            r_role VARCHAR(32)
        )
        LANGUAGE plpgsql
        SECURITY DEFINER
        SET search_path = public, pg_temp
        AS $$
        DECLARE
            v_inv RECORD;
        BEGIN
            SELECT id, tenant_id, email, role, expires_at, used_at
            INTO v_inv
            FROM invitations
            WHERE token_hash = p_token_hash
            FOR UPDATE;

            IF NOT FOUND THEN
                RETURN QUERY SELECT
                    'not_found'::TEXT,
                    NULL::UUID,
                    NULL::UUID,
                    NULL::VARCHAR(255),
                    NULL::VARCHAR(32);
                RETURN;
            END IF;

            IF v_inv.used_at IS NOT NULL THEN
                RETURN QUERY SELECT
                    'used'::TEXT,
                    v_inv.id,
                    v_inv.tenant_id,
                    v_inv.email,
                    v_inv.role;
                RETURN;
            END IF;

            IF v_inv.expires_at <= now() THEN
                RETURN QUERY SELECT
                    'expired'::TEXT,
                    v_inv.id,
                    v_inv.tenant_id,
                    v_inv.email,
                    v_inv.role;
                RETURN;
            END IF;

            UPDATE invitations
            SET used_at = now()
            WHERE id = v_inv.id;

            RETURN QUERY SELECT
                'ok'::TEXT,
                v_inv.id,
                v_inv.tenant_id,
                v_inv.email,
                v_inv.role;
        END;
        $$;
        """
    )
    op.execute("REVOKE EXECUTE ON FUNCTION consume_invitation(VARCHAR) FROM PUBLIC;")
    op.execute("GRANT EXECUTE ON FUNCTION consume_invitation(VARCHAR) TO eng_app_user;")


def downgrade() -> None:
    op.execute("DROP FUNCTION IF EXISTS consume_invitation(VARCHAR);")
