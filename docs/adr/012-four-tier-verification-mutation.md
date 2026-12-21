# ADR-012: Staged Verification and Mutation Testing for Refactoring

## Status

Implementation documented; formal approval is not recorded in the repository.

## Context

M.A.N.T.A. provides a verification pipeline for assessing refactoring suggestions by executing static checks, selected tests, and mutation testing in an isolated sandbox.

Verification results must be persisted as structured evidence so that users can inspect the checks performed and the resulting verdict. Verification runs execute repository code and therefore require sandbox isolation, controlled resource access, and authorization checks. Access to verification evidence and the ability to trigger verification must also respect tenant and project boundaries.

## Decision

Use an ordered verification pipeline consisting of Stage 0 static gates, Tiers 1–3 test execution, and Tier 4 mutation verification.

Execute the stages in sequence and stop subsequent verification work when an earlier required stage fails. Record skipped stages and their outcomes in the verification evidence.

Use diff-targeted mutation testing in Tier 4 by default through the verification orchestration service. Persist the resulting verification evidence and verdict for inspection.

Enforce authorization and tenant/project scoping at the API and service boundaries. Execute repository checks and mutation runs within the configured isolated sandbox environment.

## Detailed implementation

- **Stage 0 — Static verification gates:** `backend/app/verification/static_gates.py` defines `ALL_VERIFICATION_TIERS` as `tier_1` through `tier_4` and implements the preliminary static verification gates. These include Ruff-based checks, Mypy type checking, and offline CVE scanning. The gates execute through the sandbox runner with network access disabled.

- **Tier selection and orchestration:** `backend/app/verification/tiered_selector.py` selects test targets and orchestrates Tiers 1–3 in order:
  - **Tier 1 — Affected unit tests:** selects tests associated with changed code using coverage mappings, changed-module imports, and referenced symbols.
  - **Tier 2 — Related integration tests:** selects integration tests and tests connected through SCIP/AST caller-callee context.
  - **Tier 3 — Remaining tests:** covers the remaining selected test scope, including regression tests.

  The tiered orchestration records execution outcomes and reports stages that were skipped after an earlier failure.

- **Verification service:** `backend/app/verification/service.py::trigger_suggestion_verification()` coordinates the verification workflow. It runs Stage 0, invokes Tiers 1–3, and proceeds to Tier 4 mutation verification when the preceding gates permit it. The service persists `VerificationEvidenceReport` and `VerificationVerdict` records and stages applicable failure events through the transactional outbox.

- **Tier 4 — Mutation verification:** `backend/app/verification/mutation_engine.py::DiffTargetedMutationEngine` executes scoped mutations inside the sandbox. The mutation results are evaluated using the configured mutation baseline and budget. The orchestration service uses a diff-targeted mutation scope by default, limiting mutation work to the relevant changed-code scope rather than treating the entire repository as the default target.

- **Sandbox execution:** `backend/app/verification/runner.py` and `backend/app/verification/policy.py` implement sandbox execution and policy enforcement. The execution policy validates relevant paths, environment settings, timeouts, and runtime/image configuration. Network isolation is applied to sandbox execution. Docker access is mediated through a restricted proxy rather than exposing an unrestricted Docker socket to verification workloads.

- **API endpoints and authorization:** `backend/app/verification/router.py` exposes the following endpoints:
  - `GET /api/v1/verification/runs` — list verification runs.
  - `GET /api/v1/verification/runs/{run_id}` — retrieve verification run details.
  - `POST /api/v1/verification/suggestions/{suggestion_id}/verify` — trigger verification for a refactoring suggestion.

  Read operations require `VIEW_VERIFICATION_EVIDENCE`. Triggering verification requires `TRIGGER_REFACTOR_ANALYSIS`. Service-level lookups additionally enforce tenant isolation through RLS and project-level authorization.

The pipeline consists of one preliminary static verification stage followed by four numbered tiers. Tier 4 is mutation verification; describing the complete pipeline as only four stages would therefore be inaccurate.

## Alternatives considered

No alternatives are asserted here. The implementation and tests establish the staged verification approach but do not document a formal comparison of alternative verification architectures.

## Consequences and trade-offs

- Ordered verification stages provide progressively broader and more expensive evidence while avoiding unnecessary later execution when an earlier required gate fails.
- Coverage mappings and SCIP/AST relationships help prioritize tests relevant to the changed code, while Tier 3 provides a broader regression-testing scope.
- Diff-targeted mutation testing focuses mutation execution on relevant changes, reducing unnecessary work compared with unrestricted repository-wide mutation testing.
- Mutation testing adds execution time and sandbox resource requirements.
- Mutation score is a quality signal evaluated against a configured baseline or budget. It is not proof of program correctness or a guarantee that all behavioral regressions have been detected.
- Persisted verification evidence makes individual checks, execution outcomes, and the final verdict available for subsequent inspection.
- Sandbox isolation and policy enforcement add operational complexity but reduce the risks associated with executing untrusted repository code.

## Security and reliability considerations

- Verification workloads execute code obtained from project repositories and must be treated as untrusted workloads.
- Sandbox execution must enforce the configured path restrictions, environment constraints, timeouts, runtime/image settings, and network isolation.
- Docker access must remain mediated through the restricted proxy. Verification workloads must not receive unrestricted access to the host Docker socket.
- API permission checks control who can inspect verification evidence and trigger verification runs.
- Tenant RLS and project-level authorization restrict access to verification data and project-scoped operations.
- A sandbox infrastructure failure, timeout, or execution-policy rejection indicates an unsuccessful verification run. It does not, by itself, establish that the source code or refactoring suggestion is defective.
- Verification evidence and the final verdict should preserve the distinction between static-gate failures, test failures, mutation results, and sandbox execution failures.

## References

- `backend/app/verification/router.py`
- `backend/app/verification/service.py`
- `backend/app/verification/static_gates.py`
- `backend/app/verification/tiered_selector.py`
- `backend/app/verification/mutation_engine.py`
- `backend/app/verification/runner.py`
- `backend/app/verification/policy.py`
- `backend/docker-compose.yml`
- `docs/sandbox-execution-security-contract.md`
- `docs/benchmarks/mutation-fidelity-report.md`