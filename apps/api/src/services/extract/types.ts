import type {
  AttributeGroup,
  DocumentFormat,
  EvidenceStatus,
  ExtractionMethod,
  NameResolutionStatus,
  SourceLocator,
} from '@catalogos/shared';

export interface ExtractedField {
  key: string;
  label: string;
  group: AttributeGroup;
  unit: string | null;
  dataType: 'string' | 'number' | 'boolean' | 'enum';
  /** Canonical, normalised value. */
  value: string;
  /** Exactly what the source document contained, preserved for traceability. */
  rawValue: string;
  /** Surrounding text/row that gives the value meaning. */
  sourceContext?: string | null;
  confidence: number;
  locator: SourceLocator;
  /** How the value was obtained. Defaults to deterministic when omitted. */
  extractionMethod?: ExtractionMethod;
  provider?: string | null;
  /**
   * Evidence state established during extraction. Persistence re-validates the
   * locator shape and never trusts an arbitrary client value.
   */
  evidenceStatus?: EvidenceStatus;
  warning?: string;
  /** Optional structured condition qualifiers (e.g. voltage, frequency, poles, configuration). */
  conditions?: Record<string, string | null | undefined> | null;
  /** Deterministic canonical signature of `conditions` (empty string for unconditioned fields). */
  conditionSignature?: string;
  /** Optional physical anchorRowId from which this field originated. */
  anchorRowId?: string | null;
}

export interface PersistedRowOutcomeRecord {
  extractorVersion: string;
  rowContentHash: string;
  tableId: string;
  sectionId: string;
  rowId: string;
  rowIndex: number;
  page: number;
  route: 'MODULE_A_LINEAR' | 'MODULE_B_MATRIX' | 'PASSTHROUGH_ONLY' | 'MIXED_FAIL_CLOSED';
  disposition:
    | 'ACCEPTED_ENTITY_ANCHOR'
    | 'ACCEPTED_LINEAR_CONTINUATION'
    | 'ACCEPTED_MATRIX_VARIANT'
    | 'PROVISIONAL_SKU_LESS'
    | 'REJECTED'
    | 'UNRESOLVED'
    | 'CONFLICT';
  attribution: 'MODULE_A' | 'MODULE_B' | 'ORCHESTRATOR';
  reasonCode: string;
  explicitSkus: string[];
  rawCells: unknown[];
  provenance: Record<string, unknown>;
  anchorRowId: string | null;
}

export interface EntityAssemblySummary {
  mode: 'legacy' | 'shadow' | 'enabled';
  extractorVersion: string;
  tableCount: number;
  inputRowCount: number;
  totalPrimaryOutcomeCount: number;
  acceptedEntitiesCount: number;
  acceptedAssociationsCount: number;
  provisionalCount: number;
  rejectedCount: number;
  unresolvedCount: number;
  conflictCount: number;
  routeRowCounts: Record<string, number>;
  shadowDiff?: {
    legacyProductCount: number;
    shadowProductCount: number;
    onlyInLegacySkus: string[];
    onlyInShadowSkus: string[];
    shadowError?: string;
  };
}

export interface SkuProvenanceMetadata {
  rawSku: string;
  rowId: string;
  cellId: string | null;
  columnIndex: number | null;
  columnRole: string | null;
  headerEvidence: string | null;
  validationStatus: 'verified_sku_column' | 'verified_linear_evidence' | 'insufficient_evidence' | 'rejected';
  rejectionReason?: string;
}

export interface ExtractedProduct {
  sku: string;
  name: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  productFamily?: string | null;
  nameResolutionStatus?: NameResolutionStatus;
  /** Product-level attributes (everything except the five core identity fields). */
  attributes: ExtractedField[];
  /** Every populated source cell, including the core identity fields. */
  sources: ExtractedField[];
  confidence: number;
  locator: SourceLocator;
  warnings: string[];
  extractionMethod?: ExtractionMethod;
  provider?: string | null;
  /** Internal link back to the orchestrator anchor row for 1:1 outcome persistence. */
  anchorRowId?: string;
  /** All consolidated anchor rows when multiple occurrences merge into one canonical product. */
  anchorRowIds?: string[];
  /** Stable provisional identity key `(fileId:anchorRowId)` for empty-SKU records. */
  provisionalKey?: string;
  /** Downstream physical SKU cell & validation provenance. */
  skuProvenance?: SkuProvenanceMetadata;
}

export interface ExtractionDocumentStats {
  format: DocumentFormat | 'zip';
  pages?: number;
  sheetNames?: string[];
  /** Sheet/page name -> parsed row count, used to bound evidence locators. */
  sheetRows?: Record<string, number>;
  rowCount?: number;
  columnCount?: number;
  delimiter?: string;
  hasText?: boolean;
}

export interface LlmUsageSnapshot {
  provider: string;
  model: string;
  requests: number;
  retries: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  latencyMs: number;
}

export interface ExtractionResult {
  products: ExtractedProduct[];
  warnings: string[];
  sheets: string[];
  rowsSeen: number;
  provider: string;
  /** True when any product or field came from the model-assisted fallback. */
  aiUsed: boolean;
  usage?: LlmUsageSnapshot;
  document: ExtractionDocumentStats;
  /** False when parsing succeeded but no product record was recognised. */
  recognized: boolean;
  /** 1:1 physical row outcomes produced in enabled PDF entity-assembly mode. */
  rowOutcomes?: PersistedRowOutcomeRecord[];
  /** Diagnostics & shadow diff summary for PDF entity assembly. */
  entityAssemblySummary?: EntityAssemblySummary;
}

export interface SheetData {
  name: string;
  rows: string[][];
  /** True worksheet/CSV start line for each row. Prevents compacted evidence rows. */
  rowNumbers?: number[];
  sourceType: 'spreadsheet' | 'pdf' | 'text';
  delimiter?: string;
}

export const CORE_KEYS = new Set(['sku', 'name', 'description', 'brand', 'category']);
