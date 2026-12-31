# Phase 3.61 — Deterministic Reference-Table False-Positive Reduction

**Worktree:** `D:\CatalogOS-phase-3.59-benchmark` (`phase-3.59-extraction-benchmark`)  
**Original Main Worktree:** `D:\CatalogOS` (untouched, `235` status entries)  
**Budget:** ₹0  
**Date:** 2026-12-31  
**Verdict:** **`FIXED — REGRESSION VERIFIED`**

---

## 1. Root Cause Analysis

`syn-05-motor-coordination-ref` (`Motor kW | Motor FLC | Circuit breaker | Contactor | Thermal overload relay` with rows `EZC100N3015 | LC1D09 | LRD14` and `EZC100N3025 | LC1D18 | LRD21`) produced 4 false-positive products (`EZC100N3015`, `LC1D09`, `EZC100N3025`, `LC1D18`) in `PASSTHROUGH_ONLY` routing inside `isMotorCoordinationReferenceTable()` (`apps/api/src/services/extract/pdf-entity-orchestrator.ts:521`):

1. **Overfitted header requirements:** The existing Phase 3.08 check required all 5 Schneider-P68-specific signals (`P (kW)`, `I (A)`, `voltageBands >= 2`, `Type`, `In (A)` / `Rating`), missing `"Motor kW"`, `"Motor FLC"`, single-voltage `(400V AC)`, and explicit multi-device role columns (`Circuit breaker`, `Contactor`, `Thermal overload relay`).
2. **Header row classification gap:** The column-header row (`P1-T0-R1`) was preceded by title row `P1-T0-R0`, so `P1-T0-R1` arrived as `role: 'unknown'` (`isHeaderCandidate: false`) and was omitted by the `row.isHeaderCandidate || row.role === 'table_header'` scan.
3. **Inferred `role: 'sku'` early return:** Because `Circuit breaker` contained alphanumeric SKU tokens, `classifyPdfTable` could mark it `role: 'sku'` despite having no commercial SKU header, causing `if (columnClassifications.some((c) => c.role === 'sku')) return false` to exit before inspecting headers.

---

## 2. Production Code Path & Files Changed

### Exact Production Change (`apps/api/src/services/extract/pdf-entity-orchestrator.ts:521-598`)
In `isMotorCoordinationReferenceTable()`:
- Preserved the existing Schneider P68 multi-voltage rule (`!hasInferredSkuCol && hasMotorPowerHeader && hasMotorCurrentHeader && voltageBands.size >= 2 && hasTypeHeader && hasBreakerRatingHeader`).
- Included pre-data rows (`i < firstSkuRowIdx`) in `headerTexts` so unflagged header rows beneath a title row are inspected.
- Expanded `hasSkuHeaderHint` to also guard `\bsku\b` and `\breference\(?s?\)?\b` so tables with commercial SKU/Reference headers are never excluded.
- Added a narrow **multi-device coordination combination** branch requiring:
  1. Zero commercial SKU header hints (`!hasSkuHeaderHint`).
  2. A motor-input rating header (`motor power/kw/hp/flc/current`, `flc`, or `P (kW)` + `I (A)`).
  3. At least 2 distinct coordination-device role columns across `breaker` (`circuit breaker`, `mccb`, `mcb`, `breaker`, `switch-disconnector`, `fuse`), `contactor`, and `relay` (`overload relay`, `thermal overload`, `starter relay`).

### Files Changed
- `apps/api/src/services/extract/pdf-entity-orchestrator.ts` — narrow multi-device coordination gate in `isMotorCoordinationReferenceTable()`
- `apps/api/src/__tests__/pdf-entity-orchestrator.test.ts` — Phase 3.61 regression test (multi-device coordination rejection + single-product `Catalog No.` selection table preservation)
- `apps/api/src/__tests__/benchmark-synthetic.test.ts` — tightened non-regression assertions (`fp === 0`, `f1 === 1`, `negativeControls === 0`)
- `PHASE_3_61_REFERENCE_TABLE_FALSE_POSITIVE_REDUCTION.md` — this report

---

## 3. Before / After Synthetic Benchmark Comparison (`1.0.0-synthetic`, `1.0.0-ts`)

| Metric | Phase 3.60 Baseline | Phase 3.61 After Fix | Delta |
|---|---:|---:|---:|
| SKU TP / FP / FN | `9 / 4 / 0` | **`9 / 0 / 0`** | `-4` FP |
| SKU Precision / Recall / F1 | `0.6923 / 1.0 / 0.8182` | **`1.0 / 1.0 / 1.0`** | `+0.3077` P, `+0.1818` F1 |
| Family Accuracy | `8/9 (0.8889)` | `8/9 (0.8889)` | Unchanged |
| Attribute TP / FP / FN (F1) | `13 / 2 / 3 (0.8387)` | `13 / 2 / 3 (0.8387)` | Unchanged |
| Negative Controls (Zero-Product / Record-Level) | `1/2` / `4` | **`0/2` / `0`** | Resolved |
| Provenance Coverage | `9/9 (1.0)` | `9/9 (1.0)` | Unchanged |

---

## 4. Verification Results (After Final Edit)

- `npm run test:benchmark -w @catalogos/api`: **`2 passed (2)`** files, **`4 passed (4)`** tests (`4.60s`), deterministic.
- `npm run test -w @catalogos/api -- src/__tests__/pdf-entity-orchestrator.test.ts`: **`30 passed | 1 skipped (31)`** (`104ms`).
- `npm run test -w @catalogos/api` (`CATALOGOS_PG_TEST_URL=''`, `CATALOGOS_REQUIRE_POSTGRES='0'`): **`43 passed | 4 skipped (47)`** files, **`641 passed | 33 skipped (674)`** tests (`761.62s`, `0` failed).
- `npm run typecheck -w @catalogos/shared` & `npm run typecheck -w @catalogos/api`: **`0` errors**.
- `git diff --check`: **`0`**.

---

## 5. Remaining Limitations

- Synthetic `syn-03` continuation-table family inheritance (`8/9` family accuracy) and `syn-07` `Short-Circuit Rating` header alias (`13/16` attribute TP) remain open for future phases.
- Historical 4-manufacturer pilot benchmark (`336/336`) remains `NOT AVAILABLE` on `main`.
