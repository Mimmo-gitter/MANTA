# ADR-013: Tenant-Selected Local and Cloud AI Processing Modes

## Status

Implementation documented; formal approval is not recorded in the repository.

## Context

M.A.N.T.A. supports tenant-specific AI processing policies. A tenant may require AI inference to remain within its local or internal infrastructure, or may explicitly configure an external cloud AI provider.

The backend must select the appropriate AI client according to the tenant's configured `ai_processing_mode`. This selection must enforce mode-specific endpoint and credential requirements and prevent local-only tenants from sending AI requests to external cloud providers.

The implementation must also distinguish between provider selection and fallback behavior. A fallback mechanism must not silently change the tenant's processing policy or route locally restricted data to an external provider.

## Decision

Use a mode-aware AI client factory to select between `local_only` and `cloud_zdr` processing based on the tenant's configured `ai_processing_mode`.

Enforce mode-specific client configuration and endpoint validation before making AI requests:

- `local_only` tenants use a local or internal AI endpoint. Outbound WAN AI requests are prohibited by the client policy.
- `cloud_zdr` tenants use an explicitly configured cloud AI endpoint with the required credentials.

Configure local fallback behavior independently from provider selection. Local deterministic fallback may provide limited functionality when selected local connectivity or service errors occur, but it must remain local and must not switch a `local_only` tenant to a cloud provider.

Cloud fallback behavior is handled within the cloud processing mode and must not bypass authentication or tenant policy checks.

## Detailed implementation

- **Client factory and policy enforcement:** `backend/app/ai/client_factory.py` implements the shared AI client interface, local and cloud client implementations, client selection, and policy enforcement. Tenant mode is normalized and checked against the requested mode and selected client. The policy guard rejects a cloud client when the tenant is configured for `local_only` and validates that the selected client matches the tenant's processing policy.

- **Local endpoint validation:** The local client uses `LOCAL_LLM_BASE_URL`, `LOCAL_LLM_MODEL`, and `LOCAL_EMBEDDING_MODEL`. The endpoint validator accepts configured loopback, private, link-local, and internal service addresses and rejects public WAN endpoints. The local HTTP client sets `trust_env=False` to prevent inherited environment proxy settings from being applied to its requests.

- **Local inference deployment:** The optional `local-llm` Docker Compose profile provides Ollama for local inference. Local model availability depends on the configured service, provisioned models, and deployment resources.

- **Local fallback behavior:** `LOCAL_AI_FALLBACK_MODE` supports three values:
  - `auto` — selected local connectivity and service errors can trigger deterministic local fallback behavior.
  - `deterministic` — uses deterministic local fallback behavior instead of relying on the local model.
  - `off` — disables the configured local deterministic fallback.

  In `auto` mode, the implementation handles selected connectivity errors and HTTP status codes `404`, `500`, `502`, `503`, and `504` through deterministic local output or embeddings, as applicable. Other HTTP errors, including authentication and authorization failures, are not treated as automatic fallback conditions. Deterministic fallback is degraded functionality and is not equivalent to a model-generated response.

- **Cloud client configuration:** The cloud client uses `CLOUD_ZDR_LLM_BASE_URL`, `CLOUD_ZDR_API_KEY`, `CLOUD_ZDR_LLM_MODEL`, optional `CLOUD_ZDR_LLM_FALLBACK_MODEL`, and `CLOUD_ZDR_EMBEDDING_MODEL`. The client validates the required endpoint and API key before use and configures cloud-specific authentication headers and request behavior.

- **Cloud retry and fallback behavior:** Cloud processing has its own retry and fallback handling, separate from local deterministic fallback. Authentication and authorization errors are not treated as transient overload conditions and must not trigger overload fallback behavior.

- **Tenant configuration and tests:** Tenant settings and `backend/app/ai/client_factory.py` determine the effective processing mode and client selection. `backend/tests/test_tenant_settings_and_ai_factory.py` covers mode changes, local endpoint restrictions, and cloud fallback behavior. `backend/tests/test_workspace_settings_rbac_and_local_isolation.py` covers workspace settings, authorization, and local isolation scenarios.

- **Application configuration and deployment:** `backend/app/config.py` defines AI configuration settings and defaults. `backend/docker-compose.yml` passes the local and cloud provider configuration to the API and worker processes. Secret values, including cloud API credentials, must be supplied through deployment environment configuration and must not be committed to source-controlled configuration files.

The repository uses `ZDR` as a cloud processing mode/provider label. This ADR does not independently establish or certify a cloud provider's contractual or operational data-retention practices.

## Alternatives considered

No alternatives are asserted here. The implementation establishes explicit local and cloud processing modes but does not document a complete formal comparison of alternative AI provider-selection architectures.

## Consequences and trade-offs

- Tenant-selected processing modes allow deployments to apply different AI processing policies according to tenant requirements.
- Local inference keeps AI requests within the configured local or internal infrastructure but requires provisioned models, sufficient compute resources, and operational maintenance.
- Cloud processing depends on an externally configured endpoint, valid credentials, provider availability, and the applicable provider data-processing arrangements.
- Separate local and cloud client implementations make endpoint validation, credentials, and fallback behavior mode-specific.
- Local deterministic fallback can preserve limited functionality during selected local service interruptions but may produce less capable results than model inference.
- Cloud fallback behavior remains within the cloud processing mode and is subject to the configured cloud provider policy.
- Supporting multiple processing modes increases configuration, testing, and operational complexity.
- Provider configuration must be consistent across the API and worker processes to avoid different processing behavior between execution paths.

## Security and reliability considerations

- Tenant processing mode must be enforced before an AI request is sent. Client selection alone must not be treated as a sufficient security boundary.
- A `local_only` tenant must not use a cloud client or an endpoint that resolves to an external WAN destination under the configured endpoint policy.
- Local endpoint validation and `trust_env=False` reduce the risk of unintended external routing through public endpoints or inherited proxy configuration.
- Local-only policy enforcement must remain fail-closed: a missing, invalid, or mismatched local configuration must not cause an automatic switch to cloud processing.
- Cloud API credentials must be protected as deployment secrets and must not be exposed in source control, logs, or client-visible responses.
- Cloud authentication and authorization failures must remain distinguishable from transient availability or overload failures.
- Local deterministic fallback must be clearly distinguished from successful model inference in operational results and logs.
- The `ZDR` label in configuration and request metadata does not independently prove zero data retention. Provider contracts, deployment settings, and actual data-handling practices must be assessed separately.
- Deployed AI endpoints, credentials, tenant settings, and fallback configuration must be validated before enabling the corresponding processing mode.

## References

- `backend/app/ai/client_factory.py`
- `backend/app/config.py`
- `backend/app/ai/reindex_service.py`
- `backend/docker-compose.yml`
- `backend/.env.example`
- `backend/tests/test_tenant_settings_and_ai_factory.py`
- `backend/tests/test_workspace_settings_rbac_and_local_isolation.py`