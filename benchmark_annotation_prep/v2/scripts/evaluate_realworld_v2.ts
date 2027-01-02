import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { extractFromBuffer } from '../../../apps/api/src/services/extract/index.js';
import type { ExtractedProduct } from '../../../apps/api/src/services/extract/types.js';

interface GtAttr {
  attribute_key: string;
  raw_value: string;
  normalized_value: string | number | boolean | null;
  canonical_unit: string | null;
  operating_condition: string | null;
}

interface GtRecord {
  annotation_id: string;
  document_id: string;
  pdf_page_index: number;
  pdf_page_number: number;
  printed_page_label: string | null;
  table_or_section_id: string | null;
  record_category: 'sellable_product' | 'accessory';
  record_status: string;
  sku_raw: string;
  product_family: string | null;
  attributes: GtAttr[];
}

interface GtPage {
  document_id: string;
  pdf_page_index: number;
  pdf_page_number: number;
  printed_page_label: string | null;
  page_status: string;
}

interface GtDataset {
  schema_version: string;
  dataset_version: string;
  pages: GtPage[];
  records: GtRecord[];
}

interface Prf {
  tp: number;
  fp: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
}

function sha256Upper(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').toUpperCase();
}

function normSku(sku: string): string {
  return sku.trim().replace(/\s+/g, '').toUpperCase();
}

function normFamily(val: string | null | undefined): string {
  return (val ?? '')
    .replace(/³/g, '3')
    .replace(/²/g, '2')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function normText(val: string | null | undefined): string {
  return (val ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function prf(tp: number, fp: number, fn: number): Prf {
  const precision = tp + fp === 0 ? 1 : Number((tp / (tp + fp)).toFixed(4));
  const recall = tp + fn === 0 ? 1 : Number((tp / (tp + fn)).toFixed(4));
  const f1 = precision + recall === 0 ? 0 : Number(((2 * precision * recall) / (precision + recall)).toFixed(4));
  return { tp, fp, fn, precision, recall, f1 };
}

function canonicalAttrKey(k: string): string {
  const s = k.trim().toLowerCase();
  if (s === 'breaking_capacity_icu' || s === 'icu' || s === 'breaking_capacity') return 'breaking_capacity';
  if (s === 'rated_current' || s === 'in' || s === 'current') return 'rated_current';
  if (s === 'poles' || s === 'pole') return 'poles';
  if (s === 'voltage_rating' || s === 'ue' || s === 'voltage') return 'voltage_rating';
  return s;
}

function normValueWithUnit(raw: string | number | boolean | null, unit: string | null): string {
  if (raw === null || raw === undefined) return '';
  const s = String(raw).trim().replace(/\s+/g, ' ');
  const numMatch = s.match(/^(-?\d+(?:[.,]\d+)?)/);
  if (numMatch) {
    const n = Number(numMatch[1].replace(',', '.'));
    if (Number.isFinite(n)) {
      const u = (unit ?? '').trim().toLowerCase();
      return u ? `${n} ${u}` : String(n);
    }
  }
  return s.toLowerCase();
}

function predConditionText(conditions: Record<string, string | null | undefined> | null | undefined): string {
  if (!conditions) return '';
  return Object.values(conditions)
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim().replace(/\s+/g, ' ').toLowerCase())
    .sort()
    .join(' | ');
}

function scoreSkuSet(
  gtRecords: GtRecord[],
  preds: ExtractedProduct[],
  mode: 'strict' | 'normalized',
): { prf: Prf; matchedPairs: Array<{ gt: GtRecord; pred: ExtractedProduct }>; fpSkus: string[]; fnRecords: GtRecord[] } {
  const keyOf = (s: string) => (mode === 'strict' ? s.trim() : normSku(s));
  const usedPreds = new Set<number>();
  const matchedPairs: Array<{ gt: GtRecord; pred: ExtractedProduct }> = [];
  const fnRecords: GtRecord[] = [];

  for (const gt of gtRecords) {
    const gk = keyOf(gt.sku_raw);
    const matchIdx = preds.findIndex((p, idx) => !usedPreds.has(idx) && keyOf(p.sku) === gk);
    if (matchIdx !== -1) {
      usedPreds.add(matchIdx);
      matchedPairs.push({ gt, pred: preds[matchIdx] });
    } else {
      fnRecords.push(gt);
    }
  }

  const fpSkus = preds.filter((_, idx) => !usedPreds.has(idx)).map((p) => p.sku);
  return {
    prf: prf(matchedPairs.length, fpSkus.length, fnRecords.length),
    matchedPairs,
    fpSkus,
    fnRecords,
  };
}

function sanitizeProduct(prod: ExtractedProduct): Record<string, unknown> {
  return {
    sku: prod.sku,
    name: prod.name,
    category: prod.category,
    productFamily: prod.productFamily ?? null,
    nameResolutionStatus: prod.nameResolutionStatus ?? null,
    confidence: prod.confidence,
    locator: prod.locator,
    attributes: prod.attributes.map((a) => ({
      key: a.key,
      label: a.label,
      value: a.value,
      rawValue: a.rawValue,
      unit: a.unit,
      conditions: a.conditions ?? null,
      conditionSignature: a.conditionSignature ?? null,
      sourceContext: a.sourceContext ? a.sourceContext.slice(0, 120) : null,
      locator: a.locator,
    })),
    sourcesCount: prod.sources.length,
  };
}

async function main() {
  const scriptDir = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
  const v2Root = path.resolve(scriptDir, '..');
  const repoRoot = path.resolve(v2Root, '..', '..');

  const gtPath = path.join(v2Root, 'frozen', 'realworld-v2.0.0-provisional', 'ground_truth_v2_provisional.json');
  const gt: GtDataset = JSON.parse(fs.readFileSync(gtPath, 'utf8'));

  const readArg = (flag: string): string | null => {
    const idx = process.argv.indexOf(flag);
    return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1]! : null;
  };
  const legrandPdfPath =
    readArg('--legrand-pdf') ||
    process.env.LEGRAND_PDF_PATH ||
    path.join(repoRoot, 'apps', 'api', 'src', '__tests__', 'fixtures', 'F01364EN06_DPX3_250TM.pdf');
  const schneiderPdfPath = readArg('--schneider-pdf') || process.env.SCHNEIDER_PDF_PATH || '';
  if (!schneiderPdfPath || !fs.existsSync(schneiderPdfPath)) {
    throw new Error(
      `Schneider PDF path not provided or does not exist (${schneiderPdfPath || 'unset'}). ` +
      'Pass --schneider-pdf <path> or set SCHNEIDER_PDF_PATH.',
    );
  }

  const pdfSources: Record<string, { path: string; expectedSha: string; fileName: string }> = {
    'legrand-dpx3-250tm': {
      path: legrandPdfPath,
      expectedSha: 'AEA95F2C74C42E5FCACDFACA935D5454DCDA69CE94200D612C5A268596441334',
      fileName: 'F01364EN06_DPX3_250TM.pdf',
    },
    'schneider-easypact-ezc': {
      path: schneiderPdfPath,
      expectedSha: 'E16607C1526EEB78A70FEC680DC45227DC2827743BD5A6554B4DC0AF2C633D53',
      fileName: 'LVED212091EN-EZC-catalog-2024-09-24.pdf',
    },
  };

  const extractionByDoc = new Map<string, { products: ExtractedProduct[]; warnings: string[]; totalPages?: number }>();
  for (const [docId, src] of Object.entries(pdfSources)) {
    const buf = fs.readFileSync(src.path);
    const actualSha = sha256Upper(buf);
    if (actualSha !== src.expectedSha) {
      throw new Error(`SHA-256 mismatch for ${docId}: expected ${src.expectedSha}, got ${actualSha}`);
    }
    const res = await extractFromBuffer(buf, src.fileName, false, {
      provider: null,
      pdfEntityAssemblyMode: 'enabled',
    });
    extractionByDoc.set(docId, {
      products: res.products,
      warnings: res.warnings,
      totalPages: res.document.pages,
    });
  }

  const annotatedPageSet = new Set(gt.pages.map((p) => `${p.document_id}::${p.pdf_page_number}`));
  const provenanceAudit: Record<string, unknown> = {};
  const predsByPageKey = new Map<string, ExtractedProduct[]>();
  for (const p of gt.pages) predsByPageKey.set(`${p.document_id}::${p.pdf_page_number}`, []);

  for (const [docId, res] of extractionByDoc.entries()) {
    let mapped = 0;
    let unannotated = 0;
    const missingPage: string[] = [];
    for (const prod of res.products) {
      const pg = prod.locator?.page;
      if (typeof pg !== 'number' || !Number.isInteger(pg) || pg < 1) {
        missingPage.push(prod.sku);
        continue;
      }
      const key = `${docId}::${pg}`;
      if (annotatedPageSet.has(key)) {
        mapped++;
        predsByPageKey.get(key)!.push(prod);
      } else {
        unannotated++;
      }
    }
    provenanceAudit[docId] = {
      totalEmitted: res.products.length,
      mappedToAnnotatedPages: mapped,
      onUnannotatedPages: unannotated,
      missingPageProvenanceCount: missingPage.length,
      missingPageSampleSkus: missingPage.slice(0, 10),
    };
  }

  const perPageResults: Array<Record<string, unknown>> = [];
  const allMatchedNormPairs: Array<{ gt: GtRecord; pred: ExtractedProduct }> = [];
  const allMatchedStrictPairs: Array<{ gt: GtRecord; pred: ExtractedProduct }> = [];
  const allFnNormRecords: GtRecord[] = [];
  const allAnnotatedPreds: ExtractedProduct[] = [];

  let strictTp = 0;
  let strictFp = 0;
  let strictFn = 0;
  let normTp = 0;
  let normFp = 0;
  let normFn = 0;

  for (const pg of gt.pages) {
    const key = `${pg.document_id}::${pg.pdf_page_number}`;
    const gtForPage = gt.records.filter((r) => r.document_id === pg.document_id && r.pdf_page_number === pg.pdf_page_number);
    const predsForPage = predsByPageKey.get(key) ?? [];
    allAnnotatedPreds.push(...predsForPage);

    const strictRes = scoreSkuSet(gtForPage, predsForPage, 'strict');
    const normRes = scoreSkuSet(gtForPage, predsForPage, 'normalized');

    strictTp += strictRes.prf.tp;
    strictFp += strictRes.prf.fp;
    strictFn += strictRes.prf.fn;
    normTp += normRes.prf.tp;
    normFp += normRes.prf.fp;
    normFn += normRes.prf.fn;

    allMatchedStrictPairs.push(...strictRes.matchedPairs);
    allMatchedNormPairs.push(...normRes.matchedPairs);
    allFnNormRecords.push(...normRes.fnRecords);

    perPageResults.push({
      document_id: pg.document_id,
      pdf_page_index: pg.pdf_page_index,
      pdf_page_number: pg.pdf_page_number,
      printed_page_label: pg.printed_page_label,
      page_status: pg.page_status,
      gt_count: gtForPage.length,
      pred_count: predsForPage.length,
      strict: strictRes.prf,
      normalized: normRes.prf,
      fp_skus_normalized: normRes.fpSkus,
      fn_skus_normalized: normRes.fnRecords.map((r) => r.sku_raw),
    });
  }

  // Provenance completeness on the 145 mapped predictions
  let predWithPage = 0;
  let predWithPageAndEvidence = 0;
  let totalPredAttrsOnAnnotated = 0;
  let attrWithPage = 0;
  let attrWithPageAndEvidence = 0;
  for (const prod of allAnnotatedPreds) {
    const hasPage = typeof prod.locator?.page === 'number' && prod.locator.page >= 1;
    const hasProdEv = prod.sources.some((s) => Boolean((s.sourceContext ?? s.rawValue ?? '').trim()));
    if (hasPage) predWithPage++;
    if (hasPage && hasProdEv) predWithPageAndEvidence++;
    for (const a of prod.attributes) {
      totalPredAttrsOnAnnotated++;
      const aHasPage = typeof a.locator?.page === 'number' && a.locator.page >= 1;
      const aHasEv = Boolean((a.sourceContext ?? a.rawValue ?? '').trim());
      if (aHasPage) attrWithPage++;
      if (aHasPage && aHasEv) attrWithPageAndEvidence++;
    }
  }
  const provenanceCompleteness = {
    mapped_products_total: allAnnotatedPreds.length,
    products_with_valid_page: predWithPage,
    products_with_page_and_evidence: predWithPageAndEvidence,
    products_pct_complete: allAnnotatedPreds.length ? Number(((predWithPageAndEvidence / allAnnotatedPreds.length) * 100).toFixed(2)) : 0,
    mapped_attributes_total: totalPredAttrsOnAnnotated,
    attributes_with_valid_page: attrWithPage,
    attributes_with_page_and_evidence: attrWithPageAndEvidence,
    attributes_pct_complete: totalPredAttrsOnAnnotated ? Number(((attrWithPageAndEvidence / totalPredAttrsOnAnnotated) * 100).toFixed(2)) : 0,
  };

  // Product family grouped mismatch table
  const nonNullFamilyPairs = allMatchedNormPairs.filter((m) => m.gt.product_family !== null);
  const nullFamilyPairs = allMatchedNormPairs.filter((m) => m.gt.product_family === null);
  let exactFamilyMatch = 0;
  let normFamilyMatch = 0;
  let predFamilyNullCount = 0;
  const familyMismatchCounts = new Map<string, number>();

  for (const m of nonNullFamilyPairs) {
    const pf = m.pred.productFamily ?? null;
    if (!pf || !pf.trim()) predFamilyNullCount++;
    if (pf === m.gt.product_family) exactFamilyMatch++;
    if (normFamily(pf) === normFamily(m.gt.product_family)) normFamilyMatch++;
    const key = `${m.gt.document_id} | ${m.gt.product_family} | ${pf === null ? 'null' : JSON.stringify(pf)}`;
    familyMismatchCounts.set(key, (familyMismatchCounts.get(key) || 0) + 1);
  }
  const familyBreakdown = [...familyMismatchCounts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count);

  const familyMetrics = {
    gt_non_null_matched_tps: nonNullFamilyPairs.length,
    exact_match_count: exactFamilyMatch,
    exact_accuracy: nonNullFamilyPairs.length ? Number((exactFamilyMatch / nonNullFamilyPairs.length).toFixed(4)) : null,
    normalized_match_count: normFamilyMatch,
    normalized_accuracy: nonNullFamilyPairs.length ? Number((normFamilyMatch / nonNullFamilyPairs.length).toFixed(4)) : null,
    predicted_null_or_empty_count: predFamilyNullCount,
    gt_null_matched_tps: nullFamilyPairs.length,
    grouped_pairs: familyBreakdown,
  };

  // Per-attribute_key breakdown (all 622 GT + 552 on matched TPs)
  interface KeyStats {
    gt_all: number;
    gt_matched_tps: number;
    pred_matched_tps: number;
    key_tp: number;
    key_raw_tp: number;
    key_norm_tp: number;
    key_norm_cond_tp: number;
    gt_with_condition: number;
    gt_with_condition_pred_empty: number;
  }
  const keyStatsMap = new Map<string, KeyStats>();
  const ensureKey = (k: string): KeyStats => {
    if (!keyStatsMap.has(k)) {
      keyStatsMap.set(k, {
        gt_all: 0,
        gt_matched_tps: 0,
        pred_matched_tps: 0,
        key_tp: 0,
        key_raw_tp: 0,
        key_norm_tp: 0,
        key_norm_cond_tp: 0,
        gt_with_condition: 0,
        gt_with_condition_pred_empty: 0,
      });
    }
    return keyStatsMap.get(k)!;
  };

  for (const r of gt.records) {
    for (const ga of r.attributes) {
      ensureKey(canonicalAttrKey(ga.attribute_key)).gt_all++;
    }
  }

  const valueMismatchMap = new Map<string, number>();
  const condMismatchMap = new Map<string, number>();

  for (const { gt: gRec, pred } of allMatchedNormPairs) {
    for (const pa of pred.attributes) {
      ensureKey(canonicalAttrKey(pa.key)).pred_matched_tps++;
    }
    const usedPredAttr = new Set<number>();
    for (const ga of gRec.attributes) {
      const gk = canonicalAttrKey(ga.attribute_key);
      const st = ensureKey(gk);
      st.gt_matched_tps++;
      if (ga.operating_condition !== null && ga.operating_condition.trim() !== '') {
        st.gt_with_condition++;
      }
      const candidates = pred.attributes
        .map((pa, idx) => ({ pa, idx }))
        .filter(({ pa, idx }) => !usedPredAttr.has(idx) && canonicalAttrKey(pa.key) === gk);
      if (candidates.length === 0) continue;

      const gRaw = normText(ga.raw_value);
      const gNorm = normValueWithUnit(ga.normalized_value ?? ga.raw_value, ga.canonical_unit);
      const gCond = normText(ga.operating_condition);

      let best = candidates[0];
      for (const c of candidates) {
        const pVal = normValueWithUnit(c.pa.value || c.pa.rawValue, c.pa.unit);
        const pCond = predConditionText(c.pa.conditions);
        if (pVal === gNorm && pCond === gCond) {
          best = c;
          break;
        }
      }
      usedPredAttr.add(best.idx);
      st.key_tp++;

      const pRaw = normText(best.pa.rawValue);
      const pNorm = normValueWithUnit(best.pa.value || best.pa.rawValue, best.pa.unit);
      const pCond = predConditionText(best.pa.conditions);

      if (ga.operating_condition !== null && ga.operating_condition.trim() !== '' && pCond === '') {
        st.gt_with_condition_pred_empty++;
      }
      if (pRaw === gRaw) st.key_raw_tp++;
      if (pNorm === gNorm) {
        st.key_norm_tp++;
        if (pCond === gCond) {
          st.key_norm_cond_tp++;
        } else {
          const mk = `${gk} | gt_cond=${JSON.stringify(ga.operating_condition)} | pred_cond=${JSON.stringify(best.pa.conditions ?? null)}`;
          condMismatchMap.set(mk, (condMismatchMap.get(mk) || 0) + 1);
        }
      } else {
        const mk = `${gk} | gt=${JSON.stringify(ga.raw_value)} (norm=${gNorm}) | pred_raw=${JSON.stringify(best.pa.rawValue)} (val=${JSON.stringify(best.pa.value)}, unit=${JSON.stringify(best.pa.unit)}, norm=${pNorm})`;
        valueMismatchMap.set(mk, (valueMismatchMap.get(mk) || 0) + 1);
      }
    }
  }

  const perKeyBreakdown = [...keyStatsMap.entries()]
    .map(([key, st]) => ({ key, ...st }))
    .sort((a, b) => b.gt_all - a.gt_all);

  const valueMismatchSamples = [...valueMismatchMap.entries()]
    .map(([example, count]) => ({ example, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  const condMismatchSamples = [...condMismatchMap.entries()]
    .map(([example, count]) => ({ example, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  // Missed SKUs (FN) grouped by page and section
  const fnByPageSection = new Map<string, { count: number; sampleSkus: string[] }>();
  for (const r of allFnNormRecords) {
    const k = `${r.document_id} p${r.pdf_page_number} | ${r.table_or_section_id ?? 'null'}`;
    if (!fnByPageSection.has(k)) fnByPageSection.set(k, { count: 0, sampleSkus: [] });
    const entry = fnByPageSection.get(k)!;
    entry.count++;
    if (entry.sampleSkus.length < 4) entry.sampleSkus.push(r.sku_raw);
  }
  const missedSkuSummary = [...fnByPageSection.entries()].map(([section, data]) => ({ section, ...data }));

  // Sample raw predicted objects
  const legP1Sample = (predsByPageKey.get('legrand-dpx3-250tm::1') ?? [])[0];
  const schP72Sample = (predsByPageKey.get('schneider-easypact-ezc::72') ?? [])[0];

  const report = {
    evaluated_at_utc: new Date().toISOString(),
    base_commit: '721528a3081c2a282712c2b105e6f6e97f936c61',
    dataset_version: gt.dataset_version,
    page_indexing_note: 'SourceLocator.page in apps/api/src/services/extract/pdf.ts is 1-indexed (matches pdf_page_number).',
    provenance_audit: provenanceAudit,
    provenance_completeness: provenanceCompleteness,
    overall_sku: {
      strict: prf(strictTp, strictFp, strictFn),
      normalized_whitespace_collapsed: prf(normTp, normFp, normFn),
    },
    per_page: perPageResults,
    product_family_metrics: familyMetrics,
    per_attribute_key_breakdown: perKeyBreakdown,
    value_mismatch_samples: valueMismatchSamples,
    condition_mismatch_samples: condMismatchSamples,
    missed_sku_summary: missedSkuSummary,
    raw_samples: {
      leg_p01: legP1Sample ? sanitizeProduct(legP1Sample) : null,
      sch_p72: schP72Sample ? sanitizeProduct(schP72Sample) : null,
    },
  };

  const outDirFlagIdx = process.argv.indexOf('--out-dir');
  const outDirArg = outDirFlagIdx >= 0 && process.argv[outDirFlagIdx + 1] ? process.argv[outDirFlagIdx + 1]! : null;
  const outDir = outDirArg ? path.resolve(repoRoot, outDirArg) : path.join(v2Root, 'eval', 'baseline_721528a');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'baseline_report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');

  const mdLines: string[] = [
    '# Phase 3.77c — Extended Real-World Extraction Baseline Report (`721528a` vs `realworld-v2.0.0-provisional`)',
    '',
    `- **Base Commit:** \`721528a3081c2a282712c2b105e6f6e97f936c61\``,
    `- **Dataset:** \`${gt.dataset_version}\` (\`PROVISIONAL_SINGLE_REVIEWER\`, 11 pages, 205 GT SKUs, 622 GT attributes)`,
    '',
    '## 1. Per-Page Breakdown (All 11 Pages)',
    '',
    '| Document | Page | Status | GT | Pred | TP | FP | FN | Precision | Recall | F1 |',
    '| :--- | :---: | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...perPageResults.map((p) => {
      const n = p.normalized as Prf;
      return `| \`${p.document_id}\` | p${p.pdf_page_number} | ${p.page_status} | ${p.gt_count} | ${p.pred_count} | ${n.tp} | ${n.fp} | ${n.fn} | ${n.precision} | ${n.recall} | ${n.f1} |`;
    }),
    '',
    '## 2. Product Family Audit (145 Matched TPs)',
    '',
    `- Exact match: \`${exactFamilyMatch}/${nonNullFamilyPairs.length}\` | Normalized match: \`${normFamilyMatch}/${nonNullFamilyPairs.length}\` | Predicted null/empty: \`${predFamilyNullCount}\``,
    '',
    '| `document_id \\| GT product_family \\| Predicted product_family` | Count |',
    '| :--- | ---: |',
    ...familyBreakdown.map((b) => `| \`${b.key}\` | ${b.count} |`),
    '',
    '## 3. Per-`attribute_key` Breakdown',
    '',
    '| Key | GT (All) | GT (TPs) | Pred (TPs) | Key TP | Key+Raw TP | Key+Norm TP | Key+Norm+Cond TP | GT w/ Cond | Pred Cond Empty |',
    '| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...perKeyBreakdown.map((k) => `| \`${k.key}\` | ${k.gt_all} | ${k.gt_matched_tps} | ${k.pred_matched_tps} | ${k.key_tp} | ${k.key_raw_tp} | ${k.key_norm_tp} | ${k.key_norm_cond_tp} | ${k.gt_with_condition} | ${k.gt_with_condition_pred_empty} |`),
    '',
    '## 4. Provenance Completeness (145 Mapped Predictions)',
    '',
    `- Products with valid page & non-empty evidence: \`${predWithPageAndEvidence}/${allAnnotatedPreds.length}\` (${provenanceCompleteness.products_pct_complete}%)`,
    `- Attributes with valid page & non-empty evidence: \`${attrWithPageAndEvidence}/${totalPredAttrsOnAnnotated}\` (${provenanceCompleteness.attributes_pct_complete}%)`,
    '',
    '## 5. Value Mismatch Samples (Key Matched, Normalized Value Failed — Top 10)',
    '',
    '| Count | Example |',
    '| ---: | :--- |',
    ...valueMismatchSamples.map((s) => `| ${s.count} | \`${s.example}\` |`),
    '',
    '## 6. Operating Condition Mismatch Samples (Key + Norm Value Matched, Condition Failed — Top 10)',
    '',
    '| Count | Example |',
    '| ---: | :--- |',
    ...condMismatchSamples.map((s) => `| ${s.count} | \`${s.example}\` |`),
    '',
    '## 7. Missed SKUs Summary (60 FN — Grouped by Page & Section)',
    '',
    '| Page / Section | Missed Count | Sample SKUs |',
    '| :--- | ---: | :--- |',
    ...missedSkuSummary.map((m) => `| \`${m.section}\` | ${m.count} | ${m.sampleSkus.map((s) => `\`${s}\``).join(', ')} |`),
    '',
    '## 8. Sample Raw Predicted Objects (`extractFromBuffer`)',
    '',
    '### `LEG-P01` Sample',
    '```json',
    JSON.stringify(report.raw_samples.leg_p01, null, 2),
    '```',
    '',
    '### `SCH-P72` Sample',
    '```json',
    JSON.stringify(report.raw_samples.sch_p72, null, 2),
    '```',
    '',
  ];

  fs.writeFileSync(path.join(outDir, 'BASELINE_REPORT.md'), mdLines.join('\n'), 'utf8');
  console.log('DIAGNOSTICS_COMPLETE');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
