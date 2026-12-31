import { createHash } from 'node:crypto';
import {
  DATASET_VERSION,
  EVALUATOR_VERSION,
  type BenchmarkEvaluationReport,
  type BenchmarkFixtureSpec,
  type BenchmarkManifest,
  type BenchmarkPrediction,
  type FixtureEvaluationResult,
  type PrecisionRecallF1,
} from './types.js';

export class BenchmarkDatasetValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BenchmarkDatasetValidationError';
  }
}

export function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex').toUpperCase();
}

export function normalizeSku(sku: string): string {
  return sku.trim().replace(/[\s\-*]+/g, '').toUpperCase();
}

function normalizeText(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function computePrf(tp: number, fp: number, fn: number): PrecisionRecallF1 {
  const precision = tp + fp === 0 ? 1 : Number((tp / (tp + fp)).toFixed(4));
  const recall = tp + fn === 0 ? 1 : Number((tp / (tp + fn)).toFixed(4));
  const f1 = precision + recall === 0 ? 0 : Number(((2 * precision * recall) / (precision + recall)).toFixed(4));
  return { tp, fp, fn, precision, recall, f1 };
}

export function validateDataset(
  manifest: BenchmarkManifest,
  fixtures: BenchmarkFixtureSpec[],
  pdfBuffers: Map<string, Buffer>,
): void {
  if (!manifest || typeof manifest !== 'object') {
    throw new BenchmarkDatasetValidationError('Manifest must be a non-null object');
  }
  if (manifest.evaluatorVersion !== EVALUATOR_VERSION) {
    throw new BenchmarkDatasetValidationError(
      `Unsupported evaluatorVersion "${manifest.evaluatorVersion}"; expected "${EVALUATOR_VERSION}"`,
    );
  }
  if (manifest.datasetVersion !== DATASET_VERSION) {
    throw new BenchmarkDatasetValidationError(
      `Unsupported datasetVersion "${manifest.datasetVersion}"; expected "${DATASET_VERSION}"`,
    );
  }
  if (manifest.syntheticOnly !== true) {
    throw new BenchmarkDatasetValidationError('Manifest syntheticOnly must be true for synthetic benchmark datasets');
  }
  if (!Array.isArray(manifest.fixtures) || manifest.fixtures.length === 0) {
    throw new BenchmarkDatasetValidationError('Manifest must declare at least one fixture');
  }
  if (!Array.isArray(fixtures) || fixtures.length === 0) {
    throw new BenchmarkDatasetValidationError('Fixtures list must not be empty');
  }

  const fixtureById = new Map<string, BenchmarkFixtureSpec>();
  const seenRecordIds = new Set<string>();

  for (const fixture of fixtures) {
    if (!fixture.id || !fixture.fileName || fixture.synthetic !== true) {
      throw new BenchmarkDatasetValidationError(`Invalid fixture metadata for "${fixture?.id ?? '<unknown>'}"`);
    }
    if (fixtureById.has(fixture.id)) {
      throw new BenchmarkDatasetValidationError(`Duplicate fixture identifier "${fixture.id}"`);
    }
    if (!Array.isArray(fixture.pages) || fixture.pages.length === 0) {
      throw new BenchmarkDatasetValidationError(`Fixture "${fixture.id}" must contain at least one page`);
    }
    fixtureById.set(fixture.id, fixture);

    for (const gt of fixture.expectedProducts) {
      if (!gt.id || seenRecordIds.has(gt.id)) {
        throw new BenchmarkDatasetValidationError(`Duplicate or empty ground-truth record id "${gt.id}"`);
      }
      seenRecordIds.add(gt.id);
      if (gt.fixtureId !== fixture.id) {
        throw new BenchmarkDatasetValidationError(
          `Ground-truth record "${gt.id}" references fixtureId "${gt.fixtureId}" inside "${fixture.id}"`,
        );
      }
      if (!Number.isInteger(gt.page) || gt.page < 1 || gt.page > fixture.pages.length) {
        throw new BenchmarkDatasetValidationError(
          `Ground-truth record "${gt.id}" has out-of-range page ${gt.page} for "${fixture.id}"`,
        );
      }
      if (!normalizeSku(gt.expectedSku)) {
        throw new BenchmarkDatasetValidationError(`Ground-truth record "${gt.id}" has empty expectedSku`);
      }
    }
  }

  const seenManifestIds = new Set<string>();
  for (const entry of manifest.fixtures) {
    if (seenManifestIds.has(entry.id)) {
      throw new BenchmarkDatasetValidationError(`Duplicate manifest fixture identifier "${entry.id}"`);
    }
    seenManifestIds.add(entry.id);

    const fixture = fixtureById.get(entry.id);
    if (!fixture) {
      throw new BenchmarkDatasetValidationError(`Manifest entry "${entry.id}" has no matching fixture definition`);
    }
    const buf = pdfBuffers.get(entry.id);
    if (!buf || buf.length === 0) {
      throw new BenchmarkDatasetValidationError(`Missing PDF buffer for fixture "${entry.id}" (${entry.fileName})`);
    }
    const actualSha = sha256Hex(buf);
    if (actualSha !== entry.sha256) {
      throw new BenchmarkDatasetValidationError(
        `SHA-256 mismatch for "${entry.id}": manifest=${entry.sha256}, actual=${actualSha}`,
      );
    }
    if (entry.expectedProductCount !== fixture.expectedProducts.length) {
      throw new BenchmarkDatasetValidationError(
        `Manifest expectedProductCount mismatch for "${entry.id}"`,
      );
    }
  }

  for (const id of fixtureById.keys()) {
    if (!seenManifestIds.has(id)) {
      throw new BenchmarkDatasetValidationError(`Fixture "${id}" is missing from manifest`);
    }
  }
}

export interface EvaluateBenchmarkInput {
  manifest: BenchmarkManifest;
  fixtures: BenchmarkFixtureSpec[];
  pdfBuffers: Map<string, Buffer>;
  predictions: BenchmarkPrediction[];
  gitCommit?: string | null;
  executionConfig?: Record<string, unknown>;
}

export function evaluateBenchmark(input: EvaluateBenchmarkInput): BenchmarkEvaluationReport {
  validateDataset(input.manifest, input.fixtures, input.pdfBuffers);

  const predsByFixture = new Map<string, BenchmarkPrediction[]>();
  for (const pred of input.predictions) {
    if (!input.fixtures.some((f) => f.id === pred.fixtureId)) {
      throw new BenchmarkDatasetValidationError(`Prediction references unknown fixtureId "${pred.fixtureId}"`);
    }
    const list = predsByFixture.get(pred.fixtureId) ?? [];
    list.push(pred);
    predsByFixture.set(pred.fixtureId, list);
  }

  const fixtureHashes: Record<string, string> = {};
  for (const entry of input.manifest.fixtures) {
    fixtureHashes[entry.id] = entry.sha256;
  }

  let totalTp = 0;
  let totalFp = 0;
  let totalFn = 0;
  let totalDup = 0;
  let totalFamilyMatched = 0;
  let totalFamilyEvaluated = 0;
  let totalAttrTp = 0;
  let totalAttrFp = 0;
  let totalAttrFn = 0;
  let zeroProductFixturesWithFps = 0;
  let zeroProductFixtureTotal = 0;
  let recordLevelFps = 0;
  let matchedWithLocator = 0;
  let totalMatched = 0;

  const perFixtureResults: FixtureEvaluationResult[] = [];

  for (const fixture of input.fixtures) {
    const preds = [...(predsByFixture.get(fixture.id) ?? [])].sort((a, b) => {
      const pA = a.page ?? 0;
      const pB = b.page ?? 0;
      if (pA !== pB) return pA - pB;
      return normalizeSku(a.sku).localeCompare(normalizeSku(b.sku));
    });
    const gts = fixture.expectedProducts;

    const gtBuckets = new Map<string, typeof gts>();
    for (const gt of gts) {
      const key = `${gt.page}::${normalizeSku(gt.expectedSku)}`;
      const bucket = gtBuckets.get(key) ?? [];
      bucket.push(gt);
      gtBuckets.set(key, bucket);
    }

    const negSet = new Set(
      fixture.expectedNegativeControls.map((n) => `${n.page}::${normalizeSku(n.token)}`),
    );

    const seenPredKeys = new Set<string>();
    let tp = 0;
    let fp = 0;
    let dup = 0;
    let negFp = 0;
    let familyMatched = 0;
    let familyEvaluated = 0;
    let attrTp = 0;
    let attrFp = 0;
    let attrFn = 0;
    const unmatchedPredictions: string[] = [];

    for (const pred of preds) {
      const normSku = normalizeSku(pred.sku);
      const key = `${pred.page ?? 0}::${normSku}`;
      const bucket = gtBuckets.get(key);

      if (bucket && bucket.length > 0) {
        const gt = bucket.shift()!;
        seenPredKeys.add(key);
        tp += 1;
        totalMatched += 1;
        if (pred.hasLocator) matchedWithLocator += 1;

        if (gt.expectedFamily !== null) {
          familyEvaluated += 1;
          if (normalizeText(pred.productFamily) === normalizeText(gt.expectedFamily)) {
            familyMatched += 1;
          }
        }

        if (gt.expectedAttributes.length > 0) {
          const expectedKeys = new Set(
            gt.expectedAttributes.map(
              (a) => `${normalizeText(a.key)}=${normalizeText(a.value)}|${normalizeText(a.unit)}`,
            ),
          );
          const actualKeys = new Set(
            pred.attributes.map(
              (a) => `${normalizeText(a.key)}=${normalizeText(a.value)}|${normalizeText(a.unit)}`,
            ),
          );
          let localTp = 0;
          for (const k of actualKeys) {
            if (expectedKeys.has(k)) localTp += 1;
          }
          attrTp += localTp;
          attrFp += Math.max(0, actualKeys.size - localTp);
          attrFn += Math.max(0, expectedKeys.size - localTp);
        }
      } else {
        fp += 1;
        if (seenPredKeys.has(key)) {
          dup += 1;
        }
        if (fixture.isZeroProductNegativeControl || negSet.has(key)) {
          negFp += 1;
        }
        unmatchedPredictions.push(`${pred.sku}@p${pred.page ?? '?'}`);
      }
    }

    const unmatchedGroundTruth: string[] = [];
    for (const bucket of gtBuckets.values()) {
      for (const gt of bucket) {
        unmatchedGroundTruth.push(`${gt.expectedSku}@p${gt.page}`);
      }
    }
    const fn = unmatchedGroundTruth.length;

    if (fixture.isZeroProductNegativeControl) {
      zeroProductFixtureTotal += 1;
      if (preds.length > 0) zeroProductFixturesWithFps += 1;
    }
    recordLevelFps += negFp;

    totalTp += tp;
    totalFp += fp;
    totalFn += fn;
    totalDup += dup;
    totalFamilyMatched += familyMatched;
    totalFamilyEvaluated += familyEvaluated;
    totalAttrTp += attrTp;
    totalAttrFp += attrFp;
    totalAttrFn += attrFn;

    perFixtureResults.push({
      fixtureId: fixture.id,
      category: fixture.category,
      sha256: fixtureHashes[fixture.id]!,
      isZeroProductNegativeControl: fixture.isZeroProductNegativeControl,
      expectedCount: gts.length,
      predictedCount: preds.length,
      skuMetrics: computePrf(tp, fp, fn),
      duplicatePredictions: dup,
      negativeControlFps: negFp,
      familyMatched,
      familyEvaluated,
      attributeMetrics: computePrf(attrTp, attrFp, attrFn),
      unmatchedPredictions,
      unmatchedGroundTruth,
    });
  }

  const skuPrf = computePrf(totalTp, totalFp, totalFn);
  return {
    evaluatorVersion: EVALUATOR_VERSION,
    datasetVersion: input.manifest.datasetVersion,
    syntheticOnly: true,
    gitCommit: input.gitCommit ?? null,
    executionConfig: input.executionConfig ?? {},
    metricDefinitions: {
      skuPrecision: 'TP / (TP + FP) over normalized (fixtureId, page, SKU) tuples',
      skuRecall: 'TP / (TP + FN) over normalized (fixtureId, page, SKU) tuples',
      familyAccuracy: 'Exact normalized productFamily match rate on matched SKUs with non-null expectedFamily',
      attributePrf: 'Normalized (key, value, unit) precision/recall/F1 on matched SKUs with annotated expectedAttributes',
      provenanceCoverage: 'Share of matched SKU predictions carrying a valid source locator',
    },
    realWorldDatasets: input.manifest.realWorldDatasets,
    fixtureHashes,
    skuMetrics: { ...skuPrf, duplicatePredictions: totalDup },
    familyAccuracy: {
      matched: totalFamilyMatched,
      evaluated: totalFamilyEvaluated,
      rate: totalFamilyEvaluated === 0 ? null : Number((totalFamilyMatched / totalFamilyEvaluated).toFixed(4)),
    },
    attributeMetrics: computePrf(totalAttrTp, totalAttrFp, totalAttrFn),
    negativeControls: {
      zeroProductFixturesWithFps,
      zeroProductFixtureTotal,
      recordLevelFps,
    },
    provenanceCoverage: {
      withLocator: matchedWithLocator,
      totalMatched,
      rate: totalMatched === 0 ? null : Number((matchedWithLocator / totalMatched).toFixed(4)),
    },
    perFixtureResults,
  };
}

export function formatBenchmarkSummary(report: BenchmarkEvaluationReport): string {
  const lines = [
    `CatalogOS Synthetic Benchmark Summary (evaluator=${report.evaluatorVersion}, dataset=${report.datasetVersion})`,
    `SKU: TP=${report.skuMetrics.tp} FP=${report.skuMetrics.fp} FN=${report.skuMetrics.fn} P=${report.skuMetrics.precision} R=${report.skuMetrics.recall} F1=${report.skuMetrics.f1} (dups=${report.skuMetrics.duplicatePredictions})`,
    `Family accuracy: ${report.familyAccuracy.matched}/${report.familyAccuracy.evaluated} (${report.familyAccuracy.rate ?? 'N/A'})`,
    `Attributes: TP=${report.attributeMetrics.tp} FP=${report.attributeMetrics.fp} FN=${report.attributeMetrics.fn} P=${report.attributeMetrics.precision} R=${report.attributeMetrics.recall} F1=${report.attributeMetrics.f1}`,
    `Negative controls: zeroProductFixtureFps=${report.negativeControls.zeroProductFixturesWithFps}/${report.negativeControls.zeroProductFixtureTotal}, recordLevelFps=${report.negativeControls.recordLevelFps}`,
    `Provenance coverage: ${report.provenanceCoverage.withLocator}/${report.provenanceCoverage.totalMatched} (${report.provenanceCoverage.rate ?? 'N/A'})`,
  ];
  for (const rw of report.realWorldDatasets) {
    lines.push(`Real-world dataset [${rw.id}]: ${rw.status} — ${rw.reason}`);
  }
  return lines.join('\n');
}
