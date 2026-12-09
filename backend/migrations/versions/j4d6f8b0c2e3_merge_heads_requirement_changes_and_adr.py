"""merge heads: requirement_changes constraint columns and global ADR partition

Revision ID: j4d6f8b0c2e3
Revises: h2b8d4f6a1c3, i3c5e7a9b1d2
Create Date: 2026-12-09
"""

from collections.abc import Sequence

revision: str = "j4d6f8b0c2e3"
down_revision: str | Sequence[str] | None = ("h2b8d4f6a1c3", "i3c5e7a9b1d2")
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
