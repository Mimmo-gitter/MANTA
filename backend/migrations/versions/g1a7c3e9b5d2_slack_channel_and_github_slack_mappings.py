"""slack_channel_and_github_slack_mappings

Revision ID: g1a7c3e9b5d2
Revises: a4f9c2e7b8d1
Create Date: 2026-12-02 22:30:00.000000

Jira Requirements:
- TASK-306-1: add nullable `projects.slack_channel_id` and create the tenant-scoped
  `github_slack_mappings` table (GitHub login -> Slack user id) with
  ENABLE + FORCE ROW LEVEL SECURITY, `tenant_isolation_policy` and eng_app_user grants.
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "g1a7c3e9b5d2"
down_revision: Union[str, Sequence[str], None] = "a4f9c2e7b8d1"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("projects", sa.Column("slack_channel_id", sa.String(length=64), nullable=True))

    op.create_table(
        "github_slack_mappings",
        sa.Column(
            "id",
            sa.UUID(as_uuid=True),
            server_default=sa.text("gen_random_uuid()"),
            nullable=False,
        ),
        sa.Column("tenant_id", sa.UUID(as_uuid=True), nullable=False),
        sa.Column("github_login", sa.String(length=255), nullable=False),
        sa.Column("slack_user_id", sa.String(length=64), nullable=False),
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
        sa.UniqueConstraint("tenant_id", "github_login", name="uq_github_slack_tenant_login"),
    )
    op.create_index(
        "idx_github_slack_mappings_tenant_id", "github_slack_mappings", ["tenant_id"], unique=False
    )

    op.execute("ALTER TABLE github_slack_mappings ENABLE ROW LEVEL SECURITY;")
    op.execute("ALTER TABLE github_slack_mappings FORCE ROW LEVEL SECURITY;")
    op.execute("DROP POLICY IF EXISTS tenant_isolation_policy ON github_slack_mappings;")
    op.execute(
        """
        CREATE POLICY tenant_isolation_policy ON github_slack_mappings
            AS PERMISSIVE FOR ALL
            TO eng_app_user
            USING (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid)
            WITH CHECK (tenant_id = NULLIF(current_setting('app.current_tenant_id', true), '')::uuid);
        """
    )
    op.execute("GRANT SELECT, INSERT, UPDATE, DELETE ON github_slack_mappings TO eng_app_user;")


def downgrade() -> None:
    op.execute("DROP POLICY IF EXISTS tenant_isolation_policy ON github_slack_mappings;")
    op.drop_index("idx_github_slack_mappings_tenant_id", table_name="github_slack_mappings")
    op.drop_table("github_slack_mappings")
    op.drop_column("projects", "slack_channel_id")
