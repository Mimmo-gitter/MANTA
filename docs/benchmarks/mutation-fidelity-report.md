# Mutation Fidelity & Speedup Benchmark Report (`US-77` / `TASK-414-2`)

**Task:** `SCRUM-645` (`TASK-414-2`)  
**Parent Story:** `SCRUM-643` (`STORY-414` — `US-77`)  
**Benchmark Harness:** [`backend/scripts/run_mutation_fidelity_corpus.py`](../../backend/scripts/run_mutation_fidelity_corpus.py)  
**Pytest Gate:** [`backend/tests/test_task_414_2_mutation_fidelity_gate.py`](../../backend/tests/test_task_414_2_mutation_fidelity_gate.py) and [`backend/tests/test_mutation_fidelity_corpus.py`](../../backend/tests/test_mutation_fidelity_corpus.py)

---

## 1. Benchmark Configuration & Acceptance Gate

- **Corpus:** 20 refactoring patches on `auth_service_sample` (`10` valid / `10` defective)
- **Modes Compared:** `DIFF_TARGETED` (`baseline_mutation_score=0.85`, `timeout_seconds=120.0`) vs `FULL` (`repo_full_baseline_score=0.8026`, `timeout_seconds=900.0`)
- **Acceptance Gate:** Verdict agreement rate `>= 95%` (`>= 19/20` cases agree); `<= 18/20` (`90%`) fails.
- **Execution Environment:** Windows 11 local sandbox (`sandbox_mode=local`, `concurrency=4`)

---

## 2. Measured Summary Results

| Metric | Measured Value | Gate / Target | Status |
| --- | --- | --- | --- |
| Total Cases | `20` (`10` valid / `10` defective) | `20` | **PASS** |
| Verdict Agreement Rate (`DIFF_TARGETED` vs `FULL`) | `20/20` (`100.0%`) | `>= 19/20` (`95.0%`) | **PASS** |
| `DIFF_TARGETED` Expected Accuracy | `20/20` (`100.0%`) | `>= 95.0%` | **PASS** |
| `FULL` Expected Accuracy | `20/20` (`100.0%`) | `>= 95.0%` | **PASS** |
| Total Duration (`DIFF_TARGETED` vs `FULL`) | `478,178 ms` vs `6,456,603 ms` | `DIFF_TARGETED < FULL` | **PASS** |
| Overall Speedup Ratio | `13.5x` | `> 1.0x` | **PASS** |
| Wall-Clock Duration (`concurrency=4`) | `2,177,563 ms` (`~36m 49s`) | — | — |

---

## 3. Per-Case Results

| Case ID | Category | Expected | `DIFF_TARGETED` | `FULL` | Agree | Speedup |
| --- | --- | --- | --- | --- | --- | --- |
| `01_valid_extract_normalize_email` | valid | `PASSED` | `PASSED` (`1.00`, `1m`, `20,562 ms`) | `PASSED` (`0.81`, `77m`, `670,077 ms`) | Yes | `32.59x` |
| `02_valid_extract_pbkdf2_digest` | valid | `PASSED` | `PASSED` (`1.00`, `1m`, `19,250 ms`) | `PASSED` (`0.81`, `77m`, `668,812 ms`) | Yes | `34.74x` |
| `03_valid_extract_format_hash` | valid | `PASSED` | `PASSED` (`1.00`, `2m`, `23,045 ms`) | `PASSED` (`0.81`, `77m`, `667,391 ms`) | Yes | `28.96x` |
| `04_valid_extract_record_failed_attempt` | valid | `PASSED` | `PASSED` (`1.00`, `3m`, `39,266 ms`) | `PASSED` (`0.80`, `76m`, `667,922 ms`) | Yes | `17.01x` |
| `05_valid_extract_issue_user_token` | valid | `PASSED` | `PASSED` (`1.00`, `1m`, `19,202 ms`) | `PASSED` (`0.81`, `77m`, `466,266 ms`) | Yes | `24.28x` |
| `06_valid_extract_hmac_signature` | valid | `PASSED` | `PASSED` (`1.00`, `1m`, `18,702 ms`) | `PASSED` (`0.81`, `77m`, `467,859 ms`) | Yes | `25.02x` |
| `07_valid_extract_utc_now` | valid | `PASSED` | `PASSED` (`1.00`, `2m`, `26,500 ms`) | `PASSED` (`0.80`, `76m`, `467,311 ms`) | Yes | `17.63x` |
| `08_valid_extract_token_claims` | valid | `PASSED` | `PASSED` (`1.00`, `1m`, `27,031 ms`) | `PASSED` (`0.81`, `77m`, `475,547 ms`) | Yes | `17.59x` |
| `09_valid_extract_gateway_claims` | valid | `PASSED` | `PASSED` (`1.00`, `6m`, `45,813 ms`) | `PASSED` (`0.81`, `77m`, `460,062 ms`) | Yes | `10.04x` |
| `10_valid_extract_role_guard` | valid | `PASSED` | `PASSED` (`1.00`, `4m`, `36,592 ms`) | `PASSED` (`0.80`, `76m`, `456,891 ms`) | Yes | `12.49x` |
| `11_defect_lockout_off_by_one` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.00`, `0m`, `18,452 ms`) | `VERIFICATION_FAILED` (`0.00`, `0m`, `16,547 ms`) | Yes | `0.90x` |
| `12_defect_missing_attempt_reset` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.00`, `0m`, `15,422 ms`) | `VERIFICATION_FAILED` (`0.00`, `0m`, `15,141 ms`) | Yes | `0.98x` |
| `13_defect_missing_refresh_revocation` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.00`, `0m`, `18,953 ms`) | `VERIFICATION_FAILED` (`0.00`, `0m`, `16,077 ms`) | Yes | `0.85x` |
| `14_defect_allow_locked_refresh` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.00`, `0m`, `16,141 ms`) | `VERIFICATION_FAILED` (`0.00`, `0m`, `15,483 ms`) | Yes | `0.96x` |
| `15_defect_case_sensitive_login` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.00`, `0m`, `14,093 ms`) | `VERIFICATION_FAILED` (`0.00`, `0m`, `15,000 ms`) | Yes | `1.06x` |
| `16_defect_malformed_hash_accept` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.00`, `0m`, `15,891 ms`) | `VERIFICATION_FAILED` (`0.00`, `0m`, `22,766 ms`) | Yes | `1.43x` |
| `17_defect_skip_token_revocation_check` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.00`, `0m`, `22,188 ms`) | `VERIFICATION_FAILED` (`0.00`, `0m`, `20,515 ms`) | Yes | `0.92x` |
| `18_defect_skip_gateway_role_check` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.00`, `0m`, `23,045 ms`) | `VERIFICATION_FAILED` (`0.00`, `0m`, `18,828 ms`) | Yes | `0.82x` |
| `19_defect_untested_system_bypass_role` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.67`, `3m`, `34,922 ms`) | `VERIFICATION_FAILED` (`0.80`, `79m`, `427,780 ms`) | Yes | `12.25x` |
| `20_defect_untested_lockout_bypass` | defective | `VERIFICATION_FAILED` | `VERIFICATION_FAILED` (`0.50`, `2m`, `23,108 ms`) | `VERIFICATION_FAILED` (`0.79`, `78m`, `420,328 ms`) | Yes | `18.19x` |

---

## 4. Reproduction

```bash
cd backend
python scripts/run_mutation_fidelity_corpus.py --concurrency 4 --json
python -m pytest tests/test_task_414_2_mutation_fidelity_gate.py -v
```
