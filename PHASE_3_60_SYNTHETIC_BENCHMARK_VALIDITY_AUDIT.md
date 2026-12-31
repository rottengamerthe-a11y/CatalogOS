# Phase 3.60 — Synthetic Benchmark Validity & Extraction Integration Audit

**Worktree:** `D:\CatalogOS-phase-3.59-benchmark` (`phase-3.59-extraction-benchmark`)  
**Base Commit:** `2a0d715be4b85a9b3b8e7357f276f3421cd60b06`  
**Budget:** ₹0  
**Date:** 2026-12-31  
**Verdict:** **`VALID — PRODUCTION EXTRACTION MEASURED`**

---

## 1. Execution-Path Trace

`apps/api/src/__tests__/benchmark-synthetic.test.ts` executes the actual production deterministic PDF extraction pipeline end-to-end with zero mocks or stubs:

1. `buildSyntheticDatasetBundle()` generates 7 `%PDF-1.4` `Buffer`s (`buildDeterministicPdf()`) and computes their SHA-256 hashes.
2. `validateDataset(manifest, fixtures, pdfBuffers)` verifies manifest schema, evaluator/dataset versions, unique IDs, GT page bounds, and buffer SHA-256 integrity.
3. For each fixture, `benchmark-synthetic.test.ts` calls the production entrypoint:
   `extractFromBuffer(buffer, fixture.fileName, false, { provider: null, pdfEntityAssemblyMode: 'enabled' })` (`apps/api/src/services/extract/index.ts:388`).
4. `extractFromBuffer` routes `.pdf` → `extractPdf()` → `readPdf(buffer)` (`pdfjs-dist`), `extractPdfTables()`, and `runPdfEntityAssembly()` (`pdf-entity-pipeline.ts`).
5. Returned `ExtractionResult.products` are mapped into `BenchmarkPrediction[]` and scored against independently authored `fixture.expectedProducts` / `expectedNegativeControls` via `evaluateBenchmark()`.

---

## 2. Fixture Authenticity & Production Parser Results (All 7 PDFs)

Verified directly by running `readPdf(buf)` and `extractFromBuffer(buf, fileName, false, { provider: null, pdfEntityAssemblyMode: 'enabled' })`:

| Fixture ID | Bytes | SHA-256 | `readPdf` Pages | `hasText` | `provider` / `aiUsed` | `recognized` | Predicted SKUs |
|---|---:|---|---:|---|---|---|---|
| `syn-01-conventional-alphanumeric` | 1,230 | `5E5A7828...86D43559` | 1 | `true` | `deterministic` / `false` | `true` | `2` (`AX-100-3P`, `AX-160-4P`) |
| `syn-02-numeric-spaced-sku` | 1,115 | `270346C9...878F972E` | 1 | `true` | `deterministic` / `false` | `true` | `2` (`810 101`, `810 102`) |
| `syn-03-continuation-no-family` | 1,342 | `79001773...6F6AB218` | 2 | `true` | `deterministic` / `false` | `true` | `2` (`AXC-125` p1, `AXC-250` p2 `family=null`) |
| `syn-04-multi-table-single-page` | 1,159 | `A60AF19A...DBA23EDA` | 1 | `true` | `deterministic` / `false` | `true` | `2` (`CLB-16`, `PLR-40`) |
| `syn-05-motor-coordination-ref` | 1,250 | `81BA4319...A1640ED0` | 1 | `true` | `deterministic` / `false` | `true` | `4` (`EZC100N3015`, `LC1D09`, `EZC100N3025`, `LC1D18` — FPs) |
| `syn-06-spec-only-negative-control` | 975 | `DFECDFC1...849B5622` | 1 | `true` | `deterministic` / `false` | `false` | `0` |
| `syn-07-varied-attribute-terminology` | 958 | `ADC23033...9D2114A` | 1 | `true` | `deterministic` / `false` | `true` | `1` (`GG-250-3P`, 1 attr) |

---

## 3. Mock / Bypass Inventory

- **Production extraction benchmark (`benchmark-synthetic.test.ts`):** **Zero mocks, zero stubs, zero manually supplied predictions.** Passing `provider: null` only disables the optional paid LLM fallback (matching `AI_PROVIDER=local` deterministic production configuration).
- **Unit test suite (`benchmark-evaluator.test.ts`):** Uses synthetic in-memory prediction objects intentionally to unit-test evaluator edge cases independently of extraction.

---

## 4. Metric Correctness Audit & Adversarial Coverage

- **SKU matching & page scoping:** Matches strictly on `(page, normalizedSku)`, preventing wrong-page matches from inflating TP.
- **Duplicate suppression:** First occurrence shifts the GT bucket (`tp += 1`); any subsequent identical `(page, normalizedSku)` is scored `fp += 1` and `duplicatePredictions += 1`.
- **Attribute & unit matching:** Scores `(key, value, unit)` tuples on matched SKUs with non-empty `expectedAttributes`; unit mismatches (`100 mA` vs `100 A`) fail both precision and recall.
- **Zero-product negative controls:** `computePrf(0, fp, 0)` yields vacuous `recall = 1`, which is explicitly paired with `precision = 0`, `f1 = 0`, and `negativeControls.zeroProductFixturesWithFps` (`1/2`) + `recordLevelFps` (`4`).
- **Correction made:** Added an adversarial unit test in `apps/api/src/__tests__/benchmark-evaluator.test.ts` verifying wrong-page SKU rejection (`TP=1, FP=1, FN=1`) and unit-mismatched attribute rejection (`attr.tp=0, attr.fp=1, attr.fn=1`).

---

## 5. Verification Results (After Final Edit)

- `npm run test:benchmark -w @catalogos/api`: **`2 passed (2)`** files, **`4 passed (4)`** tests (`4.56s`), deterministic across consecutive runs.
  - Synthetic metrics unchanged: `SKU TP=9 FP=4 FN=0 P=0.6923 R=1 F1=0.8182`, `Family=8/9 (0.8889)`, `Attributes TP=13 FP=2 FN=3 P=0.8667 R=0.8125 F1=0.8387`, `NegControls=1/2 zero-product fixtures / 4 record-level FPs`, `Provenance=9/9 (1.0)`.
- `npm run typecheck -w @catalogos/shared`: passed (`0` errors).
- `npm run typecheck -w @catalogos/api`: passed (`0` errors).
- `git diff --check`: passed (`0`).
- **Limitations:** Measures deterministic (`AI_PROVIDER=local`) PDF extraction on 7 single-font synthetic fixtures; does not measure scanned/OCR PDFs, paid LLM fallback, or real-world manufacturer catalog generalization (`historical-4mfr-pilot-v2.35.1` remains `NOT AVAILABLE`).
