# US-45: ADR Semantic Search Tenant-Partition Isolation, Approved-Only Results & Index-Rebuilding Banner Scenarios

**Task:** `SCRUM-581` (`TASK-319-3`: Write pytest tenant-search isolation & Playwright E2E tests for semantic search & index-rebuilding banner)  
**Parent Story:** `SCRUM-519` (`STORY-319` — `US-45`: pgvector Semantic Search & Knowledge Base)  
**Assignee:** Matvii Yeromenko  
**Estimate:** 0.75 SP (`1h 30m` / `90m`)  
**Target Modules:** [`backend/app/search/router.py`](../../app/search/router.py), [`backend/app/search/service.py`](../../app/search/service.py), [`web/src/app/(portal)/semantic-search/page.tsx`](../../../web/src/app/(portal)/semantic-search/page.tsx), [`web/src/app/(portal)/adr-knowledge-base/page.tsx`](../../../web/src/app/(portal)/adr-knowledge-base/page.tsx)  
**Authoritative Test Suites:** [`backend/tests/test_adr_semantic_search_isolation.py`](../test_adr_semantic_search_isolation.py), [`web/e2e/adr-semantic-search-isolation-and-banner.spec.ts`](../../../web/e2e/adr-semantic-search-isolation-and-banner.spec.ts)

---

## 1. Objective & Scope

Validate that MANTA's ADR semantic search and knowledge base:
1. Enforce **strict tenant-partition isolation** (`tenant_id == user.tenant_uuid`) so cross-tenant ADRs never appear in `/api/v1/search/adrs`, even if marked `GLOBAL` or having higher cosine similarity.
2. Enforce **approved-only & sanitization-verified filtering** (`status == "approved"` AND `sanitization_verified is True`), excluding `draft`, `pending_review`, `rejected`, and `quarantined` records from both search results and `available_patterns`.
3. Expose live **`rebuilding` state** from Redis when tenant-wide re-embedding is running, and render the **"Index is being rebuilt"** banner (`adr-index-rebuilding-banner`) on both `/semantic-search` and `/adr-knowledge-base` until completion.
4. Render ranked approved results and the full **anonymized ADR detail drawer** (`adr-detail-drawer`) with redacted placeholders, redaction strip, and metadata.

---

## 2. QA Verification Scenarios

### Scenario 1: Strict Tenant-Partition Isolation & Approved-Only Results (Backend Pytest)
- **Given:** Tenant A and Tenant B each have ADRs in `anonymized_adrs`, including Tenant A records in `approved` (`sanitization_verified=True`), `draft`, `pending_review`, `rejected`, `quarantined`, and `approved` with `sanitization_verified=False`, plus Tenant B `approved` records.
- **When:** A user in Tenant A calls `GET /api/v1/search/adrs?q=outbox`.
- **Expected Result:**
  - HTTP `200 OK`.
  - Returned `items` contain **only** Tenant A's `approved` + `sanitization_verified=True` ADRs.
  - Zero `draft`, `pending_review`, `rejected`, `quarantined`, unverified, or Tenant B ADRs appear in `items` or `available_patterns`.

### Scenario 2: Live Index-Rebuilding Banner on `/semantic-search` & `/adr-knowledge-base` (Playwright E2E)
- **Given:** Tenant AI re-indexing is in progress (`rebuilding: true`, `reindex_status: "running"`, `reindexed_count: 12`, `reindex_total_count: 24`).
- **When:** The user visits `/semantic-search?q=outbox` and `/adr-knowledge-base`.
- **Expected Result:**
  - `adr-index-rebuilding-banner` is visible with `"Index is being rebuilt"` / `"12 / 24 approved ADRs re-embedded (50%)"` and `data-reindex-status="running"`.
  - Once polling receives `rebuilding: false` (`reindex_status: "completed"`), the banner clears automatically.

### Scenario 3: Detail Drawer Inspection & Unapproved/Cross-Tenant Exclusion (Playwright E2E)
- **Given:** Search results on `/semantic-search` and catalog items on `/adr-knowledge-base`.
- **When:** Searching and clicking an approved ADR card.
- **Expected Result:**
  - Unapproved/quarantined/cross-tenant ADRs never render.
  - Clicking an approved card opens `adr-detail-drawer` displaying the title, anonymized `decision_summary` with `[REDACTED_*]` placeholders, `adr-drawer-redaction-strip`, and `Close` / `Escape` dismissal.
