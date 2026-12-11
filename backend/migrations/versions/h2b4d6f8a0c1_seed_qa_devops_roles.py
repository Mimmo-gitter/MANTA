"""Seed QA_ENGINEER and DEVOPS_ENGINEER RBAC roles (SCRUM-600 / TASK-401-2)

Revision ID: h2b4d6f8a0c1
Revises: c8f4d2b0a513
Create Date: 2026-12-09 00:30:00.000000

Jira Requirements:
- SCRUM-600 / TASK-401-2: Add QA_ENGINEER and DEVOPS_ENGINEER additively while preserving
  all existing canonical roles (DEVELOPER, SCRUM_MASTER, PROJECT_MANAGER, SOLUTION_ARCHITECT,
  DELIVERY_DIRECTOR, TOP_MANAGEMENT, TENANT_ADMIN, and deprecated alias DELIVERY_EXEC).
"""

from typing import Sequence, Union

from alembic import op

# revision identifiers, used by Alembic.
revision: str = "h2b4d6f8a0c1"
down_revision: Union[str, None] = "c8f4d2b0a513"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute(
        """
        INSERT INTO roles (id, description) VALUES
            ('QA_ENGINEER', 'QA Engineer responsible for verification evidence review, test quality, and sandbox outcomes'),
            ('DEVOPS_ENGINEER', 'DevOps Engineer responsible for CI/CD deployment signals, pipeline reliability, and Dead-Letter Queue operations')
        ON CONFLICT (id) DO NOTHING;
        """
    )


def downgrade() -> None:
    op.execute(
        """
        DELETE FROM roles
        WHERE id IN ('QA_ENGINEER', 'DEVOPS_ENGINEER')
          AND id NOT IN (SELECT DISTINCT role_id FROM user_roles);
        """
    )
