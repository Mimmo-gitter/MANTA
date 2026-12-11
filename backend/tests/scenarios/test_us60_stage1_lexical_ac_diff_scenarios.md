# US-60: Stage-1 Deterministic Lexical Acceptance Criteria Diff Scenarios

**Task:** `SCRUM-648` (`TASK-415-2`: Write scenarios & pytest tests for polarity, numeric, modal, >20% expansion & cosmetic no-op)  
**Parent Story:** `SCRUM-646` (`STORY-415` — `US-60`: Stage-1 Deterministic Lexical Acceptance Criteria Diff)  
**Assignee:** Matvii Yeromenko  
**Estimate:** 0.50 SP (`1h` / `60m`)  
**Target Modules:** [`backend/app/scope_creep/lexical_diff.py`](../../app/scope_creep/lexical_diff.py), [`backend/app/jira/service.py`](../../app/jira/service.py), [`backend/app/db/models/models.py`](../../app/db/models/models.py)  
**Authoritative Test Suites:** [`backend/tests/test_lexical_ac_diff.py`](../test_lexical_ac_diff.py), [`backend/tests/test_jira_ac_diff_hook.py`](../test_jira_ac_diff_hook.py)

---

## 1. Objective & Scope

Validate that the Stage-1 deterministic lexical & quantifier AC diff engine (`compute_lexical_diff`, `record_to_columns`) wired into Jira webhook ingestion (`handle_jira_event` -> `upsert_issue` -> `_record_ac_version`):
1. **Executes Deterministically in `< 10 ms`:** Pure Python, zero LLM calls, zero I/O, identical outputs on repeated runs, and safe numeric clamping for PostgreSQL `Numeric(8, 4)` / `Numeric(10, 3)`.
2. **Detects Polarity Inversions:** Flags adding or removing negation/exception constraints (`not`, `never`, `except`, `must not`, `can't` without emitting a false `modal_shift`).
3. **Detects Modal Obligation Shifts:** Flags obligation strength changes across `mandatory` (`must`/`shall`/`will`/`required`), `recommended` (`should`/`ought`), and `optional` (`may`/`can`/`could`/`optional`), while treating same-strength synonyms (`shall` <-> `must`) as cosmetic.
4. **Detects Numerical SLA & Boundary Changes:** Flags numeric/SLA shifts (`500 ms` -> `900 ms`, `99.9%` -> `99.5%`, `1,000` -> `2,000`), while normalizing equivalent units (`2 seconds` == `2000 ms`).
5. **Detects `> 20%` Scope Expansion:** Flags `> 20%` token growth or normalized character expansion (`scope_expansion = True`, `volume_change_ratio > 0.20`), while ignoring `<= 20%` growth.
6. **Filters Cosmetic Edits & Persists Real Changes under RLS:** Case/whitespace/punctuation edits, bullet-to-numbered-list conversions (`- ` -> `1. `), and first-version AC creation produce zero `RequirementChange` rows; real constraint edits persist linked `RequirementChange` rows in PostgreSQL under tenant RLS.

---

## 2. QA Verification Scenarios

### Scenario 1: Polarity Inversion (`not`, `never`, `except`, `must not`, `can't`)
- **Given:** Previous AC `"The API must not return stale data."`, `"All users must authenticate."`, or `"The service can't skip audit logging."`
- **When:** Edited to remove `"not"`, insert `"except admins"`, or replace `"can't"` with `"can"`.
- **Expected Result:**
  - `change_types` includes `"polarity"`.
  - `"can't"` -> `"can"` emits **only** `"polarity"` (no spurious `"modal_shift"`).
  - Adding `"except"` to either an affirmative or negated requirement triggers `"polarity"`.

### Scenario 2: Modal Obligation Shift & Same-Strength Synonym No-Op
- **Given:** Previous AC `"The service must retry failed uploads."`
- **When:** Edited to `"The service may retry failed uploads."` vs `"The service shall retry failed uploads."`
- **Expected Result:**
  - `must` -> `may` emits `ConstraintChange("modal_shift", "mandatory", "optional")`.
  - `shall` -> `must` emits zero changes (cosmetic synonym of equal strength).

### Scenario 3: Numerical SLA & Boundary Changes (`500 ms -> 900 ms`, `99.9% -> 99.5%`, `1,000 -> 2,000`)
- **Given:** Previous AC containing `"500 ms"`, `"99.9%"`, `"1,000 requests"`, or `"2 seconds"`.
- **When:** Updated to `"900 ms"`, `"99.5%"`, `"2,000 requests"`, or equivalent `"2000 ms"`.
- **Expected Result:**
  - `"500 ms"` -> `"900 ms"`, `"99.9%"` -> `"99.5%"`, and `"1,000"` -> `"2,000"` each emit `"numeric"` changes with accurate values.
  - `"2 seconds"` -> `"2000 ms"` normalizes to identical milliseconds (`2000 ms`) and emits zero changes.

### Scenario 4: Volume Expansion (`> 20%` Tokens / Normalized Characters)
- **Given:** Baseline AC text with 10+ words.
- **When:** Expanded by `> 20%` in word count or `> 20%` in normalized characters (while growth `<= 20%` is tested separately).
- **Expected Result:**
  - `> 20%` growth sets `scope_expansion == True`, `"volume_expansion"` in `change_types`, and `volume_change_ratio > 0.20`.
  - `<= 20%` growth produces zero `volume_expansion` changes.

### Scenario 5: Cosmetic Rewording & Bullet/Numbering Normalization (Zero Constraint Changes)
- **Given:** Baseline multi-bullet AC text.
- **When:** Reformatted with uppercase/lowercase changes, extra whitespace, punctuation changes, or `- ` converted to `1. ` / `2. ` numbered items.
- **Expected Result:**
  - `split_sentences` strips list numbering without creating phantom `"1."` sentences.
  - `compute_lexical_diff` returns `changes == []`, `has_constraint_changes is False`, and `scope_expansion is False`.

### Scenario 6: US-60 BDD Combined Scenario, Determinism & `< 10 ms` Latency
- **Given:** `"The API must not return stale data within 500 ms."` changed to `"The API must return stale data within 900 ms."`
- **When:** `compute_lexical_diff` runs.
- **Expected Result:**
  - `set(change_types) == {"polarity", "numeric"}`.
  - Repeated calls produce byte-identical JSON output and `elapsed_ms < 10.0`.

### Scenario 7: Live Jira Webhook (`handle_jira_event`) Persistence & RLS Isolation
- **Given:** Two tenants in PostgreSQL under `FORCE ROW LEVEL SECURITY`, receiving `jira:issue_created` (v1), constraint-breaking `jira:issue_updated` (v2), and cosmetic `jira:issue_updated` (v3).
- **When:** Processed end-to-end through `handle_jira_event()`.
- **Expected Result:**
  - v1 creates `AcceptanceCriteriaVersion(version=1)` and `0` `RequirementChange` rows.
  - v2 creates `AcceptanceCriteriaVersion(version=2)` and `1` `RequirementChange` linked via `from_version_id` / `to_version_id` with `change_types == ["polarity", "numeric"]` and `diff_elapsed_ms < 10.0`.
  - v3 creates `AcceptanceCriteriaVersion(version=3)` and `0` additional `RequirementChange` rows.
  - Tenant B cannot query Tenant A's `requirement_changes` rows.

---

## 3. Acceptance Criteria Traceability

| Acceptance Criterion | Scenario(s) | Automated Pytest Test(s) |
| --- | --- | --- |
| Polarity inversion (`not`, `never`, `except`, `must not`, `can't`) | Scenario 1 | `test_polarity_inversion_is_detected`, `test_except_polarity_is_detected`, `test_cant_polarity_does_not_emit_false_modal_shift` |
| Modal shift & same-strength synonym no-op | Scenario 2 | `test_modal_shift_is_detected`, `test_same_strength_modal_synonym_is_cosmetic` |
| Numeric SLA/boundaries (`500 ms`, `99.9%`, `1,000`, time norm) | Scenario 3 | `test_numeric_sla_change_is_detected`, `test_percentage_sla_change_is_detected`, `test_thousands_separator_numeric_change`, `test_numeric_units_are_normalised` |
| `>20%` token/char expansion & `<=20%` no-op | Scenario 4 | `test_volume_expansion_over_twenty_percent`, `test_char_expansion_over_twenty_percent`, `test_small_growth_is_not_expansion` |
| Cosmetic rewording & numbered-list no-op | Scenario 5 | `test_cosmetic_rewording_yields_zero_changes`, `test_bullet_to_numbered_list_is_cosmetic` |
| US-60 BDD scenario, determinism & `<10ms` | Scenario 6 | `test_bdd_scenario_not_removed_and_sla_changed_together`, `test_diff_is_deterministic`, `test_diff_runs_under_ten_milliseconds` |
| Live Jira webhook persistence & RLS | Scenario 7 | `test_ac_edit_records_polarity_and_numeric_change`, `test_live_db_jira_webhook_records_and_isolates_requirement_changes` |
