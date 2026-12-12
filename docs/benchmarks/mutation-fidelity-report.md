# Mutation Fidelity & Speedup Benchmark Report (`US-77` / `TASK-414-2`)

**Task:** `SCRUM-645` (`TASK-414-2`)  
**Parent Story:** `SCRUM-643` (`STORY-414` — `US-77`)  
**Benchmark Harness:** [`backend/scripts/run_mutation_fidelity_corpus.py`](../../backend/scripts/run_mutation_fidelity_corpus.py)  
**Pytest Gate:** [`backend/tests/test_task_414_2_mutation_fidelity_gate.py`](../../backend/tests/test_task_414_2_mutation_fidelity_gate.py) and [`backend/tests/test_mutation_fidelity_corpus.py`](../../backend/tests/test_mutation_fidelity_corpus.py)

---

## 1. Benchmark Configuration & Acceptance Gate

- **Corpus:** 20 refactoring patches on `auth_service_sample` (`10` valid / `10` defective)
- **Modes Compared:** `DIFF_TARGETED` (`baseline_mutation_score=0.85`) vs `FULL` (`repo_full_baseline_score=0.5789`)
- **Acceptance Gate:** Verdict agreement rate `>= 95%` (`>= 19/20` cases agree); `<= 18/20` (`90%`) fails.
- **Execution Environment:** Windows 11 local sandbox (`sandbox_mode=local`, `concurrency=4`, `timeout_seconds=120.0`)

---

## 2. Measured Summary Results

| Metric | Measured Value | Gate / Target | Status |
| --- | --- | --- | --- |
| Total Cases | `20` (`10` valid / `10` defective) | `20` | PASS |
| Verdict Agreement Rate (`DIFF_TARGETED` vs `FULL`) | `10/20` (`50.0%`) | `>= 19/20` (`95.0%`) | **FAIL** (`FULL` `SANDBOX_TIMEOUT` on cases `01`–`10`) |
| `DIFF_TARGETED` Expected Accuracy | `20/20` (`100.0%`) | `>= 95.0%` | PASS |
| `FULL` Expected Accuracy | `10/20` (`50.0%`) | `>= 95.0%` | **FAIL** (`120s` timeout on valid cases) |
| Total Duration (`DIFF_TARGETED` vs `FULL`) | `349,674 ms` vs `1,537,773 ms` | `DIFF_TARGETED < FULL` | PASS |
| Overall Speedup Ratio | `4.4x` | `> 1.0x` | PASS |
| Wall-Clock Duration (`concurrency=4`) | `645,344 ms` (`~10m 53s`) | — | — |

> **Root Cause of `50.0%` Agreement:** `DIFF_TARGETED` achieved `100.0%` (`20/20`) expected accuracy, passing all 10 valid refactorings with `1.00` mutation score and failing all 10 defective refactorings. However, `FULL` mutation mode (`76–79` mutants per case) hit the `120,000 ms` `SANDBOX_TIMEOUT` budget on all 10 valid cases (`01`–`10`) on this Windows host due to subprocess spawn + `PBKDF2_ITERATIONS = 100_000` overhead, causing `FULL` to report `VERIFICATION_FAILED (SANDBOX_TIMEOUT)` at `~0.26–0.28` score.

---

## 3. Per-Case Results

| Case ID | Category | Expected | `DIFF_TARGETED` | `FULL` | Agree | Speedup |
| --- | --- | --- | --- | --- | --- | --- |
| `01_valid_extract_normalize_email` | valid | `PASSED` | `PASSED` (`1.00`, `1m`, `18,592 ms`) | `VERIFICATION_FAILED` (`0.26`, `77m`, `120,047 ms`, `SANDBOX_TIMEOUT`) | No | `6.46x` |
| `02_valid_extract_pbkdf2_digest` | valid | `PASSED` | `PASSED` (`1.00`, `1m`, `16,437 ms`) | `VERIFICATION_FAILED` (`0.26`, `77m`, `120,031 ms`, `SANDBOX_TIMEOUT`) | No | `7.30x` |
| `03_valid_extract_format_hash` | valid | `PASSED` | `PASSED` (`1.00`, `2m`, `22,155 ms`) | `VERIFICATION_FAILED` (`0.27`, `77m`, `120,062 ms`, `SANDBOX_TIMEOUT`) | No | `5.42x` |
| `04_valid_extract_record_failed_attempt` | valid | `PASSED` | `PASSED` (`1.00`, `3m`, `36,592 ms`) | `VERIFICATION_FAILED` (`0.26`, `76m`, `120,047 ms`, `SANDBOX_TIMEOUT`) | No | `3.28x` |
| `05_valid_extract_issue_user_token` | valid | `PASSED` | `PASSED` (`1.00`, `1m`, `15,859 ms`) | `VERIFICATION_FAILED` (`0.27`, `77m`, `120,032 ms`, `SANDBOX_TIMEOUT`) | No | `7.57x` |
| `06_valid_extract_hmac_signature` | valid | `PASSED` | `PASSED` (`1.00`, `1m`, `15,937 ms`) | `VERIFICATION_FAILED` (`0.27`, `77m`, `120,031 ms`, `SANDBOX_TIMEOUT`) | No | `7.53x` |
| `07_valid_extract_utc_now` | valid | `PASSED` | `PASSED` (`1.00`, `2m`, `22,187 ms`) | `VERIFICATION_FAILED` (`0.28`, `76m`, `120,046 ms`, `SANDBOX_TIMEOUT`) | No | `5.41x` |
| `08_valid_extract_token_claims` | valid | `PASSED` | `PASSED` (`1.00`, `1m`, `15,469 ms`) | `VERIFICATION_FAILED` (`0.27`, `77m`, `120,030 ms`, `SANDBOX_TIMEOUT`) | No | `7.76x` |
| `09_valid_extract_gateway_claims` | valid | `PASSED` | `PASSED` (`1.00`, `6m`, `31,217 ms`) | `VERIFICATION_FAILED` (`0.27`, `77m`, `120,062 ms`, `SANDBOX_TIMEOUT`) | No | `3.85x` |
| `10_valid_extract_role_guard` | valid | `PASSED` | `PASSED` (`1.00`, `4m`, `25,046 ms`) | `VERIFICATION_FAILED` (`0.26`, `76m`, `120,969 ms`, `SANDBOX_TIMEOUT`) | No | `4.83x` |
| `11_defect_lockout_off_by_one` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.00`, `0m`, `12,125 ms`) | `VERIFICATION_FAILED` (`0.00`, `0m`, `12,468 ms`) | Yes | `1.03x` |
| `12_defect_missing_attempt_reset` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.00`, `0m`, `11,469 ms`) | `VERIFICATION_FAILED` (`0.00`, `0m`, `11,217 ms`) | Yes | `0.98x` |
| `13_defect_missing_refresh_revocation` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.00`, `0m`, `11,530 ms`) | `VERIFICATION_FAILED` (`0.00`, `0m`, `11,734 ms`) | Yes | `1.02x` |
| `14_defect_allow_locked_refresh` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.00`, `0m`, `11,905 ms`) | `VERIFICATION_FAILED` (`0.00`, `0m`, `12,094 ms`) | Yes | `1.02x` |
| `15_defect_case_sensitive_login` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.00`, `0m`, `11,078 ms`) | `VERIFICATION_FAILED` (`0.00`, `0m`, `11,219 ms`) | Yes | `1.01x` |
| `16_defect_malformed_hash_accept` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.00`, `0m`, `12,125 ms`) | `VERIFICATION_FAILED` (`0.00`, `0m`, `13,171 ms`) | Yes | `1.09x` |
| `17_defect_skip_token_revocation_check` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.00`, `0m`, `11,641 ms`) | `VERIFICATION_FAILED` (`0.00`, `0m`, `12,264 ms`) | Yes | `1.05x` |
| `18_defect_skip_gateway_role_check` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.00`, `0m`, `12,467 ms`) | `VERIFICATION_FAILED` (`0.00`, `0m`, `12,187 ms`) | Yes | `0.98x` |
| `19_defect_untested_system_bypass_role` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.67`, `3m`, `19,796 ms`) | `VERIFICATION_FAILED` (`0.33`, `79m`, `120,032 ms`) | Yes | `6.06x` |
| `20_defect_untested_lockout_bypass` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.50`, `2m`, `16,047 ms`) | `VERIFICATION_FAILED` (`0.36`, `78m`, `120,030 ms`) | Yes | `7.48x` |

---

## 4. Reproduction

```bash
cd backend
python scripts/run_mutation_fidelity_corpus.py --concurrency 4 --json
python -m pytest tests/test_task_414_2_mutation_fidelity_gate.py -v
```
