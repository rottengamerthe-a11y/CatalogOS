import { describe, expect, it } from 'vitest';
import {
  evaluateBenchmark,
  formatBenchmarkSummary,
  validateDataset,
} from '../benchmark/evaluator.js';
import { buildSyntheticDatasetBundle } from '../benchmark/synthetic-fixtures.js';
import type { BenchmarkPrediction } from '../benchmark/types.js';
import { extractFromBuffer } from '../services/extract/index.js';

async function runSyntheticExtraction(): Promise<{
  report: ReturnType<typeof evaluateBenchmark>;
}> {
  const { manifest, fixtures, pdfBuffers } = buildSyntheticDatasetBundle();
  validateDataset(manifest, fixtures, pdfBuffers);

  const predictions: BenchmarkPrediction[] = [];
  for (const fixture of fixtures) {
    const buffer = pdfBuffers.get(fixture.id)!;
    const res = await extractFromBuffer(buffer, fixture.fileName, false, {
      provider: null,
      pdfEntityAssemblyMode: 'enabled',
    });
    for (const p of res.products) {
      predictions.push({
        fixtureId: fixture.id,
        page: p.locator.page ?? null,
        sku: p.sku,
        productFamily: p.productFamily ?? null,
        attributes: p.attributes.map((a) => ({
          key: a.key,
          value: a.value,
          unit: a.unit ?? null,
        })),
        hasLocator: Boolean(p.locator && (p.locator.page || p.locator.row || p.locator.sheet)),
      });
    }
  }

  const report = evaluateBenchmark({
    manifest,
    fixtures,
    pdfBuffers,
    predictions,
    executionConfig: {
      provider: null,
      pdfEntityAssemblyMode: 'enabled',
      syntheticOnly: true,
    },
  });

  return { report };
}

describe('Phase 3.59 — Reproducible Synthetic Extraction Benchmark', () => {
  it('validates synthetic dataset, runs deterministic extraction reproducibly, and meets non-regression thresholds', async () => {
    const run1 = await runSyntheticExtraction();
    const run2 = await runSyntheticExtraction();

    // Determinism: identical inputs produce identical evaluation metrics and fixture hashes
    expect(run1.report).toEqual(run2.report);
    expect(run1.report.syntheticOnly).toBe(true);
    expect(run1.report.realWorldDatasets[0]?.status).toBe('NOT AVAILABLE');

    // Emit machine-readable JSON & summary for CI inspection
    console.log(formatBenchmarkSummary(run1.report));
    console.log('SYNTHETIC_BENCHMARK_JSON=' + JSON.stringify(run1.report));

    // Negative controls must emit zero false positives (Phase 3.61)
    expect(run1.report.negativeControls.zeroProductFixturesWithFps).toBe(0);
    expect(run1.report.negativeControls.recordLevelFps).toBe(0);

    // Non-regression bounds against the Phase 3.61 synthetic baseline (honest GT preserved)
    expect(run1.report.skuMetrics.tp).toBeGreaterThanOrEqual(9);
    expect(run1.report.skuMetrics.fn).toBe(0);
    expect(run1.report.skuMetrics.fp).toBe(0);
    expect(run1.report.skuMetrics.f1).toBe(1);
    expect(run1.report.familyAccuracy.matched).toBe(9);
    expect(run1.report.attributeMetrics.tp).toBeGreaterThanOrEqual(14);
    expect(run1.report.provenanceCoverage.rate).toBe(1);
  });
});
