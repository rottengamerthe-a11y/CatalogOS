export const EVALUATOR_VERSION = '1.0.0-ts';
export const DATASET_VERSION = '1.0.0-synthetic';

export interface ExpectedAttribute {
  key: string;
  value: string;
  unit?: string | null;
}

export interface BenchmarkGroundTruthRecord {
  id: string;
  fixtureId: string;
  page: number;
  expectedSku: string;
  expectedFamily: string | null;
  expectedAttributes: ExpectedAttribute[];
  notes?: string;
}

export interface PdfTextRun {
  x: number;
  y: number;
  text: string;
  fontSize?: number;
}

export interface BenchmarkFixtureSpec {
  id: string;
  title: string;
  fileName: string;
  category:
    | 'conventional_alphanumeric'
    | 'numeric_sku'
    | 'continuation_no_family'
    | 'multi_table_single_page'
    | 'reference_table_negative_control'
    | 'spec_only_negative_control'
    | 'varied_attribute_terminology';
  synthetic: true;
  source: string;
  generationMethod: string;
  pages: PdfTextRun[][];
  expectedProducts: BenchmarkGroundTruthRecord[];
  expectedNegativeControls: Array<{ page: number; token: string; reason: string }>;
  isZeroProductNegativeControl: boolean;
}

export interface BenchmarkManifestFixtureEntry {
  id: string;
  title: string;
  fileName: string;
  category: BenchmarkFixtureSpec['category'];
  synthetic: true;
  source: string;
  generationMethod: string;
  sha256: string;
  expectedProductCount: number;
  expectedNegativeControlCount: number;
  isZeroProductNegativeControl: boolean;
}

export interface RealWorldDatasetStatus {
  id: string;
  description: string;
  status: 'NOT AVAILABLE';
  reason: string;
}

export interface BenchmarkManifest {
  datasetVersion: string;
  evaluatorVersion: string;
  syntheticOnly: true;
  fixtures: BenchmarkManifestFixtureEntry[];
  realWorldDatasets: RealWorldDatasetStatus[];
}

export interface BenchmarkPrediction {
  fixtureId: string;
  page: number | null;
  sku: string;
  productFamily: string | null;
  attributes: Array<{ key: string; value: string; unit?: string | null }>;
  hasLocator: boolean;
}

export interface PrecisionRecallF1 {
  tp: number;
  fp: number;
  fn: number;
  precision: number;
  recall: number;
  f1: number;
}

export interface FixtureEvaluationResult {
  fixtureId: string;
  category: BenchmarkFixtureSpec['category'];
  sha256: string;
  isZeroProductNegativeControl: boolean;
  expectedCount: number;
  predictedCount: number;
  skuMetrics: PrecisionRecallF1;
  duplicatePredictions: number;
  negativeControlFps: number;
  familyMatched: number;
  familyEvaluated: number;
  attributeMetrics: PrecisionRecallF1;
  unmatchedPredictions: string[];
  unmatchedGroundTruth: string[];
}

export interface BenchmarkEvaluationReport {
  evaluatorVersion: string;
  datasetVersion: string;
  syntheticOnly: true;
  gitCommit: string | null;
  executionConfig: Record<string, unknown>;
  metricDefinitions: Record<string, string>;
  realWorldDatasets: RealWorldDatasetStatus[];
  fixtureHashes: Record<string, string>;
  skuMetrics: PrecisionRecallF1 & { duplicatePredictions: number };
  familyAccuracy: {
    matched: number;
    evaluated: number;
    rate: number | null;
  };
  attributeMetrics: PrecisionRecallF1;
  negativeControls: {
    zeroProductFixturesWithFps: number;
    zeroProductFixtureTotal: number;
    recordLevelFps: number;
  };
  provenanceCoverage: {
    withLocator: number;
    totalMatched: number;
    rate: number | null;
  };
  perFixtureResults: FixtureEvaluationResult[];
}
