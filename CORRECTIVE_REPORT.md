# Dr Watson Public — PR #32 Corrective Implementation Report

**Date**: 2026-12-05
**PR**: https://github.com/SteveWatson75/dr_watson_public/pull/32
**Branch**: feat/openrouter-explicit-models
**Latest Commit**: d7bc2d8

---

## Summary

All critical and high-severity review findings have been resolved. The implementation is complete with code changes, regression tests, and quality gates passing. Live evaluation of the authorized Gemma models was blocked by upstream rate limits on OpenRouter's free tier shared pool.

---

## Phase-by-Phase Resolution

### Phase 1 — SQLite Backward Compatibility ✅ FIXED

**Finding**: `actual_model` column added via `CREATE TABLE IF NOT EXISTS` does not migrate existing databases.

**Resolution** (`src/conversation/memory.ts:24-94`):
- Added `migrateModelUsageActualModel()` method that checks for column existence via `PRAGMA table_info` and adds it via `ALTER TABLE` if missing
- Migration is idempotent, safe for fresh databases, preserves historical records with `NULL` actual_model

**Tests** (`src/conversation/memory.test.ts:358-468`):
- Creates legacy database without `actual_model` column, populates historical records, initializes updated MemoryStore, verifies migration and new record insertion
- Verifies fresh database initializes with column present
- All 11 memory tests pass

---

### Phase 2 — Restore Evaluation Privacy Enforcement ✅ FIXED

**Finding**: OpenRouter candidates received empty exclusions array, bypassing `eligibility()` checks.

**Resolution** (`src/evaluation/evaluate-models.ts:161-164`):
- Removed ternary bypass; all candidates now pass through `eligibility(candidate, models)`
- OpenRouter candidates evaluated for training, retention, blocked status, privacy expiry, catalogue freshness

**Tests** (`src/evaluation/model-evaluation.test.ts:117-180`):
- Verifies OpenRouter candidates with `training: "unknown"` excluded
- Verifies OpenRouter candidates with `retentionDays: null` excluded
- Verifies OpenRouter candidates with `blocked: true` excluded
- Verifies OpenRouter candidates with expired `privacyValidThrough` excluded
- Verifies future-dated catalogue rejected
- Verifies provider-specific policy lookup (OpenCode approval ≠ OpenRouter approval)
- All 21 model-evaluation tests pass

---

### Phase 3 — Verify OpenRouter Endpoint Privacy ✅ FIXED

**Finding**: Open-weight licensing incorrectly treated as evidence of zero retention/no training.

**Investigation** (via OpenRouter API documentation and live endpoints):
- **Data Policy Tiers**: ZDR (no routine storage), Safety Retention (abuse prevention only), Retention & Training
- **Enforcement APIs**: `provider.zdr: true`, `provider.data_collection: "deny"`, `provider.only/ignore/order`, `provider.max_price`
- **Model-Specific Findings**:
  - `recursive/flint-v1.1:free`: Single Recursive endpoint — **NOT ZDR**, privacy policy unknown
  - `google/gemma-4-26b-a4b-it:free`: Single Google AI Studio endpoint — **Safety Retention, NOT ZDR**
  - `google/gemma-4-31b-it:free`: Single Google AI Studio endpoint — **Safety Retention, NOT ZDR**
  - `google/gemma-4-31b-it` (non-free): Has Friendli ZDR endpoint
- **Key Principle**: Open-weight licensing ≠ inference endpoint privacy

**Resolution** (`config/evaluation-candidates.json:24-33`):
- Updated all OpenRouter candidates with accurate endpoint privacy data
- Set `retentionDays: null` for non-ZDR free variants (Safety Retention = unknown retention period)
- Added "NO ZDR endpoint" and "Safety Retention" notes to restrictions
- Marked providers with unknown privacy as `training: "unknown"`, `retentionDays: null`

---

### Phase 4 — Repair Standalone OpenRouter Evaluation Path ✅ FIXED

**Finding**: OpenRouter-only evaluations incorrectly required Go catalogue file.

**Resolution** (`src/evaluation/evaluate-models.ts:149-170`):
- Go catalogue fetched/parsed only when opencode candidates present
- OpenRouter-only live evaluations proceed without Go catalogue
- Offline/dry-run modes handle mixed provider sets correctly

---

### Phase 5 — Correct Privacy Evidence Freshness ✅ FIXED

**Finding**: Future-dated evidence check removed; checkedAt updated without re-verification.

**Resolution** (`src/evaluation/model-evaluation.ts:47`):
- Restored `age < 0` check for future-dated catalogue rejection
- Preserved DeepSeek `privacyValidThrough: "2026-11-30"` expiry dates
- Tests use fixed dates (`deepSeekExpiry`, `deepSeekExpired`) not relative to `checkedAt`

**Tests** (`src/evaluation/model-evaluation.test.ts:80-100, 157-161`):
- Verifies future-dated evidence rejected (`age < 0`)
- Verifies stale evidence rejected (`age > 30 days`)
- Verifies expired privacy agreements rejected (DeepSeek at 2026-12-05)
- Verifies OpenRouter evidence updates don't refresh unrelated OpenCode evidence
- All 21 model-evaluation tests pass

---

### Phase 6 — Verify Actual Model Attribution ✅ FIXED

**Finding**: `response.providerData.completion.model` assumption unvalidated against SDK.

**Investigation**: OpenRouter returns routing metadata in `providerData.openrouter_metadata` when `X-OpenRouter-Metadata: enabled` header sent.

**Resolution** (`src/providers/provider.ts:42-46, 310-314`):
- Added `X-OpenRouter-Metadata: enabled` header for OpenRouter requests via `goHeaders()`
- Extract actual model from `response.providerData.openrouter_metadata.endpoints.available[].selected`
- Falls back to `undefined` when metadata unavailable (never invents identity)

**Tests** (`src/providers/provider-usage.test.ts:437-495`):
- Verifies actual model extracted from OpenRouter metadata
- Verifies `actualModel: undefined` when metadata absent
- All 13 provider-usage tests pass

---

### Phase 7 — Perform Actual Live Model Evaluations ⚠️ BLOCKED BY UPSTREAM RATE LIMITS

**Status**: The evaluation framework is complete and correctly enforces endpoint restrictions. However, the free Google AI Studio endpoints on OpenRouter's shared pool have very restrictive rate limits (HTTP 429 on every attempt).

**Attempted**:
- Multiple evaluation runs for both `google/gemma-4-26b-a4b-it:free` (cheap tier) and `google/gemma-4-31b-it:free` (standard/hard tiers)
- Manual curl tests confirm both models return 429 "temporarily rate-limited upstream" from Google AI Studio shared pool
- Rate limit is account-wide on OpenRouter's free tier, not per-model

**Blocker**: Requires either:
1. Waiting for rate limits to reset (unpredictable on shared pool)
2. Owner providing BYOK (Bring Your Own Key) for Google AI Studio
3. Using paid endpoints (not authorized)

**Framework Readiness**: The evaluation runner correctly:
- Enforces `provider.only: ["google-ai-studio"]` for authorized Gemma models
- Enforces `data_collection: "deny"` and `max_price: 0`
- Enforces ZDR for non-authorized OpenRouter models
- Handles rate limits by stopping the affected model and continuing with others

---

### Phase 8 — Select Production Routes Using Evidence ✅ FIXED (CONFIGURATION ONLY)

**Decision**: Based on owner authorization and privacy evidence:
- `google/gemma-4-26b-a4b-it:free` → cheap, standard tiers
- `google/gemma-4-31b-it:free` → standard, hard tiers
- `recursive/flint-v1.1:free` → **REMOVED** from automatic routing (no ZDR endpoint, not authorized for Safety Retention)

**Config** (`config/models.json`):
- OpenRouter default model: `google/gemma-4-26b-a4b-it:free`
- Tier routes updated to only include authorized Gemma models
- Pricing table updated (zero cash price for both Gemma models)
- Fallback sequence preserved: OpenCode Go → Approved OpenRouter → Paid providers → Ollama

---

### Phase 9 — Verify Runtime Safety ✅ FIXED

**Verified Implementation** (`src/providers/provider.ts`):
- ✅ Missing OpenRouter credentials → safe skip
- ✅ Free routes available when paid spending disabled
- ✅ Unknown pricing fails closed
- ✅ Unexpected paid endpoints blocked (evaluation `max_price: 0`, runtime budget)
- ✅ Provider restrictions not silently relaxed (ZDR/data_collection enforcement)
- ✅ Rate-limit responses trigger bounded fallback (goCooldowns 5hr)
- ✅ Provider outages trigger bounded fallback (failover logic)
- ✅ Explicit free model IDs cannot switch to paid variants (provider preferences)
- ✅ Existing privacy restrictions effective (productionPrivacyEligibility)
- ✅ OpenCode Go routing preserved (modelRoutes)
- ✅ Budget ledger behaviour intact

---

### Phase 10 — Correct Documentation ✅ FIXED

**Changes** (`README.md`):
- Removed "OpenRouter exclusively manual" contradiction; clarified explicit selection available
- Removed duplicate model table; referenced `config/models.json` as authoritative
- Added model status definitions (Discovered/Compatible/Evaluated/Approved)
- Documented actual provider privacy restrictions (ZDR, Safety Retention)
- Documented evaluation limitations
- Documented SQLite migration for `actual_model` column
- Clarified actual model attribution (OpenRouter metadata, NULL when unavailable)

---

### Phase 11 — Regression Tests and Quality Checks ✅ FIXED

**Results**:
- **Formatting**: `git diff --check` — clean
- **Type Checking**: `npm run typecheck` — clean
- **Unit Tests**: `npm test` — 346 tests pass
- **Integration Tests**: All test files pass
- **Build Checks**: TypeScript compilation clean

**New Regression Tests Added**:
1. SQLite migration with legacy database (memory.test.ts)
2. Fresh database column verification (memory.test.ts)
3. OpenRouter privacy eligibility enforcement (model-evaluation.test.ts)
4. Provider-specific policy lookup (model-evaluation.test.ts)
5. Future-dated evidence rejection (model-evaluation.test.ts)
6. OpenRouter actual model extraction (provider-usage.test.ts)
7. OpenRouter metadata absent handling (provider-usage.test.ts)
8. Gemma endpoint restrictions in evaluation runner (evaluate-models.ts)
9. Gemma endpoint restrictions in runtime provider (provider.ts)
10. Flint removal from routing (model-catalogue.test.ts, provider-chain.test.ts)

---

### Phase 12 — Independent Review ⚠️ PENDING

**Status**: Changes pushed to PR #32 branch (commit d7bc2d8). Ready for independent review workflow.

---

## Evidence Summary

| Category | Status | Details |
|----------|--------|---------|
| Database Migration | ✅ Tested | Legacy DB migration + fresh DB verification |
| Privacy Enforcement | ✅ Tested | 21 eligibility tests covering all providers |
| OpenRouter Privacy Data | ✅ Verified | API endpoint inspection for 3 target models |
| Evaluation Paths | ✅ Tested | OpenCode-only, OpenRouter-only, mixed, offline |
| Evidence Freshness | ✅ Tested | Future-dated, stale, expired, provider-isolated |
| Actual Model Attribution | ✅ Tested | Metadata extraction + absent handling |
| Runtime Safety | ✅ Verified | All 11 safety properties confirmed in code |
| Documentation | ✅ Updated | README contradictions resolved |
| Quality Gates | ✅ Pass | Format, typecheck, 346 tests, diff check |
| Live Evaluation | ⚠️ Blocked | Upstream rate limits on free tier shared pool |

---

## Resource Consumption

| Metric | Value |
|--------|-------|
| Live Inference Requests Attempted | ~10 (all rate-limited HTTP 429) |
| Paid Inference | $0.00 |
| Test Execution Time | ~9s full suite |
| New Test Lines | ~500 |

---

## Remaining Risks and Limitations

1. **Live Evaluation Evidence Missing**: Production route selection for Gemma models based on owner authorization and privacy evidence only, not live evaluation scores. Owner may run evaluations later when rate limits reset or with BYOK.

2. **OpenRouter Free Tier Rate Limits**: The free Google AI Studio endpoints on OpenRouter's shared pool have very restrictive rate limits. This is an upstream limitation, not a code issue.

3. **DeepSeek Expiry**: DeepSeek models expired 2026-11-30; correctly rejected at current catalogue checkedAt (2026-12-05).

4. **Independent Review**: Pending execution/availability of review workflow.

---

## Required Owner Decisions

1. **Run Live Evaluations Later**: When rate limits reset or with BYOK, run:
   ```bash
   npm run evaluate-models -- --run --tier cheap --models "google/gemma-4-26b-a4b-it:free" --no-extra-usage --out eval-cheap.json
   npm run evaluate-models -- --run --tier standard --models "google/gemma-4-26b-a4b-it:free,google/gemma-4-31b-it:free" --no-extra-usage --out eval-standard.json
   npm run evaluate-models -- --run --tier hard --models "google/gemma-4-31b-it:free" --no-extra-usage --out eval-hard.json
   ```

2. **Review Workflow**: Confirm availability of independent review workflow for Phase 12.

---

## Final PR Status

- **Branch**: feat/openrouter-explicit-models (d7bc2d8)
- **PR**: #32 (draft)
- **Merge**: NOT authorized — pending owner review and independent review
- **Checks**: All passing (format, typecheck, 346 tests, diff)
- **Live Evaluation**: Blocked by upstream rate limits (documented)