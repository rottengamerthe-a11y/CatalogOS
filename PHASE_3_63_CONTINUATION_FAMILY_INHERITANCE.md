# Phase 3.63 — Continuation-Table Product Family Inheritance

**Worktree:** `D:\CatalogOS-phase-3.59-benchmark` (`phase-3.59-extraction-benchmark`)  
**Original Main Worktree:** `D:\CatalogOS` (untouched, `235` status entries)  
**Budget:** ₹0  
**Date:** 2026-12-31  
**Verdict:** **FIXED**

---

## 1. Root Cause Analysis (`syn-03-continuation-no-family`)

Tracing `syn-03-continuation-no-family` through `runPdfEntityAssembly()` (`apps/api/src/services/extract/pdf-entity-pipeline.ts`):
1. **Page 1 (`P1-T0`):** Row 0 (`ApexCompact Series MCCB`, `fontSize: 13`) is absorbed as a family banner/header above Row 1 (`Catalog No | Description | Current`), so `AXC-125` resolves `productFamily = "ApexCompact Series MCCB"`.
2. **Per-page state reset (`pdf-entity-pipeline.ts:2035-2043`):** `for (const pageGeom of pageGeometries)` reset all table/header/family state on every page boundary.
3. **Page 2 (`P2-T0`):** Row 0 (`Catalog No | Description | Current`) has no repeated family heading, so `familyText` was `null` and `AXC-250` received `productFamily = null`.
4. **Header-banner absorption detail:** Because `classifyTableColumns` joined Page 1's Row 0 (`ApexCompact Series MCCB`) into `col.headerText` (`"ApexCompact Series MCCB Catalog No"` vs `"Catalog No"` on Page 2), comparing `col.headerText` directly would miss the match; comparing the last column-header row (`table.headerRowIndices.at(-1)`) yields an exact `['catalog no', 'description', 'current']` match across both pages.

---

## 2. Implementation (`apps/api/src/services/extract/pdf-entity-pipeline.ts`)

Added bounded cross-page continuation family inheritance (`CrossPageContinuationTableContext`, `normalizeTableHeaderSignature`, `canInheritCrossPageFamily`):
- **Source capture:** Records `{ productFamily, sourcePage, sourceTableId, headerSignature, columnRoles }` from the last non-excluded product table on page $P$ only when it emits `>= 1` products with a single consistent non-null `productFamily`.
- **Strict continuation conditions (all required for `tableIndex === 0` on page $P + 1$):**
  1. `prev.sourcePage === input.page - 1` (immediately preceding page only; intervening narrative/empty/excluded pages reset context).
  2. `table.tableIndex === 0` (only the first table on the new page; later tables never inherit).
  3. Zero own `section_heading` / `section_header` / `banner` rows in `input.rows`.
  4. Zero unconsumed text items above `table.rows[0].top` (ignoring bare `Page N` / numeric running page numbers).
  5. Matching column-header signature (`>= 2` non-empty normalized column headers matching `prev.headerSignature`) or, for headerless continuations, matching column count and `columnRoles`.
- **Safe application (`mapOrchestratorOutputToProducts`):** Populates `productFamily` and appends a `product_family` provenance field (`[continued from p.<sourcePage> <sourceTableId>]`) only when `finalProduct.productFamily === null`; upgrades `placeholder_sku` to `family_fallback` without overwriting explicit `source_name` descriptions.

---

## 3. Additional Audit: `poles` (`"3"` / `"4"` vs `"3P"` / `"4P"`)

- In `packages/shared/src/attributes.ts:75`, `poles` is defined as a numeric attribute (`unit: null`, `range: [1, 24]`).
- In `apps/api/src/services/extract/value.ts:159-167`, `poles` intentionally normalizes `"3P"`, `"3 poles"`, `"three"` → canonical integer string `"3"` (`unit: null`), and `"4P"` → `"4"`.
- **Conclusion:** This is **legitimate canonical normalization** by the extractor; the `2` FP / `2` FN on `syn-01` (`"3P"` / `"4P"` in synthetic GT vs `"3"` / `"4"` predicted) is an evaluator-equivalence / GT-representation difference, not an extraction bug. Ground truth and evaluator matching were left untouched.

---

## 4. Regression Tests Added

- `apps/api/src/__tests__/pdf-entity-pipeline.test.ts` (`Phase 3.63`):
  - Three consecutive continuation pages (page 1 → page 2 → page 3 inheritance with preserved source pages) followed by a second unrelated table on page 3 (`UNR-10` remains `productFamily: null`).
  - Family change between pages (page 2 has its own family heading → resets to `Series Beta Switches`).
  - Intervening narrative-only page between page 1 and page 3 → breaks continuation evidence (`UNK-300` remains `productFamily: null`).
- `apps/api/src/__tests__/benchmark-synthetic.test.ts`: Tightened `familyAccuracy.matched === 9`.

---

## 5. Before / After Synthetic Benchmark (`1.0.0-synthetic`, `1.0.0-ts`)

| Metric | Phase 3.62 Baseline | Phase 3.63 After Fix | Delta |
|---|---:|---:|---:|
| SKU TP / FP / FN (F1) | `9 / 0 / 0` (`1.0`) | `9 / 0 / 0` (`1.0`) | Preserved |
| Family Accuracy | `8/9 (0.8889)` | **`9/9 (1.0)`** | **`+1` (`100%`)** |
| Attribute TP / FP / FN (F1) | `14 / 2 / 2` (`0.875`) | `14 / 2 / 2` (`0.875`) | Preserved |
| Negative Controls (Zero-Product / Record) | `0/2` / `0` | `0/2` / `0` | Preserved |
| Provenance Coverage | `9/9 (1.0)` | `9/9 (1.0)` | Preserved |

---

## 6. Full Verification Results (After Final Edit)

- `npm run typecheck` (`@catalogos/shared`, `@catalogos/api`, `@catalogos/web`): **`0` errors**.
- `npm run test:benchmark -w @catalogos/api`: **`2 passed (2)`** files, **`4 passed (4)`** tests (`3.64s`), deterministic.
- `npm run test -w @catalogos/api -- src/__tests__/pdf-entity-pipeline.test.ts src/__tests__/pdf-entity-orchestrator.test.ts`: **`2 passed (2)`** files, **`77 passed | 3 skipped (80)`** tests (`19.64s`).
- `npm run test -w @catalogos/web`: **`10 passed (10)`** files, **`52 passed (52)`** tests (`18.96s`).
- `npm run build -w @catalogos/web`: `vite build` succeeded (`8.40s`).
- `npm run test -w @catalogos/api` (`CATALOGOS_PG_TEST_URL=''`, `CATALOGOS_REQUIRE_POSTGRES='0'`): **`43 passed | 4 skipped (47)`** files, **`643 passed | 33 skipped (676)`** tests (`584.85s`, `0` failed).
  - *Skipped separately:* `29` PostgreSQL 17 integration tests across 4 files gated on `CATALOGOS_PG_TEST_URL` + `4` pre-existing skipped unit tests.
- `git diff --check`: **`0`**.

---

## 7. Remaining Limitations

- Continuation inheritance applies when `tableIndex === 0` on page $P + 1$ has no intervening heading; catalogs with running section headers repeated above continuation tables (e.g., `"EasyPact EZC100 (continued)"`) or multi-column page headers would need explicit running-header detection.
- `syn-01` `poles` canonical `"3"` vs GT `"3P"` remains an evaluator/GT representation difference (`Attribute F1 = 0.875`).
- Historical 4-manufacturer pilot (`336/336`) remains `NOT AVAILABLE` on `main`.
