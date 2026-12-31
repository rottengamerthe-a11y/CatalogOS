# Phase 3.64 — Historical Manufacturer Benchmark Recovery & Reproducibility Audit

**Worktree:** `D:\CatalogOS-phase-3.59-benchmark` (`phase-3.59-extraction-benchmark`)  
**Original Main Worktree:** `D:\CatalogOS` (untouched, `235` status entries)  
**Budget:** ₹0  
**Date:** 2026-12-31  
**Verdict:** **`PARTIALLY RECOVERED`**

---

## 1. Asset Discovery Scope & Locations Searched

Searched (read-only, no indiscriminate full-disk scan):
- All CatalogOS worktrees (`D:\CatalogOS`, `D:\CatalogOS-phase-3.59-benchmark`, `D:\CatalogOS-ci-verify`, `D:\CatalogOS-phase-3.46-ci`, `D:\CatalogOS-phase-3.48-integration`, `D:\CatalogOS-phase-3.49-runtime-resilience`, `D:\CatalogOS-phase-3.51-integration`, `D:\CatalogOS-phase-3.52.3-ci-diagnostics`, `D:\CatalogOS-phase-3.54-verify`, `D:\CatalogOS-phase-3.55-staging`, `D:\CatalogOS-phase-3.58-extraction-audit`, `D:\CatalogOS-vercel-showcase`)
- Git history across all branches (`git log --all --name-only`)
- User-owned directories (`C:\Users\dell\Downloads`, `C:\Users\dell\Documents`, `C:\Users\dell\Desktop`, `C:\Users\dell\AppData\Local\Temp`)

---

## 2. Asset Inventory & Integrity Verification

| Asset | Status | Exact Path / Location | Size (bytes) | Actual SHA-256 vs. Expected | Format / Readability |
|---|---|---|---:|---|---|
| **1. `evaluator.py` (`v2.35.1`)** | **RECOVERED** | `D:\CatalogOS\benchmark_evaluator\evaluator.py` (untracked) | 36,536 | `87EC9D05D1A5E5BCF50BD1A899811FBF7E777D95C3972EE7676A664C20172C20` | Python 3 stdlib only (`csv`, `hashlib`, `json`, `re`, `dataclasses`, `pathlib`); `EVALUATOR_VERSION = "2.35.1"` |
| **2. Ground-Truth CSV (`human_adjudicated_annotations.csv`, 403 rows)** | **MISSING** | Not found in any worktree, Git history, `Downloads`, `Documents`, `Desktop`, or `Temp` | — | Expected `C62518D58FA916872F18A28C184452E55B9A3B707EEFF542FE5B70190C5D9E5C` (absent) | Note: `C:\Users\dell\Downloads\ground_truth_dataset_final.zip` contains `adjudication_template.csv` + cropped `packets/*.json`, **not** the 403-row pilot CSV |
| **3. Legrand Main PDF (`be_en_DPX_moulded_case_circuit_breakers.pdf`)** | **MISSING** | Not found in any searched location or Git history | — | Expected `529D264B3F6D6F2107EE2EA606D63D2D5B073A7A53AD13D91E9C0162CF24DE34` (absent) | — |
| **4. Legrand Tech PDF (`F01364EN06_DPX3_250TM.pdf`)** | **RECOVERED** | `D:\CatalogOS-phase-3.59-benchmark\apps\api\src\__tests__\fixtures\F01364EN06_DPX3_250TM.pdf` (and tracked on `main` + worktrees) | 1,574,059 | `AEA95F2C74C42E5FCACDFACA935D5454DCDA69CE94200D612C5A268596441334` (**Exact match**) | PDF, `readPdf()` verified: **14 pages** |
| **5. Rockwell PDF (`rapid-ca001_-en-p.pdf`)** | **MISSING** | Not found in any searched location or Git history | — | Expected `57030613D09081C10177926BC5D59F69EB5813F1A9B7DC2AAB9C4C887681F8FD` (absent) | — |
| **6. Schneider PDF (`LVED212091EN-EZC-catalog-2024-09-24.pdf`)** | **RECOVERED** | `D:\CatalogOS\apps\api\.var\storage\repro\1a269f19-e723-45d6-88c7-2fa4ab9ab488\790f0bc0-0daf-4860-8f56-624c7672483b\LVED212091EN-EZC-catalog-2024-09-24.pdf` (untracked) | 12,832,255 | `E16607C1526EEB78A70FEC680DC45227DC2827743BD5A6554B4DC0AF2C633D53` (**Exact match**) | PDF, `readPdf()` verified: **86 pages** |

---

## 3. Ground-Truth Integrity Assessment

- Because `human_adjudicated_annotations.csv` (`403` rows: `336` product + `67` negative controls) is **missing**, its schema, rows, and source references cannot be inspected or verified in this session.
- Historical documentation records its provenance as `SINGLE_HUMAN_REVIEWER_WITH_AI_SOURCE_AUDIT` — meaning even if restored, it represents single-reviewer adjudication rather than independent multi-reviewer validation.
- Per Phase 3.64 rules, no ground truth was reconstructed or fabricated.

---

## 4. Reproducibility Design & Exact Blockers

### How Historical Evaluation Would Execute Once Assets Are Restored
1. **Inputs:** All 4 PDFs verified against their expected SHA-256 hashes + `human_adjudicated_annotations.csv` verified against `C62518D58FA916872F18A28C184452E55B9A3B707EEFF542FE5B70190C5D9E5C`.
2. **Production Extraction Entrypoint:** `extractFromBuffer(buffer, fileName, false, { provider: null, pdfEntityAssemblyMode: 'enabled' })` (`apps/api/src/services/extract/index.ts:388`, deterministic mode, `AI_PROVIDER=local`).
3. **Prediction Mapping & Scoring:** Serialize `ExtractionResult.products` (with `pdf_sha256`, `page`, `sku`, `name`, `productFamily`, `attributes`, `locator`) into the JSON prediction artifact consumed by `evaluator.py` (`v2.35.1`) `run_multi_benchmark()`, scoring exact/normalized SKU P/R/F1, product names, attributes (key/value/unit/conditions), source traceability, and negative-control FPs across all 15 pilot pages.

### Exact Blockers Preventing Reproduction Today
1. Missing `human_adjudicated_annotations.csv`.
2. Missing `be_en_DPX_moulded_case_circuit_breakers.pdf` (Legrand Main).
3. Missing `rapid-ca001_-en-p.pdf` (Rockwell).

---

## 5. Recommended Next Phase

1. **If the user has an external backup** of `human_adjudicated_annotations.csv`, `be_en_DPX_moulded_case_circuit_breakers.pdf`, and `rapid-ca001_-en-p.pdf`: restore them to a local benchmark runner directory and execute `evaluator.py` (`v2.35.1`) against the current `phase-3.59-extraction-benchmark` extractor.
2. **Otherwise:** Review, commit, and publish the Phase 3.59–3.63 synthetic benchmark + extraction fixes (`D:\CatalogOS-phase-3.59-benchmark`) via PR to `main`, and build a fresh, versioned, independently adjudicated ground-truth benchmark starting from authorized PDFs.
