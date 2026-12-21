# GitHub branch protection: required check `manta/verification`

M.A.N.T.A. publishes a commit status with context **`manta/verification`** on the commit it verifies:

| Moment | State | Meaning |
| --- | --- | --- |
| Verification run starts | `pending` | Stage 0 -> Tiers 1-3 -> Tier 4 mutation is running |
| Verdict `VERIFIED_AGAINST_DEFINED_CHECKS` | `success` | All defined checks passed |
| Verdict `VERIFICATION_FAILED` | `failure` | A stage failed (see the evidence report) |

`target_url` of every status points to `{WEB_BASE_URL}/verification/{run_id}`.
A pull request is opened automatically only for `VERIFIED_AGAINST_DEFINED_CHECKS`
(branch `manta/refactor-<suggestion-id-prefix>`, base = repository default branch).

## Prerequisites

1. GitHub integration connected in M.A.N.T.A. (US-13). The stored token needs
   **`repo:status`** and **`repo`** (or fine-grained: Commit statuses RW, Contents RW,
   Pull requests RW).
2. `WEB_BASE_URL` set to the public HTTPS URL of the web app.
3. The status must have been posted at least once, otherwise GitHub does not offer it in the
   required-checks search box. Run one verification first.

## Setup (UI)

1. Repository -> **Settings** -> **Branches** -> **Add branch protection rule**
   (or **Rulesets** -> **New branch ruleset**).
2. Branch name pattern: your default branch (e.g. `main`).
3. Enable **Require status checks to pass before merging**.
4. Enable **Require branches to be up to date before merging** (recommended).
5. Search for `manta/verification` and select it.
6. Optional: **Do not allow bypassing the above settings**.
7. Save.

## Setup (API)

```bash
curl -X PUT \
  -H "Authorization: Bearer $GITHUB_ADMIN_TOKEN" \
  -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/OWNER/REPO/branches/main/protection \
  -d '{
    "required_status_checks": {"strict": true, "contexts": ["manta/verification"]},
    "enforce_admins": true,
    "required_pull_request_reviews": {"required_approving_review_count": 1},
    "restrictions": null
  }'
```

## Behavior

- `pending` or `failure` blocks the merge button; only `success` unblocks it.
- A new commit has no status until a new verification run is triggered, so the merge stays
  blocked until the new head commit is verified.
- Status publishing is best-effort: if GitHub or the token is unavailable the run itself
  is not failed; set `VERIFICATION_GITHUB_PUBLISH_ENABLED=false` to disable publishing.
