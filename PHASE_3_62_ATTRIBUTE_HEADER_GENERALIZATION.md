# Phase 3.62 — Technical Attribute Header Generalization

**Worktree:** `D:\CatalogOS-phase-3.59-benchmark` (`phase-3.59-extraction-benchmark`)  
**Original Main Worktree:** `D:\CatalogOS` (untouched, `235` status entries)  
**Budget:** ₹0  
**Date:** 2026-12-31  
**Verdict:** **FIXED**

---

## 1. Root Cause & Source Path

Tracing `syn-07-varied-attribute-terminology` (`Cat. No. | Product name | Nominal Current | Short-Circuit Rating` with `GG-250-3P | GridGuard 250A 3P | 250 A | 36 kA`) through `extractFromBuffer()` → `classifyTableColumns()` → `ATTRIBUTE_ALIAS_INDEX`:
- `normaliseHeader('Short-Circuit Rating')` (`packages/shared/src/attributes.ts:206`) produces `'short circuit rating'`.
- `ATTRIBUTE_DEFINITIONS` for `breaking_capacity` (`packages/shared/src/attributes.ts:78-81`) already included `'short circuit capacity'`, `'short-circuit capacity'`, `'interrupting rating'`, `'interrupting capacity'`, `'icn'`, `'icu'`, and `'breaking capacity'`, but omitted `'short circuit rating'` and related standard breaking-capacity aliases. As a result, `ATTRIBUTE_ALIAS_INDEX['short circuit rating']` was `undefined` and the `36 kA` column was dropped.
- Separately, the remaining `2` attribute FPs / `2` attribute FNs in the aggregate synthetic score belong to `syn-01-conventional-alphanumeric`, where the extractor emits canonical `poles = "3"` / `"4"` (`unit: null`) while the independently authored synthetic GT wrote `"3P"` / `"4P"` (GT intentionally left unchanged).

---

## 2. Files Changed & Reasoning

- `packages/shared/src/attributes.ts` (`breaking_capacity` aliases, lines 78–83): Added `'short circuit rating'`, `'short-circuit rating'`, `'short circuit breaking capacity'`, `'short-circuit breaking capacity'`, `'rated short circuit capacity'`, and `'rated short-circuit capacity'` to `breaking_capacity` (`unit: 'kA'`). No alias collisions; unrelated ratings (`Rated current`, `Rated voltage`, bare `Rating`) remain unaffected.
- `apps/api/src/__tests__/pdf-table-classifier.test.ts` (lines 1080–1113): Added Phase 3.62 test verifying `Short-Circuit Rating` variants map to `breaking_capacity` while `Nominal Current`, `Rated voltage`, and bare `Rating` (`36 kA`) do not.
- `apps/api/src/__tests__/benchmark-synthetic.test.ts` (line 79): Tightened non-regression bound `attributeMetrics.tp >= 14`.
- `PHASE_3_62_ATTRIBUTE_HEADER_GENERALIZATION.md`: This report.

---

## 3. Before / After Synthetic Benchmark Comparison (`1.0.0-synthetic`, `1.0.0-ts`)

| Metric | Phase 3.61 Baseline | Phase 3.62 After Fix | Delta |
|---|---:|---:|---:|
| SKU TP / FP / FN (F1) | `9 / 0 / 0` (`1.0`) | `9 / 0 / 0` (`1.0`) | Preserved |
| Family Accuracy | `8/9 (0.8889)` | `8/9 (0.8889)` | Preserved |
| Attribute TP / FP / FN | `13 / 2 / 3` | **`14 / 2 / 2`** | `+1` TP, `-1` FN |
| Attribute P / R / F1 | `0.8667 / 0.8125 / 0.8387` | **`0.875 / 0.875 / 0.875`** | `+0.0363` F1 |
| `syn-07` Attribute F1 | `0.6667` (`1/2`) | **`1.0` (`2/2`)** | Resolved |
| Negative Controls (Zero-Product / Record) | `0/2` / `0` | `0/2` / `0` | Preserved |
| Provenance Coverage | `9/9 (1.0)` | `9/9 (1.0)` | Preserved |

---

## 4. Full Verification Results (After Final Edit)

- `npm run test:benchmark -w @catalogos/api`: **`2 passed (2)`** files, **`4 passed (4)`** tests (`3.44s`), deterministic.
- `npm run test -w @catalogos/api -- src/__tests__/pdf-table-classifier.test.ts`: **`43 passed (43)`** (`1.11s`).
- `npm run typecheck` (`@catalogos/shared`, `@catalogos/api`, `@catalogos/web`): **`0` errors**.
- `npm run test -w @catalogos/web`: **`10 passed (10)`** files, **`52 passed (52)`** tests (`19.43s`).
- `npm run build -w @catalogos/web`: `vite build` succeeded (`8.86s`).
- `npm run test -w @catalogos/api` (`CATALOGOS_PG_TEST_URL=''`, `CATALOGOS_REQUIRE_POSTGRES='0'`): **`43 passed | 4 skipped (47)`** files, **`642 passed | 33 skipped (675)`** tests (`606.48s`, `0` failed).
  - *Skipped separately:* `29` tests across 4 PostgreSQL 17 suites (`postgres-concurrency.test.ts`, `postgres-retry-state-machine.test.ts`, `postgres-migration-upgrade.test.ts`, `postgres-execution-timeouts.test.ts`, gated on `CATALOGOS_PG_TEST_URL`), plus `4` pre-existing skipped unit tests (`pdf-entity-pipeline.test.ts`: 2, `pdf-entity-matrix.test.ts`: 1, `pdf-entity-orchestrator.test.ts`: 1).
- `git diff --check`: **`0`**.

---

## 5. Remaining Extraction Limitations

- `syn-03-continuation-no-family` page-2 continuation family inheritance (`8/9` family accuracy) remains open.
- `syn-01` `poles` canonical `"3"` vs GT `"3P"` representation difference accounts for the remaining `2` attribute FP / `2` FN in the synthetic suite.
- Historical 4-manufacturer pilot (`336/336`) remains `NOT AVAILABLE` on `main`.
