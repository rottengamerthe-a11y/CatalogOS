import fs from 'node:fs';
import path from 'node:path';

/**
 * Deterministic read-only validator for Annotation Schema v2.0.0.
 * Never repairs, normalizes, or rewrites human annotations.
 */

const VALIDATOR_VERSION = '2.0.0';
const EXPECTED_SCHEMA_VERSION = '2.0.0';

const [, , inputPathArg, manifestPathArg, schemaPathArg] = process.argv;

if (!inputPathArg) {
  console.error('Usage: node validate_annotations_v2.mjs <annotations_v2.json> [manifest.json] [schema_v2.json]');
  process.exit(2);
}

const scriptDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const v2Root = path.resolve(scriptDir, '..');
const prepRoot = path.resolve(v2Root, '..');
const manifestPath = manifestPathArg || path.join(prepRoot, 'manifest', 'selected_pages_manifest.json');
const schemaPath = schemaPathArg || path.join(v2Root, 'schema', 'annotation_schema_v2.json');

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));

const errors = [];
const warnings = [];

let payload;
try {
  payload = JSON.parse(fs.readFileSync(inputPathArg, 'utf8'));
} catch (err) {
  console.log(JSON.stringify({
    validatorVersion: VALIDATOR_VERSION,
    schemaVersion: EXPECTED_SCHEMA_VERSION,
    valid: false,
    pageCount: 0,
    expectedPages: manifest.selected_pages.length,
    recordCount: 0,
    errors: [`Malformed JSON input: ${err instanceof Error ? err.message : String(err)}`],
    warnings: [],
  }, null, 2));
  process.exit(1);
}

const isNonEmptyStr = (v) => typeof v === 'string' && v.trim().length > 0;
const isPlaceholder = (v) => typeof v === 'string' && /^(N\/A|NA|none|-)$/i.test(v.trim());
const checkNoEmptyOrPlaceholder = (obj, prefix) => {
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') {
      if (v.trim() === '') {
        errors.push(`${prefix}.${k}: empty string is invalid in JSON; use null for missing values.`);
      } else if (isPlaceholder(v)) {
        errors.push(`${prefix}.${k}: placeholder '${v}' must be null in JSON.`);
      }
    }
  }
};

const checkExactKeys = (obj, requiredKeys, prefix) => {
  const allowed = new Set(requiredKeys);
  for (const k of requiredKeys) {
    if (!(k in obj)) {
      errors.push(`${prefix}: missing required field '${k}'.`);
    }
  }
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) {
      errors.push(`${prefix}: unexpected property '${k}' (additionalProperties is false).`);
    }
  }
};

if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
  errors.push('Root JSON must be an object conforming to annotation_schema_v2.json.');
} else {
  checkExactKeys(payload, schema.required, 'root');
  checkNoEmptyOrPlaceholder(payload, 'root');

  if (payload.schema_version !== EXPECTED_SCHEMA_VERSION) {
    errors.push(`root.schema_version must be '${EXPECTED_SCHEMA_VERSION}', got '${payload.schema_version}'.`);
  }
  if (!isNonEmptyStr(payload.dataset_version)) {
    errors.push('root.dataset_version must be a non-empty string.');
  }
  if (!isNonEmptyStr(payload.annotator_id)) {
    errors.push('root.annotator_id must be a non-empty string.');
  }
  if (!Array.isArray(payload.pages)) {
    errors.push('root.pages must be an array.');
  }
  if (!Array.isArray(payload.records)) {
    errors.push('root.records must be an array.');
  }
}

const manifestPages = new Map();
for (const p of manifest.selected_pages) {
  manifestPages.set(`${p.document_id}::${p.pdf_page_index}`, p);
}

const pageReq = schema.properties.pages.items.required;
const allowedPageStatuses = new Set(schema.properties.pages.items.properties.page_status.enum);
const recReq = schema.properties.records.items.required;
const allowedCategories = new Set(schema.properties.records.items.properties.record_category.enum);
const allowedRecStatuses = new Set(schema.properties.records.items.properties.record_status.enum);
const allowedSkuNormStatuses = new Set(schema.properties.records.items.properties.sku_normalization_status.enum);
const attrReq = schema.properties.records.items.properties.attributes.items.required;
const allowedAttrStatuses = new Set(schema.properties.records.items.properties.attributes.items.properties.annotation_status.enum);

const seenPages = new Map();
if (payload && Array.isArray(payload.pages)) {
  if (payload.pages.length === 0) {
    errors.push('pages[] is empty (0 pages). Human annotation has not been completed.');
  }
  payload.pages.forEach((p, idx) => {
    const loc = `pages[${idx}]`;
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      errors.push(`${loc}: must be a JSON object.`);
      return;
    }
    checkExactKeys(p, pageReq, loc);
    checkNoEmptyOrPlaceholder(p, loc);

    if (!/^[A-F0-9]{64}$/.test(String(p.source_pdf_sha256 || ''))) {
      errors.push(`${loc}.source_pdf_sha256: invalid SHA-256 format.`);
    }
    if (!Number.isInteger(p.pdf_page_index) || p.pdf_page_index < 0) {
      errors.push(`${loc}.pdf_page_index: must be an integer >= 0.`);
    }
    if (!Number.isInteger(p.pdf_page_number) || p.pdf_page_number < 1) {
      errors.push(`${loc}.pdf_page_number: must be an integer >= 1.`);
    }

    const key = `${p.document_id}::${p.pdf_page_index}`;
    const mPage = manifestPages.get(key);
    if (!mPage) {
      errors.push(`${loc}: (${p.document_id}, pdf_page_index=${p.pdf_page_index}) is not in selected_pages_manifest.json.`);
    } else {
      if (seenPages.has(key)) {
        errors.push(`${loc}: duplicate page entry for ${key} (first seen at pages[${seenPages.get(key).idx}]).`);
      } else {
        seenPages.set(key, { idx, page: p });
      }
      if (p.source_pdf_sha256 !== mPage.source_pdf_sha256) {
        errors.push(`${loc}.source_pdf_sha256: does not match manifest.`);
      }
      if (p.pdf_page_number !== mPage.pdf_page_number) {
        errors.push(`${loc}.pdf_page_number: ${p.pdf_page_number} != manifest ${mPage.pdf_page_number}.`);
      }
      if (p.printed_page_label !== mPage.printed_page_label) {
        errors.push(`${loc}.printed_page_label: ${JSON.stringify(p.printed_page_label)} != manifest ${JSON.stringify(mPage.printed_page_label)}.`);
      }
    }

    if (!allowedPageStatuses.has(p.page_status)) {
      errors.push(`${loc}.page_status: invalid status '${p.page_status}'.`);
    } else if (p.page_status === 'NOT_ANNOTATED') {
      errors.push(`${loc}.page_status: 'NOT_ANNOTATED' is not allowed in completed submissions.`);
    } else if (p.page_status === 'NO_PRODUCT_RECORD') {
      if (!isNonEmptyStr(p.page_notes) && !isNonEmptyStr(p.source_quote)) {
        errors.push(`${loc}: NO_PRODUCT_RECORD requires non-empty page_notes or source_quote.`);
      }
    } else if (p.page_status === 'AMBIGUOUS_PAGE_EXCLUDED') {
      if (!isNonEmptyStr(p.page_notes)) {
        errors.push(`${loc}: AMBIGUOUS_PAGE_EXCLUDED requires non-empty page_notes.`);
      }
    }
  });
}

for (const mPage of manifest.selected_pages) {
  const key = `${mPage.document_id}::${mPage.pdf_page_index}`;
  if (!seenPages.has(key)) {
    errors.push(`Missing page coverage in pages[] for ${mPage.selection_id} (${key}).`);
  }
}

const seenAnnotationIds = new Set();
const seenDocPageSku = new Map();
const pageConfirmedCounts = new Map();
const pageAllRecordCounts = new Map();

if (payload && Array.isArray(payload.records)) {
  payload.records.forEach((rec, idx) => {
    const loc = `records[${idx}]`;
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      errors.push(`${loc}: must be a JSON object.`);
      return;
    }
    checkExactKeys(rec, recReq, loc);
    checkNoEmptyOrPlaceholder(rec, loc);

    if (!isNonEmptyStr(rec.annotation_id)) {
      errors.push(`${loc}.annotation_id: must be a non-empty string.`);
    } else if (seenAnnotationIds.has(rec.annotation_id)) {
      errors.push(`${loc}.annotation_id: duplicate annotation_id '${rec.annotation_id}'.`);
    } else {
      seenAnnotationIds.add(rec.annotation_id);
    }

    if (!isNonEmptyStr(rec.annotator_id)) {
      errors.push(`${loc}.annotator_id: must be a non-empty string.`);
    }

    const pageKey = `${rec.document_id}::${rec.pdf_page_index}`;
    const mPage = manifestPages.get(pageKey);
    if (!mPage) {
      errors.push(`${loc}: (${rec.document_id}, pdf_page_index=${rec.pdf_page_index}) is not in selected_pages_manifest.json.`);
    } else {
      if (rec.source_pdf_filename !== mPage.source_pdf_filename) {
        errors.push(`${loc}.source_pdf_filename: mismatch with manifest.`);
      }
      if (rec.source_pdf_sha256 !== mPage.source_pdf_sha256) {
        errors.push(`${loc}.source_pdf_sha256: mismatch with manifest.`);
      }
      if (rec.pdf_page_number !== mPage.pdf_page_number) {
        errors.push(`${loc}.pdf_page_number: ${rec.pdf_page_number} != manifest ${mPage.pdf_page_number}.`);
      }
      if (rec.printed_page_label !== mPage.printed_page_label) {
        errors.push(`${loc}.printed_page_label: mismatch with manifest.`);
      }
    }

    if (!allowedCategories.has(rec.record_category)) {
      errors.push(`${loc}.record_category: invalid category '${rec.record_category}'.`);
    }
    if (!allowedRecStatuses.has(rec.record_status)) {
      errors.push(`${loc}.record_status: invalid status '${rec.record_status}'.`);
    } else if (rec.record_status === 'NOT_ANNOTATED') {
      errors.push(`${loc}.record_status: 'NOT_ANNOTATED' is not allowed in completed submissions.`);
    }

    // Category / Status compatibility
    if (rec.record_status === 'CONFIRMED') {
      if (rec.record_category !== 'sellable_product' && rec.record_category !== 'accessory') {
        errors.push(`${loc}: CONFIRMED record_status is only valid for 'sellable_product' or 'accessory', got '${rec.record_category}'.`);
      }
      if (!isNonEmptyStr(rec.sku_raw)) {
        errors.push(`${loc}: CONFIRMED record requires non-empty sku_raw.`);
      } else if (rec.sku_raw !== rec.sku_raw.trim()) {
        errors.push(`${loc}.sku_raw: leading/trailing whitespace is not allowed.`);
      }
      if (!isNonEmptyStr(rec.row_or_locator)) {
        errors.push(`${loc}: CONFIRMED record requires non-empty row_or_locator.`);
      }
      if (!isNonEmptyStr(rec.source_quote)) {
        errors.push(`${loc}: CONFIRMED record requires non-empty source_quote.`);
      }
      if (isNonEmptyStr(rec.sku_raw)) {
        const dupSkuKey = `${pageKey}::${rec.sku_raw}`;
        if (seenDocPageSku.has(dupSkuKey)) {
          warnings.push(`${loc}: duplicate CONFIRMED (page, sku_raw) '${rec.sku_raw}' also seen at records[${seenDocPageSku.get(dupSkuKey)}].`);
        } else {
          seenDocPageSku.set(dupSkuKey, idx);
        }
      }
      pageConfirmedCounts.set(pageKey, (pageConfirmedCounts.get(pageKey) || 0) + 1);
    } else if (rec.record_status === 'EXCLUDED_NON_PRODUCT') {
      if (rec.record_category !== 'technical_reference' && rec.record_category !== 'incidental_mention') {
        errors.push(`${loc}: EXCLUDED_NON_PRODUCT is only valid for 'technical_reference' or 'incidental_mention', got '${rec.record_category}'.`);
      }
    } else if (rec.record_status === 'AMBIGUOUS_EXCLUDED') {
      if (!isNonEmptyStr(rec.notes)) {
        errors.push(`${loc}: AMBIGUOUS_EXCLUDED requires non-empty notes explanation.`);
      }
    }
    pageAllRecordCounts.set(pageKey, (pageAllRecordCounts.get(pageKey) || 0) + 1);

    // SKU normalization state consistency
    if (!allowedSkuNormStatuses.has(rec.sku_normalization_status)) {
      errors.push(`${loc}.sku_normalization_status: invalid status '${rec.sku_normalization_status}'.`);
    } else if (rec.sku_normalization_status === 'UNCHANGED') {
      if (!isNonEmptyStr(rec.sku_raw) || rec.sku_normalized !== rec.sku_raw) {
        errors.push(`${loc}: sku_normalization_status 'UNCHANGED' requires non-null sku_raw and sku_normalized === sku_raw.`);
      }
    } else if (rec.sku_normalization_status === 'NORMALIZED') {
      if (!isNonEmptyStr(rec.sku_raw) || !isNonEmptyStr(rec.sku_normalized) || rec.sku_normalized === rec.sku_raw || !isNonEmptyStr(rec.sku_normalization_reason)) {
        errors.push(`${loc}: sku_normalization_status 'NORMALIZED' requires sku_normalized !== sku_raw and non-empty sku_normalization_reason.`);
      }
    } else if (rec.sku_normalization_status === 'UNRESOLVED') {
      if (rec.sku_normalized !== null || !isNonEmptyStr(rec.sku_normalization_reason)) {
        errors.push(`${loc}: sku_normalization_status 'UNRESOLVED' requires sku_normalized === null and non-empty sku_normalization_reason.`);
      }
    } else if (rec.sku_normalization_status === 'NOT_ATTEMPTED') {
      if (rec.sku_normalized !== null) {
        errors.push(`${loc}: sku_normalization_status 'NOT_ATTEMPTED' requires sku_normalized === null.`);
      }
    }

    // Attributes validation
    if (!Array.isArray(rec.attributes)) {
      errors.push(`${loc}.attributes: must be an array.`);
    } else {
      const seenAttrCond = new Set();
      rec.attributes.forEach((attr, aIdx) => {
        const aLoc = `${loc}.attributes[${aIdx}]`;
        if (!attr || typeof attr !== 'object' || Array.isArray(attr)) {
          errors.push(`${aLoc}: must be a JSON object.`);
          return;
        }
        checkExactKeys(attr, attrReq, aLoc);
        checkNoEmptyOrPlaceholder(attr, aLoc);

        if (!isNonEmptyStr(attr.attribute_key)) {
          errors.push(`${aLoc}.attribute_key: must be a non-empty string.`);
        }
        if (!isNonEmptyStr(attr.raw_value)) {
          errors.push(`${aLoc}.raw_value: must be a non-empty string.`);
        }
        if (!isNonEmptyStr(attr.source_quote)) {
          errors.push(`${aLoc}.source_quote: must be a non-empty string.`);
        }
        if (!isNonEmptyStr(attr.source_locator)) {
          errors.push(`${aLoc}.source_locator: must be a non-empty string.`);
        }
        if (!allowedAttrStatuses.has(attr.annotation_status)) {
          errors.push(`${aLoc}.annotation_status: invalid status '${attr.annotation_status}'.`);
        } else if (attr.annotation_status === 'NOT_ANNOTATED') {
          errors.push(`${aLoc}.annotation_status: 'NOT_ANNOTATED' is not allowed in completed submissions.`);
        }
        if (attr.normalized_value === null && !isNonEmptyStr(attr.normalization_reason)) {
          errors.push(`${aLoc}: normalized_value === null requires non-empty normalization_reason.`);
        }
        if (isNonEmptyStr(attr.attribute_key)) {
          const condKey = `${attr.attribute_key}::${attr.operating_condition ?? '__UNCONDITIONAL__'}`;
          if (seenAttrCond.has(condKey)) {
            errors.push(`${aLoc}: duplicate (attribute_key, operating_condition) '${condKey}' within record.`);
          } else {
            seenAttrCond.add(condKey);
          }
        }
      });
    }
  });
}

// Cross-check page_status vs records[]
for (const [pageKey, entry] of seenPages.entries()) {
  const status = entry.page.page_status;
  const confirmedCount = pageConfirmedCounts.get(pageKey) || 0;
  if (status === 'HAS_PRODUCT_RECORDS' && confirmedCount === 0) {
    errors.push(`Page ${pageKey}: page_status is 'HAS_PRODUCT_RECORDS' but has 0 CONFIRMED product/accessory records.`);
  }
  if ((status === 'NO_PRODUCT_RECORD' || status === 'AMBIGUOUS_PAGE_EXCLUDED') && confirmedCount > 0) {
    errors.push(`Page ${pageKey}: page_status '${status}' cannot coexist with ${confirmedCount} CONFIRMED product/accessory record(s).`);
  }
}

const result = {
  validatorVersion: VALIDATOR_VERSION,
  schemaVersion: EXPECTED_SCHEMA_VERSION,
  valid: errors.length === 0,
  pageCount: payload && Array.isArray(payload.pages) ? payload.pages.length : 0,
  expectedPages: manifest.selected_pages.length,
  recordCount: payload && Array.isArray(payload.records) ? payload.records.length : 0,
  errors,
  warnings,
};

console.log(JSON.stringify(result, null, 2));
if (!result.valid) process.exit(1);
