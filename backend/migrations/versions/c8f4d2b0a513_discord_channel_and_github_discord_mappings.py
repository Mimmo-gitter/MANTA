"""discord_channel_and_github_discord_mappings

Revision ID: c8f4d2b0a513
Revises: b7e3c1a9f402
Create Date: 2026-12-07 12:10:00.000000

Jira Requirements:
- TASK-424-1: add nullable `projects.discord_channel_id` and create the tenant-scoped
  `github_discord_mappings` table (GitHub login -> Discord user snowflake id) with
  ENABLE + FORCE ROW LEVEL SECURITY, `tenant_isolation_policy` and eng_app_user grants.
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "c8f4d2b0a513"
down_revision: Union[str, Sequence[str], None] = "b7e3c1a9f402"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("projects", sa.Column("discord_channel_id", sa.String(length=64), nullable=True))

    op.create_table(
        "github_discord_mappings",
        sa.Column(
            "id",
            sa.UUID(as_uuid=True),
            server_default=sa.text("gen_random_uuid()"),
            nullable=False,
        ),
        sa.Column("tenant_id", sa.UUID(as_uuid=True), nullable=False),
        sa.Column("github_login", sa.String(length=255), nullable=False),
        sa.Column("discord_user_id", sa.String(length=64), nullable=False),
        sa.Column(
            "created_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.Column(
            "updated_at",
            sa.DateTime(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.ForeignKeyConstraint(["tenant_id"], ["tenants.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("tenant_id", "github_login", name="uq_github_discord_tenant_login"),
    )
    op.create_index(
        "idx_github_discord_mappings_tenant_id",
        "github_discord_mappings",
        ["tenant_id"],
        unique=False,
    )

    op.execute("ALTER TABLE github_discord_mappings ENABLE ROW LEVEL SECURITY;")
    op.execute("ALTER TABLE github_discord_mappings FORCE ROW LEVEL SECURITY;")
    op.execute("DROP POLICY IF EXISTS tenant_isolation_policy ON github_discord_mappings;")
    op.execute(
        """
        CREATE POLICY tenant_isolation_policy ON github_discord_mappings
            AS PERMISSIVE FOR ALL
            TO eng_app_user
            USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
            WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
        """
    )
    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON github_discord_mappings TO eng_app_user;")


def downgrade() -> None:
    op.execute("DROP POLICY IF EXISTS tenant_isolation_policy ON github_discord_mappings;")
    op.drop_index("idx_github_discord_mappings_tenant_id", table_name="github_discord_mappings")
    op.drop_table("github_discord_mappings")
    op.drop_column("projects", "discord_channel_id")
