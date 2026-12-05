"""Load and decrypt stored provider credentials (GitHub / Slack tokens) for a tenant.

Credentials are stored AES-256-GCM encrypted as a JSON string in
`integrations.api_credentials_vault_ref` (see integrations/service.py).
Always call these helpers inside a `get_tenant_db_context` session so RLS applies.
"""

import json
import logging
from typing import Any, Optional
import uuid

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models.models import Integration
from app.integrations.crypto import encryption_service

logger = logging.getLogger("app.integrations.credentials")


def decrypt_integration_credentials(integration: Integration) -> dict[str, Any]:
    """Return decrypted credential dict for an Integration row, or {} when unavailable."""
    if not integration.api_credentials_vault_ref:
        return {}
    try:
        raw_json = encryption_service.decrypt(integration.api_credentials_vault_ref)
        parsed = json.loads(raw_json)
    except Exception as exc:  # never leak ciphertext or plaintext into logs
        logger.error(
            "Failed to decrypt credentials for integration %s: %s",
            integration.id,
            type(exc).__name__,
        )
        return {}
    if isinstance(parsed, dict):
        return parsed
    return {}


async def load_provider_credentials(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    provider: str,
    key: str,
    project_id: Optional[uuid.UUID] = None,
    integration_id: Optional[uuid.UUID] = None,
) -> Optional[str]:
    """Return one decrypted credential value (for example `bot_token` or `access_token`).

    Lookup order: explicit integration_id, then an integration bound to the project,
    then any tenant-level (project_id IS NULL) integration of the provider.
    """
    stmt = select(Integration).where(
        Integration.tenant_id == tenant_id,
        Integration.provider == provider,
        Integration.is_active.is_(True),
    )
    rows = list((await db.execute(stmt)).scalars().all())

    ordered: list[Integration] = []
    if integration_id is not None:
        for row in rows:
            if row.id == integration_id:
                ordered.append(row)
    if project_id is not None:
        for row in rows:
            if row.project_id == project_id and row not in ordered:
                ordered.append(row)
    for row in rows:
        if row.project_id is None and row not in ordered:
            ordered.append(row)

    for row in ordered:
        creds = decrypt_integration_credentials(row)
        value = creds.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None
