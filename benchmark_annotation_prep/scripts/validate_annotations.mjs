import fs from 'node:fs';
import path from 'node:path';

/**
 * Deterministic annotation validator for Phase 3.69.
 * Validates human-submitted annotation JSON against the locked Phase 3.68 manifest & schema
 * without silently repairing any human labels.
 */

const [, , inputPathArg, manifestPathArg, schemaPathArg] = process.argv;

if (!inputPathArg) {
  console.error('Usage: node validate_annotations.mjs <annotations.json> [manifest.json] [schema.json]');
  process.exit(2);
}

const prepRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const manifestPath = manifestPathArg || path.join(prepRoot, 'manifest', 'selected_pages_manifest.json');
const schemaPath = schemaPathArg || path.join(prepRoot, 'schema', 'annotation_schema.json');

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));

const errors = [];
const warnings = [];

let annotations;
try {
  annotations = JSON.parse(fs.readFileSync(inputPathArg, 'utf8'));
} catch (err) {
  console.log(JSON.stringify({
    valid: false,
    recordCount: 0,
    coveredPages: 0,
    expectedPages: manifest.selected_pages.length,
    errors: [`Malformed JSON input: ${err instanceof Error ? err.message : String(err)}`],
    warnings: [],
  }, null, 2));
  process.exit(1);
}

if (!Array.isArray(annotations)) {
  errors.push('Top-level JSON must be an array of annotation records.');
} else if (annotations.length === 0) {
  errors.push('Annotation array is empty (0 records). Human annotation has not been completed.');
}

const pagesByDocAndIndex = new Map();
for (const p of manifest.selected_pages) {
  pagesByDocAndIndex.set(`${p.document_id}::${p.pdf_page_index}`, p);
}

const allowedStatuses = new Set(schema.record_statuses);
const requiredFields = schema.required_fields;
const allowedFields = new Set(requiredFields);
const seenIds = new Set();
const seenDocPageSku = new Map();
const coveredPages = new Set();
const pageStatuses = new Map();

if (Array.isArray(annotations)) {
  annotations.forEach((row, idx) => {
    const loc = `row[${idx}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      errors.push(`${loc}: must be a JSON object.`);
      return;
    }

    for (const field of requiredFields) {
      if (!(field in row)) {
        errors.push(`${loc}: missing required field '${field}'.`);
      }
    }
    for (const key of Object.keys(row)) {
      if (!allowedFields.has(key)) {
        errors.push(`${loc}: unexpected field '${key}' (additionalProperties is false).`);
      }
    }

    if (row.annotation_id) {
      if (seenIds.has(row.annotation_id)) {
        errors.push(`${loc}: duplicate annotation_id '${row.annotation_id}'.`);
      }
      seenIds.add(row.annotation_id);
    } else {
      errors.push(`${loc}: annotation_id must be a non-empty string.`);
    }

    if (!row.annotator_id || typeof row.annotator_id !== 'string' || !row.annotator_id.trim()) {
      errors.push(`${loc}: annotator_id must be a non-empty string.`);
    }

    if (!allowedStatuses.has(row.record_status)) {
      errors.push(`${loc}: invalid record_status '${row.record_status}'.`);
    } else if (row.record_status === 'NOT_ANNOTATED') {
      errors.push(`${loc}: record_status is still 'NOT_ANNOTATED'.`);
    }

    const pageKey = `${row.document_id}::${row.pdf_page_index}`;
    const manifestPage = pagesByDocAndIndex.get(pageKey);
    if (!manifestPage) {
      errors.push(`${loc}: (${row.document_id}, pdf_page_index=${row.pdf_page_index}) is not in selected_pages_manifest.json.`);
    } else {
      coveredPages.add(pageKey);
      if (row.manufacturer !== manifestPage.manufacturer) {
        errors.push(`${loc}: manufacturer '${row.manufacturer}' does not match manifest '${manifestPage.manufacturer}'.`);
      }
      if (row.source_pdf_filename !== manifestPage.source_pdf_filename) {
        errors.push(`${loc}: source_pdf_filename mismatch.`);
      }
      if (row.source_pdf_sha256 !== manifestPage.source_pdf_sha256) {
        errors.push(`${loc}: source_pdf_sha256 mismatch.`);
      }
      if (row.pdf_page_number !== manifestPage.pdf_page_number) {
        errors.push(`${loc}: pdf_page_number ${row.pdf_page_number} != manifest ${manifestPage.pdf_page_number}.`);
      }
    }

    if (row.record_status === 'CONFIRMED') {
      if (!row.sku || typeof row.sku !== 'string' || !row.sku.trim()) {
        errors.push(`${loc}: CONFIRMED record must have a non-empty verbatim sku.`);
      } else {
        if (row.sku !== row.sku.trim()) {
          errors.push(`${loc}: sku '${row.sku}' has leading/trailing whitespace.`);
        }
        const dupKey = `${pageKey}::${row.sku}`;
        if (seenDocPageSku.has(dupKey)) {
          warnings.push(`${loc}: duplicate (page, sku) '${row.sku}' also seen at row[${seenDocPageSku.get(dupKey)}]; verify whether multi-row variant or duplicate.`);
        } else {
          seenDocPageSku.set(dupKey, idx);
        }
      }
      if (!row.source_quote || typeof row.source_quote !== 'string' || !row.source_quote.trim()) {
        errors.push(`${loc}: CONFIRMED record must include source_quote evidence.`);
      }
    }

    if (row.record_status === 'NO_PRODUCT_RECORD') {
      if (row.sku !== null) {
        errors.push(`${loc}: NO_PRODUCT_RECORD must have sku === null.`);
      }
      const hasExplanation = (typeof row.notes === 'string' && row.notes.trim().length > 0)
        || (typeof row.source_quote === 'string' && row.source_quote.trim().length > 0);
      if (!hasExplanation) {
        errors.push(`${loc}: NO_PRODUCT_RECORD must include a source-grounded explanation in notes or source_quote.`);
      }
    }

    if (allowedStatuses.has(row.record_status) && manifestPage) {
      const list = pageStatuses.get(pageKey) || [];
      list.push({ idx, status: row.record_status });
      pageStatuses.set(pageKey, list);
    }

    for (const [k, v] of Object.entries(row)) {
      if (typeof v === 'string' && v.trim() === '') {
        errors.push(`${loc}.${k}: empty string is invalid in JSON; use null for missing values.`);
      } else if (typeof v === 'string' && /^(N\/A|NA|none|-)$/i.test(v.trim())) {
        errors.push(`${loc}.${k}: placeholder '${v}' must be null in JSON instead of '${v}'.`);
      }
    }
  });
}

for (const [pageKey, entries] of pageStatuses.entries()) {
  const neg = entries.filter((e) => e.status === 'NO_PRODUCT_RECORD');
  if (neg.length > 0 && entries.length > 1) {
    errors.push(`Page ${pageKey}: NO_PRODUCT_RECORD cannot coexist with other records (${entries.length} rows on page).`);
  }
}

for (const p of manifest.selected_pages) {
  const key = `${p.document_id}::${p.pdf_page_index}`;
  if (!coveredPages.has(key)) {
    errors.push(`Missing annotation coverage for manifest page ${p.selection_id} (${key}).`);
  }
}

const result = {
  valid: errors.length === 0,
  recordCount: Array.isArray(annotations) ? annotations.length : 0,
  coveredPages: coveredPages.size,
  expectedPages: manifest.selected_pages.length,
  errors,
  warnings,
};

console.log(JSON.stringify(result, null, 2));
if (!result.valid) process.exit(1);
