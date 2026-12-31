import { describe, expect, it } from 'vitest';
import {
  BenchmarkDatasetValidationError,
  evaluateBenchmark,
  formatBenchmarkSummary,
  validateDataset,
} from '../benchmark/evaluator.js';
import { buildDeterministicPdf } from '../benchmark/synthetic-fixtures.js';
import {
  DATASET_VERSION,
  EVALUATOR_VERSION,
  type BenchmarkFixtureSpec,
  type BenchmarkManifest,
} from '../benchmark/types.js';

function createMiniBundle() {
  const pages = [[{ x: 50, y: 700, text: 'SKU-1' }]];
  const pdf = buildDeterministicPdf(pages);
  const fixtures: BenchmarkFixtureSpec[] = [
    {
      id: 'fix-1',
      title: 'Mini fixture',
      fileName: 'fix-1.pdf',
      category: 'conventional_alphanumeric',
      synthetic: true,
      source: 'unit test',
      generationMethod: 'buildDeterministicPdf',
      pages,
      isZeroProductNegativeControl: false,
      expectedNegativeControls: [{ page: 1, token: 'REF-ONLY', reason: 'Reference token' }],
      expectedProducts: [
        {
          id: 'gt-1',
          fixtureId: 'fix-1',
          page: 1,
          expectedSku: 'SKU-1',
          expectedFamily: 'Series A',
          expectedAttributes: [{ key: 'current', value: '100', unit: 'A' }],
        },
        {
          id: 'gt-2',
          fixtureId: 'fix-1',
          page: 1,
          expectedSku: 'SKU-2',
          expectedFamily: 'Series A',
          expectedAttributes: [],
        },
      ],
    },
    {
      id: 'fix-neg',
      title: 'Zero product negative control',
      fileName: 'fix-neg.pdf',
      category: 'spec_only_negative_control',
      synthetic: true,
      source: 'unit test',
      generationMethod: 'buildDeterministicPdf',
      pages,
      isZeroProductNegativeControl: true,
      expectedNegativeControls: [],
      expectedProducts: [],
    },
  ];
  const pdfBuffers = new Map<string, Buffer>([
    ['fix-1', pdf],
    ['fix-neg', pdf],
  ]);
  const { createHash } = require('node:crypto') as typeof import('node:crypto');
  const sha = createHash('sha256').update(pdf).digest('hex').toUpperCase();
  const manifest: BenchmarkManifest = {
    datasetVersion: DATASET_VERSION,
    evaluatorVersion: EVALUATOR_VERSION,
    syntheticOnly: true,
    fixtures: [
      {
        id: 'fix-1',
        title: 'Mini fixture',
        fileName: 'fix-1.pdf',
        category: 'conventional_alphanumeric',
        synthetic: true,
        source: 'unit test',
        generationMethod: 'buildDeterministicPdf',
        sha256: sha,
        expectedProductCount: 2,
        expectedNegativeControlCount: 1,
        isZeroProductNegativeControl: false,
      },
      {
        id: 'fix-neg',
        title: 'Zero product negative control',
        fileName: 'fix-neg.pdf',
        category: 'spec_only_negative_control',
        synthetic: true,
        source: 'unit test',
        generationMethod: 'buildDeterministicPdf',
        sha256: sha,
        expectedProductCount: 0,
        expectedNegativeControlCount: 0,
        isZeroProductNegativeControl: true,
      },
    ],
    realWorldDatasets: [
      {
        id: 'real-pilot',
        description: 'Historical pilot',
        status: 'NOT AVAILABLE',
        reason: 'Missing files',
      },
    ],
  };
  return { manifest, fixtures, pdfBuffers };
}

describe('Phase 3.59 — Benchmark Evaluator & Dataset Integrity', () => {
  it('scores matched SKUs, unmatched predictions, unmatched GT, duplicates, negative controls, and determinism', () => {
    const { manifest, fixtures, pdfBuffers } = createMiniBundle();
    const predictions = [
      {
        fixtureId: 'fix-1',
        page: 1,
        sku: 'sku-1',
        productFamily: 'Series A',
        attributes: [{ key: 'current', value: '100', unit: 'A' }],
        hasLocator: true,
      },
      {
        fixtureId: 'fix-1',
        page: 1,
        sku: 'SKU-1', // duplicate prediction
        productFamily: 'Series A',
        attributes: [],
        hasLocator: true,
      },
      {
        fixtureId: 'fix-1',
        page: 1,
        sku: 'REF-ONLY', // record-level negative control FP
        productFamily: null,
        attributes: [],
        hasLocator: false,
      },
      {
        fixtureId: 'fix-neg',
        page: 1,
        sku: 'BAD-NEG', // zero-product fixture FP
        productFamily: null,
        attributes: [],
        hasLocator: true,
      },
    ];

    const report1 = evaluateBenchmark({ manifest, fixtures, pdfBuffers, predictions, gitCommit: 'abc123' });
    const report2 = evaluateBenchmark({ manifest, fixtures, pdfBuffers, predictions, gitCommit: 'abc123' });

    expect(report1).toEqual(report2);
    expect(report1.skuMetrics.tp).toBe(1);
    expect(report1.skuMetrics.fp).toBe(3);
    expect(report1.skuMetrics.fn).toBe(1);
    expect(report1.skuMetrics.duplicatePredictions).toBe(1);
    expect(report1.familyAccuracy).toEqual({ matched: 1, evaluated: 1, rate: 1 });
    expect(report1.attributeMetrics.tp).toBe(1);
    expect(report1.negativeControls).toEqual({
      zeroProductFixturesWithFps: 1,
      zeroProductFixtureTotal: 1,
      recordLevelFps: 2,
    });
    expect(report1.provenanceCoverage).toEqual({ withLocator: 1, totalMatched: 1, rate: 1 });
    expect(report1.realWorldDatasets[0]?.status).toBe('NOT AVAILABLE');
    expect(formatBenchmarkSummary(report1)).toContain('NOT AVAILABLE');
  });

  it('rejects unsupported evaluator versions, duplicate fixture IDs, missing buffers, hash mismatches, and invalid GT references', () => {
    const base = createMiniBundle();
    expect(() => validateDataset(base.manifest, base.fixtures, base.pdfBuffers)).not.toThrow();

    const badVersion: BenchmarkManifest = { ...base.manifest, evaluatorVersion: '9.9.9' };
    expect(() => validateDataset(badVersion, base.fixtures, base.pdfBuffers)).toThrow(
      BenchmarkDatasetValidationError,
    );

    const dupFixtures = [...base.fixtures, base.fixtures[0]!];
    expect(() => validateDataset(base.manifest, dupFixtures, base.pdfBuffers)).toThrow(/Duplicate fixture/);

    const missingBufs = new Map(base.pdfBuffers);
    missingBufs.delete('fix-neg');
    expect(() => validateDataset(base.manifest, base.fixtures, missingBufs)).toThrow(/Missing PDF buffer/);

    const badHash = new Map(base.pdfBuffers);
    badHash.set('fix-1', Buffer.from('corrupted'));
    expect(() => validateDataset(base.manifest, base.fixtures, badHash)).toThrow(/SHA-256 mismatch/);

    const badGtFixtures: BenchmarkFixtureSpec[] = [
      {
        ...base.fixtures[0]!,
        expectedProducts: [{ ...base.fixtures[0]!.expectedProducts[0]!, page: 99 }],
      },
      base.fixtures[1]!,
    ];
    expect(() => validateDataset(base.manifest, badGtFixtures, base.pdfBuffers)).toThrow(/out-of-range page/);
  });

  it('rejects wrong-page SKU matches and unit-mismatched attributes', () => {
    const { manifest, fixtures, pdfBuffers } = createMiniBundle();
    const predictions = [
      {
        fixtureId: 'fix-1',
        page: 2, // wrong page (GT expects page 1)
        sku: 'SKU-1',
        productFamily: 'Series A',
        attributes: [{ key: 'current', value: '100', unit: 'A' }],
        hasLocator: true,
      },
      {
        fixtureId: 'fix-1',
        page: 1,
        sku: 'SKU-2',
        productFamily: 'Series B', // wrong family
        attributes: [{ key: 'current', value: '100', unit: 'mA' }], // unit mismatch
        hasLocator: false,
      },
    ];
    // Adjust GT for SKU-2 to expect 100 A so unit mismatch is scored
    const customFixtures: BenchmarkFixtureSpec[] = [
      {
        ...fixtures[0]!,
        expectedProducts: [
          fixtures[0]!.expectedProducts[0]!,
          {
            ...fixtures[0]!.expectedProducts[1]!,
            expectedAttributes: [{ key: 'current', value: '100', unit: 'A' }],
          },
        ],
      },
      fixtures[1]!,
    ];

    const report = evaluateBenchmark({ manifest, fixtures: customFixtures, pdfBuffers, predictions });
    // SKU-1@p2 is FP + FN; SKU-2@p1 is TP
    expect(report.skuMetrics.tp).toBe(1);
    expect(report.skuMetrics.fp).toBe(1);
    expect(report.skuMetrics.fn).toBe(1);
    expect(report.familyAccuracy).toEqual({ matched: 0, evaluated: 1, rate: 0 });
    expect(report.attributeMetrics.tp).toBe(0);
    expect(report.attributeMetrics.fp).toBe(1);
    expect(report.attributeMetrics.fn).toBe(1);
    expect(report.provenanceCoverage).toEqual({ withLocator: 0, totalMatched: 1, rate: 0 });
    expect(report.negativeControls.zeroProductFixturesWithFps).toBe(0);
  });
});
