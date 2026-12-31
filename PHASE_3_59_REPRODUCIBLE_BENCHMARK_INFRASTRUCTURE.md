# Phase 3.59 — Reproducible Extraction Benchmark Infrastructure

**Worktree:** `D:\CatalogOS-phase-3.59-benchmark`  
**Branch:** `phase-3.59-extraction-benchmark` (from `origin/main` `2a0d715be4b85a9b3b8e7357f276f3421cd60b06`)  
**Original Main Worktree:** `D:\CatalogOS` (untouched, `235` status entries)  
**Budget:** ₹0  
**Status:** **IMPLEMENTED — SYNTHETIC BENCHMARK VERIFIED**

> **Explicit Historical Disclaimer:** Historical pilot results (`336` TP / `0` FP / `0` FN from Phase 3.08) were **not** reproduced because the historical ground-truth CSV and proprietary manufacturer PDFs are not redistributed in version control. Synthetic fixture results below do **not** represent production extraction accuracy or cross-manufacturer generalization.

---

## 1. Initial and Final Git State

- **Base commit:** `2a0d715be4b85a9b3b8e7357f276f3421cd60b06` (`origin/main`)
- **Final state:** Uncommitted local changes in `D:\CatalogOS-phase-3.59-benchmark` only (no commits, no pushes, no merges, no deployments; production extraction code untouched).
- **Files Added:**
  - `apps/api/src/benchmark/types.ts`
  - `apps/api/src/benchmark/evaluator.ts`
  - `apps/api/src/benchmark/synthetic-fixtures.ts`
  - `apps/api/src/__tests__/benchmark-evaluator.test.ts`
  - `apps/api/src/__tests__/benchmark-synthetic.test.ts`
  - `PHASE_3_59_REPRODUCIBLE_BENCHMARK_INFRASTRUCTURE.md`
- **Files Modified:**
  - `apps/api/package.json` (added `"test:benchmark"`)
  - `.github/workflows/ci.yml` (added `Synthetic extraction benchmark` step in `quality` job)

---

## 2. Evaluator Provenance & Version

- **Implemented Evaluator Version:** `1.0.0-ts` (`apps/api/src/benchmark/evaluator.ts`)
- **Why not restore `D:\CatalogOS\benchmark_evaluator\evaluator.py` (`2.35.1`) directly:**
  - `evaluator.py` (`2.35.1`) is Python-only, hardcodes `PILOT_PAGE_REGISTRY` to the 15 historical proprietary PDF SHA-256 page keys, and enforces `enforce_pilot_counts=True` against `human_adjudicated_annotations.csv`.
  - Implementing `1.0.0-ts` in TypeScript allows direct, dependency-free execution against `extractFromBuffer()` inside `@catalogos/api` Vitest and GitHub Actions CI while preserving strict dataset validation, normalized SKU/attribute/family scoring, negative-control accounting, and `NOT AVAILABLE` reporting for missing real-world datasets.

---

## 3. Synthetic Dataset Manifest & Hashes (`datasetVersion: 1.0.0-synthetic`)

All 7 fixtures are generated deterministically via `buildDeterministicPdf()` (`%PDF-1.4` Helvetica positioned text runs), marked `synthetic: true`, and annotated independently of extractor predictions:

| Fixture ID | Category | SHA-256 | Expected SKUs | Neg. Controls |
|---|---|---|---:|---:|
| `syn-01-conventional-alphanumeric` | `conventional_alphanumeric` | `5E5A7828C7A7658EF502402E31DA29BEDF6B7DC3742E1CAD04AB41FE86D43559` | 2 | 0 |
| `syn-02-numeric-spaced-sku` | `numeric_sku` | `270346C94B249BEEA0168FB4DA5D471565D5C7253CC6DE0701458E35878F972E` | 2 | 0 |
| `syn-03-continuation-no-family` | `continuation_no_family` | `79001773B5149B70CF4E4FD4C49EEFCBEF87D93D6EB90F1D1743F28C6F6AB218` | 2 | 0 |
| `syn-04-multi-table-single-page` | `multi_table_single_page` | `A60AF19A903353734626A91CC8DB6D1922BD691BBCAE350B9CA2E39EDBA23EDA` | 2 | 0 |
| `syn-05-motor-coordination-ref` | `reference_table_negative_control` | `81BA4319851C6C19E6CB61115E8DBFD7B3EA772A908F1F0FE2EEFF45A1640ED0` | 0 | 2 (zero-product) |
| `syn-06-spec-only-negative-control` | `spec_only_negative_control` | `DFECDFC181305D0EF8C1C68DF5EA603D180F9DC5AABA760DE70C5E2B849B5622` | 0 | 0 (zero-product) |
| `syn-07-varied-attribute-terminology` | `varied_attribute_terminology` | `ADC23033F5C0D560E4AB7027A72BA3A82FAA30C4F311FFB4264B3C1989D2114A` | 1 | 0 |

- **Real-World Dataset Status (`historical-4mfr-pilot-v2.35.1`):** `NOT AVAILABLE` (historical ground-truth CSV and proprietary manufacturer PDFs are not redistributed in version control).

---

## 4. Synthetic Benchmark Results (`provider: null`, `pdfEntityAssemblyMode: 'enabled'`)

- **SKU Metrics:** `TP=9`, `FP=4`, `FN=0`, `Precision=0.6923`, `Recall=1`, `F1=0.8182`, `duplicatePredictions=0`
- **Family Accuracy:** `8/9` (`0.8889`) — `syn-03` page-2 continuation lost `ApexCompact Series MCCB`
- **Attribute Metrics:** `TP=13`, `FP=2`, `FN=3`, `Precision=0.8667`, `Recall=0.8125`, `F1=0.8387`
- **Negative Controls:** `zeroProductFixturesWithFps=1/2` (`syn-05-motor-coordination-ref` emitted 4 FPs: `EZC100N3015`, `EZC100N3025`, `LC1D09`, `LC1D18`), `recordLevelFps=4`
- **Provenance Coverage:** `9/9` (`1.0`)
- **Determinism:** Two consecutive `runSyntheticExtraction()` executions produced deep-equal JSON reports.

---

## 5. CI Integration & Verification Results

- **CI Workflow (`.github/workflows/ci.yml`):** Added `Synthetic extraction benchmark` (`npm run test:benchmark -w @catalogos/api`, ~4.5s) in the `quality` job. Validated with `npx --yes js-yaml .github/workflows/ci.yml` (exit `0`).
- **Verification Runs (all passed after final edit):**
  - `npm run test:benchmark -w @catalogos/api`: `2 passed (2)` files, `3 passed (3)` tests (`4.46s`).
  - `npm run typecheck` (`shared` + `api` + `web`): `0` errors.
  - `npm run test -w @catalogos/api` (`CATALOGOS_PG_TEST_URL=''`, `CATALOGOS_REQUIRE_POSTGRES='0'`): `43 passed | 4 skipped (47)` files, `639 passed | 33 skipped (672)` tests (`783.00s`).
  - `npm run test -w @catalogos/web`: `10 passed (10)` files, `52 passed (52)` tests (`21.90s`).
  - `npm run build -w @catalogos/web`: `vite build` succeeded (`11.91s`).
  - `git diff --check`: exit `0`.

---

## 6. Known Limitations

- Synthetic fixtures are single-font (`Helvetica`) positioned-text PDFs and do not capture scanned PDFs, rotated text, or multi-column graphic borders.
- Historical 4-manufacturer pilot results (`336/336`) remain unverified on `main` until authorized PDFs and ground truth are available.
- Synthetic baseline non-regression bounds (`syn-05` <= 4 FPs, `syn-03` >= 8/9 family) intentionally preserve the current baseline gaps without altering production extraction code in Phase 3.59.
