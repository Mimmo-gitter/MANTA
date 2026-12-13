"""requirement_changes: lexical constraint-change columns (TASK-415-1)

Revision ID: h2b8d4f6a1c3
Revises: g1a7c3e9b5d2
Create Date: 2026-12-09
"""

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision: str = "h2b8d4f6a1c3"
down_revision: Union[str, Sequence[str], None] = "g1a7c3e9b5d2"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column(
        "requirement_changes",
        sa.Column(
            "constraint_changes",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default=sa.text("'[]'::jsonb"),
            nullable=False,
        ),
    )
    op.add_column(
        "requirement_changes",
        sa.Column(
            "change_types",
            postgresql.JSONB(astext_type=sa.Text()),
            server_default=sa.text("'[]'::jsonb"),
            nullable=False,
        ),
    )
    op.add_column(
        "requirement_changes",
        sa.Column("volume_change_ratio", sa.Numeric(8, 4), nullable=True),
    )
    op.add_column(
        "requirement_changes",
        sa.Column("diff_elapsed_ms", sa.Numeric(10, 3), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("requirement_changes", "diff_elapsed_ms")
    op.drop_column("requirement_changes", "volume_change_ratio")
    op.drop_column("requirement_changes", "change_types")
    op.drop_column("requirement_changes", "constraint_changes")
