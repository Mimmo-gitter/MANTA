"""Persist the human review timestamp for scope creep changes.

Revision ID: l5e7a9c1d3f4
Revises: k5e7a9c1d3f4
Create Date: 2026-12-13
"""

from collections.abc import Sequence

from alembic import op
import sqlalchemy as sa

revision: str = "l5e7a9c1d3f4"
down_revision: str | Sequence[str] | None = "k5e7a9c1d3f4"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "requirement_changes",
        sa.Column("reviewed_at", sa.DateTime(timezone=True), nullable=True),
    )


def downgrade() -> None:
    op.drop_column("requirement_changes", "reviewed_at")
