# Blind Annotation Instructions (Schema v2.0.0 — Phase 3.72)

## 1. Blindness & Isolation Rules (Mandatory)
1. **Do NOT view CatalogOS predictions.** Annotators must never inspect CatalogOS extraction outputs, database rows, UI previews, or logs before completing and locking their annotations.
2. **Annotate independently.** Annotator A and Annotator B must not discuss page interpretations, SKU boundaries, or edge cases until both packets are submitted for adjudication.
3. **Source-only evidence.** Every field must be grounded strictly in the visual and textual content of the listed PDF page in `selected_pages_manifest.json`. Do not infer unseen attributes, units, or operating conditions.

## 2. Page Statuses (`pages[]`)
Every page in `selected_pages_manifest.json` must appear exactly once in `pages[]`:
- `HAS_PRODUCT_RECORDS`: At least one `CONFIRMED` `sellable_product` or `accessory` exists on the page.
- `NO_PRODUCT_RECORD`: Zero `CONFIRMED` sellable products or accessories exist on the page. Requires non-empty `page_notes` or `source_quote`. Optional `EXCLUDED_NON_PRODUCT` records may document technical references or incidental mentions.
- `AMBIGUOUS_PAGE_EXCLUDED`: Page cannot be reliably annotated (requires `page_notes`; 0 `CONFIRMED` records allowed).
- `NOT_ANNOTATED`: Pending draft only; rejected by final validation.

## 3. Record Categories & Statuses (`records[]`)
- `CONFIRMED` → `sellable_product` or `accessory` only. Requires non-empty `sku_raw`, `row_or_locator`, and `source_quote`. (`table_or_section_id` may be `null` for non-tabular diagrams/callouts.)
- `EXCLUDED_NON_PRODUCT` → `technical_reference` or `incidental_mention` only.
- `AMBIGUOUS_EXCLUDED` → any category, requires non-empty `notes`.
- `NOT_ANNOTATED` → draft only; rejected in completed submissions.

## 4. SKU Normalization (`sku_normalization_status`)
- `UNCHANGED`: `sku_normalized === sku_raw`.
- `NORMALIZED`: `sku_normalized !== sku_raw` with non-empty `sku_normalization_reason`.
- `UNRESOLVED`: `sku_normalized === null` with non-empty `sku_normalization_reason`.
- `NOT_ATTEMPTED`: `sku_normalized === null`.

## 5. Attributes (`attributes[]`) & Null Semantics
- Never use empty strings `""` or placeholders (`"N/A"`, `"NA"`, `"none"`, `"-"`). Use `null`.
- Every attribute requires `raw_value`, `source_quote`, and `source_locator`.
- If `normalized_value === null`, provide a non-empty `normalization_reason`.
- Capture separate attribute objects when `operating_condition` differs (e.g., `220/240 V` vs `400/415 V`).

## 6. Single-Reviewer Fallback (`PROVISIONAL_SINGLE_REVIEWER`)
If only Annotator A completes the packet, the locked dataset must be labeled `PROVISIONAL_SINGLE_REVIEWER` until an independent Annotator B completes blind annotation and adjudication.
