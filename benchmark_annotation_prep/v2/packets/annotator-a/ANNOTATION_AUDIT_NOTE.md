# Annotation Audit Note (Annotator A — Working)

## `LEG-P01` (`legrand-dpx3-250tm`, `pdf_page_index: 0`, `pdf_page_number: 1`)
- **Manifest Discrepancy:** Phase 3.68 `selected_pages_manifest.json` recorded `"expected_page_role": "negative_control"` (`"Dimensional drawings for fixed version and front terminals"`).
- **Source Verification:** Visual inspection of `F01364EN06_DPX3_250TM.pdf` (SHA-256 `AEA95F2C74C42E5FCACDFACA935D5454DCDA69CE94200D612C5A268596441334`, Page `1/14`) confirmed that while the bottom-right contains Section `3.1 Dimensions`, the bottom-left contains Section `2. RANGE` with three ordering tables (`Circuit breakers 25 kA / 36 kA`, `Circuit breakers 50 kA`, and `Switches`).
- **Resolution:** Retained `selected_pages_manifest.json` unmodified for provenance; annotated `pdf_page_index: 0` in `annotations_v2_working.json` as `HAS_PRODUCT_RECORDS` with 26 `CONFIRMED` `sellable_product` records (24 `DPX³ 250` circuit breakers + 2 `DPX³-I 250` switches), excluding the repeated header `Reference(s) : ...` summary.

## `LEG-P09` (`legrand-dpx3-250tm`, `pdf_page_index: 8`, `pdf_page_number: 9`)
- **Manifest Discrepancy:** Phase 3.68 `selected_pages_manifest.json` labeled `LEG-P09` as `"expected_page_role": "technical_spec_table"` based on the `Cage terminal use specifications` table.
- **Source Verification:** Full-page visual inspection of `F01364EN06_DPX3_250TM.pdf` Page `9/14` confirmed `17` orderable accessory `ref.` items across Sections `8.4 Connection accessories` (`8` items), `8.5 Mechanical accessories` (`5` items), and `8.6 Motor operator` (`4` items), alongside the non-SKU `Cage terminal use specifications` table.
- **Resolution:** Retained `selected_pages_manifest.json` unmodified; annotated `pdf_page_index: 8` in `annotations_v2_working.json` as `HAS_PRODUCT_RECORDS` with `17` `CONFIRMED` `accessory` records (`LEG-P09-001`–`017`), without copying Standard cage terminal table values onto `4 210 30`/`4 210 31`.
