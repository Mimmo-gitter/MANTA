# TASK-322-2 (SCRUM-589 / STORY-322 / US-48): Sandbox Security & Chaos Scenarios

## Scope
Security and chaos verification for the hardened ephemeral sandbox runner (`US-48`):
1. **Outbound Network Egress Blocking**: `--network=none` blocks all outbound TCP/HTTP egress; failed run persists `VERIFICATION_FAILED` with zero leaked containers.
2. **Read-Only Rootfs Write Denial**: `--read-only` + `--cap-drop=ALL` + `no-new-privileges` denies filesystem writes outside `noexec` `/tmp` and persists `VERIFICATION_FAILED`.
3. **Strict `@sha256` Image Pinning**: Non-`@sha256` references (`:latest`, mutable tags, tag+digest, non-sha256) and `RepoDigests` mismatches are rejected before container execution.
4. **120s Timeout Kill & Cleanup**: Timeout exceeding `120s` is rejected at validation; hung processes are killed with `SIGKILL` (`SANDBOX_TIMEOUT`, exit `137`), force-removed (`docker rm -f`), verified absent (`cleanup_verified == True`), and persisted as `VERIFICATION_FAILED`.
