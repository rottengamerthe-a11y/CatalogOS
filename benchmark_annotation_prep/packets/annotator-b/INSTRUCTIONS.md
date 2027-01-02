# Blind Annotation Instructions (Phase 3.68)

## 1. Blindness & Isolation Rules (Mandatory)
1. **Do NOT view CatalogOS predictions.** Annotators must never inspect CatalogOS extraction outputs, database rows, UI previews, or logs before completing and locking their annotations.
2. **Annotate independently.** Annotator A and Annotator B must not discuss page interpretations, SKU boundaries, or edge cases until both packets are submitted for adjudication.
3. **Source-only evidence.** Every field must be grounded strictly in the visual and textual content of the listed PDF page (`pdf_page_index` / `pdf_page_number`) in `selected_pages_manifest.json`. Do not infer unseen attributes from external websites or memory.

## 2. Record Status Definitions
Use exactly one of the four allowed `record_status` values per row:
- `CONFIRMED`: A clear, unambiguous orderable product/accessory SKU row (or distinct product record) present on the page with verifiable attributes.
- `AMBIGUOUS_EXCLUDED`: A borderline or partially illegible/ambiguous entry where the SKU, family, or attribute binding cannot be cleanly resolved from the page alone; record the reason in `notes`.
- `NO_PRODUCT_RECORD`: A page (typically a negative-control page such as dimensional drawings, tripping curves, marketing overview, or motor-coordination reference table) that contains **zero** orderable product records. Emit one row for that page with `record_status = "NO_PRODUCT_RECORD"` and `sku = null` (`""` in CSV).
- `NOT_ANNOTATED`: Reserved for unreviewed/pending rows prior to completion. Completed packets must have zero `NOT_ANNOTATED` rows.

## 3. Missing Values & Normalization
- Missing or non-applicable values must be `null` in JSON and empty (`""`) in CSV. Never write `"N/A"`, `"none"`, or `"-"`.
- Preserve exact printed SKU formatting (including internal spaces or hyphens).
- Record `source_quote` with a short verbatim snippet from the page supporting the row.

## 4. Adjudication Policy
1. After both `annotator-a` and `annotator-b` submit independent files, compare per-page `record_status`, `sku` sets, `product_family`, and attribute values.
2. Exact matches become `CONFIRMED` ground truth.
3. Disagreements (missing/extra SKUs, family assignment, or attribute mismatches) are resolved by joint review against the source PDF page, or marked `AMBIGUOUS_EXCLUDED` if genuinely ambiguous.
4. Compute inter-annotator agreement (e.g., SKU F1 / Cohen's kappa) before finalizing the adjudicated ground truth.

## 5. Single-Reviewer Fallback (`PROVISIONAL_SINGLE_REVIEWER`)
Because no independent second human reviewer is currently confirmed:
- If only Annotator A completes the packet, the resulting dataset **must** be labeled `PROVISIONAL_SINGLE_REVIEWER` in all benchmark reports and must **not** be presented as dual-annotated or independently adjudicated ground truth until Annotator B completes blind annotation and adjudication is performed.
