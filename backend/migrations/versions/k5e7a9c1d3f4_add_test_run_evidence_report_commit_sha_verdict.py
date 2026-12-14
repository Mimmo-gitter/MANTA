"""add_test_run_evidence_report_commit_sha_verdict

Revision ID: k5e7a9c1d3f4
Revises: j4d6f8b0c2e3
Create Date: 2026-12-12 17:30:00.000000

Jira Requirements:
- SCRUM-637 / TASK-412-1 (US-58):
  Add `evidence_report` (JSONB), `commit_sha` (VARCHAR(40)), and canonical tri-state
  `verdict` (`UNVERIFIED`, `VERIFIED_AGAINST_DEFINED_CHECKS`, `VERIFICATION_FAILED`)
  to `test_runs` with CHECK constraint and tenant-scoped verdict index.
"""

from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

# revision identifiers, used by Alembic.
revision: str = "k5e7a9c1d3f4"
down_revision: str | Sequence[str] | None = "j4d6f8b0c2e3"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("test_runs", sa.Column("commit_sha", sa.String(length=40), nullable=True))
    op.add_column(
        "test_runs",
        sa.Column(
            "verdict",
            sa.String(length=64),
            server_default="UNVERIFIED",
            nullable=False,
        ),
    )
    op.add_column(
        "test_runs",
        sa.Column("evidence_report", postgresql.JSONB(astext_type=sa.Text()), nullable=True),
    )

    op.execute(
        """
        UPDATE test_runs
        SET verdict = CASE
            WHEN UPPER(status) IN ('PASSED', 'VERIFIED', 'VERIFIED_AGAINST_DEFINED_CHECKS')
                THEN 'VERIFIED_AGAINST_DEFINED_CHECKS'
            WHEN UPPER(status) IN ('VERIFICATION_FAILED', 'FAILED', 'ERROR')
                THEN 'VERIFICATION_FAILED'
            ELSE 'UNVERIFIED'
        END;
        """
    )

    op.create_check_constraint(
        "ck_test_runs_verdict",
        "test_runs",
        "verdict IN ('UNVERIFIED', 'VERIFIED_AGAINST_DEFINED_CHECKS', 'VERIFICATION_FAILED')",
    )
    op.create_index(
        "idx_test_runs_tenant_verdict",
        "test_runs",
        ["tenant_id", "verdict"],
        unique=False,
    )


def downgrade() -> None:
    op.drop_index("idx_test_runs_tenant_verdict", table_name="test_runs")
    op.drop_constraint("ck_test_runs_verdict", "test_runs", type_="check")
    op.drop_column("test_runs", "evidence_report")
    op.drop_column("test_runs", "verdict")
    op.drop_column("test_runs", "commit_sha")
