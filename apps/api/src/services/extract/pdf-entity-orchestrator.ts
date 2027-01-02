import {
  assembleLinearContinuations,
  type LinearAssemblerInput,
  type LinearAssemblerOutput,
} from './pdf-entity-linear.js';
import {
  isValidCommercialMatrixSku,
  resolveMatrixVariants,
  type MatrixResolverInput,
  type MatrixResolverOutput,
  type MatrixSectionContext,
  type BreakingCapacityGroupEvidence,
} from './pdf-entity-matrix.js';
import { isStrongPartNumberToken, type ColumnClassification } from './pdf-table-classifier.js';
import { extractInlineRefMatchesFromRow } from './inline-ref-accessories.js';
import type { TableRowType } from './pdf-table-sections.js';
import type { TableColumnBoundary } from './pdf-tables-geometry.js';

export type AssemblyRoute =
  | 'MODULE_A_LINEAR'
  | 'MODULE_B_MATRIX'
  | 'PASSTHROUGH_ONLY'
  | 'MIXED_FAIL_CLOSED';

export type ModuleAttribution = 'MODULE_A' | 'MODULE_B' | 'ORCHESTRATOR';

export type OrchestratedRowDisposition =
  | 'ACCEPTED_ENTITY_ANCHOR'
  | 'ACCEPTED_LINEAR_CONTINUATION'
  | 'ACCEPTED_MATRIX_VARIANT'
  | 'PROVISIONAL_SKU_LESS'
  | 'REJECTED'
  | 'UNRESOLVED'
  | 'CONFLICT';

export interface OrchestratorInputCell {
  columnIndex: number;
  cellId?: string;
  text: string;
  bbox?: [number, number, number, number] | null;
  colSpan?: number;
  itemIndices?: number[];
}

export interface OrchestratorInputRow {
  rowId: string;
  rowIndex: number;
  tableId: string | null | undefined;
  sectionId: string | null | undefined;
  role: TableRowType | 'product_row';
  isHeaderCandidate?: boolean;
  isCaptionCandidate?: boolean;
  rawText: string;
  bbox?: [number, number, number, number] | null;
  cells: OrchestratorInputCell[];
}

export interface OrchestratorInput {
  tableId: string;
  page: number;
  tableIndex: number;
  columns: TableColumnBoundary[];
  columnClassifications: ColumnClassification[];
  rows: OrchestratorInputRow[];
  precedingTableBanner?: {
    text: string;
    page: number;
    sourceTableId: string;
    row: number;
  } | null;
}

export interface OrchestratedProvenance {
  page: number;
  tableIndex: number;
  tableId: string;
  sectionId: string;
  rowIndex: number;
  rowId: string;
  cellIds: string[];
  itemIndices: number[];
}

export interface OrchestratedEntity {
  entityId: string;
  attribution: ModuleAttribution;
  anchorRowId: string;
  explicitSku: string | null;
  skuColumnIndex?: number | null;
  skuCellId?: string | null;
  breakingCapacity?: BreakingCapacityGroupEvidence | null;
  continuationRowIds: string[];
  familyAnchorId: string | null;
  rawAnchorCells: OrchestratorInputCell[];
  provenance: OrchestratedProvenance;
}

export interface OrchestratedAssociation {
  associationId: string;
  attribution: ModuleAttribution;
  associationKind: 'LINEAR_CONTINUATION' | 'MATRIX_VARIANT';
  anchorOrParentRowId: string;
  sourceRowId: string;
  explicitSku: string | null;
  ruleId: string;
  provenance: OrchestratedProvenance;
}

export interface OrchestratedProvisionalRecord {
  provisionalId: string;
  rowId: string;
  explicitSku: null;
  attribution: 'MODULE_B';
  reasonCode: string;
  rawCells: OrchestratorInputCell[];
  provenance: OrchestratedProvenance;
}

export interface OrchestratedRejectedCandidate {
  rowId: string;
  attribution: ModuleAttribution;
  reasonCode: string;
  rawText: string;
  rawCells: OrchestratorInputCell[];
  provenance: OrchestratedProvenance;
}

export interface OrchestratedUnresolvedCandidate {
  rowId: string;
  attribution: ModuleAttribution;
  reasonCode: string;
  rawText: string;
  rawCells: OrchestratorInputCell[];
  provenance: OrchestratedProvenance;
}

export interface CrossModuleConflict {
  conflictId: string;
  rowId: string;
  conflictType:
    | 'CONFLICTING_MODULE_PARENTS'
    | 'DUPLICATE_ROW_OWNERSHIP'
    | 'DUPLICATE_ROW_ID'
    | 'MIXED_ROUTE_AMBIGUITY'
    | 'BOUNDARY_VIOLATION'
    | 'MODULE_EXECUTION_FAILURE';
  moduleAProposal?: string | null;
  moduleBProposal?: string | null;
  details: string;
  provenance: OrchestratedProvenance;
}

export interface OrchestratedRowOutcome {
  rowId: string;
  disposition: OrchestratedRowDisposition;
  attribution: ModuleAttribution;
  parentAnchorOrFamilyId: string | null;
  explicitSkus: string[];
  participatingRowIds: string[];
  reasonCode: string;
  rawCells: OrchestratorInputCell[];
  provenance: OrchestratedProvenance;
}

export interface SectionRoutingDecision {
  sectionId: string;
  route: AssemblyRoute;
  evidence: string[];
}

export interface EntityAssemblyOrchestratorOutput {
  tableId: string;
  physicalRowsReceived: OrchestratorInputRow[];
  sectionRoutes: Record<string, SectionRoutingDecision>;
  rowOutcomes: OrchestratedRowOutcome[];
  acceptedEntities: OrchestratedEntity[];
  acceptedAssociations: OrchestratedAssociation[];
  provisionalRecords: OrchestratedProvisionalRecord[];
  rejectedCandidates: OrchestratedRejectedCandidate[];
  unresolvedCandidates: OrchestratedUnresolvedCandidate[];
  crossModuleConflicts: CrossModuleConflict[];
  metrics: {
    inputRowCount: number;
    totalPrimaryOutcomeCount: number;
    acceptedEntitiesCount: number;
    acceptedAssociationsCount: number;
    provisionalCount: number;
    rejectedCount: number;
    unresolvedCount: number;
    conflictCount: number;
  };
}

export interface OrchestratorDependencies {
  runModuleA?: (input: LinearAssemblerInput) => LinearAssemblerOutput;
  runModuleB?: (input: MatrixResolverInput) => MatrixResolverOutput;
}

const DASH_CELL_PATTERN = /^(?:--|—|-)$/;
const UNCLOSED_WRAP_PATTERN = /(?:,|(?<!-)-(?!-)|\b(?:for|with|without|of|and|or|to|from|in|thermal\s+magnetic))\s*$/i;
const FOOTNOTE_PREFIX_PATTERN = /^(?:[•\-\*†‡#]|\b(?:note|notes|nb|important|caution|warning|notice|pictures\s+are\s+for\s+reference)\b)\s*:?/i;
const MATRIX_COLUMN_HEADER_ONLY =
  /^(?:Rating|Amps|In\s*\(A\)|Catalog\s+Number|Catalogue\s+Number|Cat\.?\s*Nos?\.?|Description|3P\s*3t|1P\s*1t|2P\s*2t|3P|4P|3-pole|4-pole|\+|\=|\||\s)+$/i;

function isProductAnchorRow(row: OrchestratorInputRow): boolean {
  return (row.role === 'data' || row.role === 'product_row') && !row.isHeaderCandidate;
}

function isNonPlaceholderBbox(bbox: [number, number, number, number] | null | undefined): bbox is [number, number, number, number] {
  return (
    Array.isArray(bbox) &&
    bbox.length === 4 &&
    Number.isFinite(bbox[0]) &&
    Number.isFinite(bbox[2]) &&
    bbox[2] > bbox[0]
  );
}

function isAdapterFallbackBbox(bbox: [number, number, number, number]): boolean {
  return bbox[0] === 0 && bbox[2] === 100;
}

function cellsSharePhysicalIdentity(a: OrchestratorInputCell, b: OrchestratorInputCell): boolean {
  if (a.columnIndex === b.columnIndex) return true;
  if (a.cellId && b.cellId && a.cellId === b.cellId) return true;

  const aItems = Array.isArray(a.itemIndices) ? a.itemIndices : [];
  const bItems = Array.isArray(b.itemIndices) ? b.itemIndices : [];
  if (aItems.length > 0 && bItems.length > 0) {
    const bSet = new Set(bItems);
    if (aItems.some((idx) => bSet.has(idx))) return true;
  }

  const aText = a.text.trim();
  const bText = b.text.trim();
  if (aText === bText) {
    // Identical SKU text on the same row (whether from colSpan > 1 projection or missing geometry)
    // cannot represent two independent SKU values.
    return true;
  }

  if (isNonPlaceholderBbox(a.bbox) && isNonPlaceholderBbox(b.bbox)) {
    // Ignore the [0, y1, 100, y2] synthetic fallback when adapters do not populate per-cell bbox.
    if (!(isAdapterFallbackBbox(a.bbox) && isAdapterFallbackBbox(b.bbox))) {
      const horizOverlap = Math.min(a.bbox[2], b.bbox[2]) - Math.max(a.bbox[0], b.bbox[0]);
      if (horizOverlap > 1) return true;
    }
  }

  return false;
}

function hasDistinctPhysicalSkuMatrixRows(
  tableId: string,
  sectionId: string,
  sortedRows: OrchestratorInputRow[],
  skuColIndices: Set<number>
): boolean {
  if (skuColIndices.size < 2) return false;

  for (const row of sortedRows) {
    if (row.tableId !== tableId) continue;
    if ((row.sectionId ?? sectionId) !== sectionId) continue;
    if (!isProductAnchorRow(row)) continue;
    if (row.isCaptionCandidate) continue;
    if (FOOTNOTE_PREFIX_PATTERN.test(row.rawText.trim())) continue;

    const skuCells = row.cells.filter((c) => {
      if (!skuColIndices.has(c.columnIndex)) return false;
      const trimmed = typeof c.text === 'string' ? c.text.trim() : '';
      return trimmed.length > 0 && !DASH_CELL_PATTERN.test(trimmed);
    });

    if (skuCells.length < 2) continue;

    // Collect maximally independent physical SKU representatives on this row.
    // Two cells are independent iff they do not share physical identity (cellId, itemIndices,
    // overlapping bbox, same columnIndex) AND have distinct non-dash SKU values.
    const independentReps: OrchestratorInputCell[] = [];
    let hasAmbiguity = false;
    for (const cell of skuCells) {
      let conflictWithExisting = false;
      for (const rep of independentReps) {
        if (cellsSharePhysicalIdentity(cell, rep)) {
          conflictWithExisting = true;
          // Different text sharing physical identity (cellId, itemIndices, or overlapping bbox)
          // indicates ambiguous physical identity; fail closed on this pair.
          if (cell.text.trim() !== rep.text.trim()) {
            hasAmbiguity = true;
          }
          break;
        }
      }
      if (!conflictWithExisting) {
        independentReps.push(cell);
      }
    }

    if (!hasAmbiguity && independentReps.length >= 2) {
      return true;
    }
  }

  return false;
}

function buildProvenance(
  row: OrchestratorInputRow,
  tableId: string,
  page: number,
  tableIndex: number
): OrchestratedProvenance {
  const cells = Array.isArray(row.cells) ? row.cells : [];
  const cellIds = cells
    .filter((c) => typeof c.text === 'string' && c.text.trim().length > 0)
    .map((c) => c.cellId ?? `${row.rowId}-C${c.columnIndex}`);
  const itemIndices = cells.flatMap((c) => (Array.isArray(c.itemIndices) ? c.itemIndices : []));
  return {
    page,
    tableIndex,
    tableId: tableId || 'MISSING_TABLE',
    sectionId: row.sectionId ?? 'MISSING_SECTION',
    rowIndex: row.rowIndex,
    rowId: row.rowId,
    cellIds,
    itemIndices,
  };
}

function hasValidRowProvenance(row: OrchestratorInputRow): boolean {
  if (!row.rowId || typeof row.rowId !== 'string' || row.rowId.trim().length === 0) return false;
  if (typeof row.rowIndex !== 'number' || !Number.isFinite(row.rowIndex) || row.rowIndex < 0) return false;
  if (!Array.isArray(row.cells)) return false;
  return true;
}

/**
 * Deterministic router classifying a single (tableId, sectionId) into one of:
 * MODULE_A_LINEAR, MODULE_B_MATRIX, PASSTHROUGH_ONLY, or MIXED_FAIL_CLOSED.
 *
 * Sorts rows by rowIndex internally so routing is invariant to input row order.
 */
export function routeSectionForAssembly(
  tableId: string,
  sectionId: string,
  sectionRows: OrchestratorInputRow[],
  columnClassifications: ColumnClassification[]
): SectionRoutingDecision {
  if (!tableId || !sectionId || sectionRows.length === 0) {
    return {
      sectionId: sectionId || 'MISSING_SECTION',
      route: 'PASSTHROUGH_ONLY',
      evidence: ['Empty section or missing boundary; no assembly transformation applied.'],
    };
  }

  const sorted = [...sectionRows].sort((a, b) => a.rowIndex - b.rowIndex);
  const skuCols = columnClassifications.filter((c) => c.role === 'sku');
  const specCols = columnClassifications.filter((c) => c.role === 'specification');
  const skuColIndices = new Set(skuCols.map((c) => c.columnIndex));

  const matrixEvidence: string[] = [];
  const linearEvidence: string[] = [];
  const strictLinearConflictEvidence: string[] = [];

  // Matrix evidence 1: Multi-SKU columns (>= 2 physically distinct SKU cells with distinct non-dash SKU values)
  if (skuCols.length >= 2 && hasDistinctPhysicalSkuMatrixRows(tableId, sectionId, sorted, skuColIndices)) {
    matrixEvidence.push(`Table defines ${skuCols.length} explicit SKU columns with physically distinct SKU cells.`);
  }

  // Matrix evidence 2: SKU-less dash rating rows ("--" in SKU col alongside numeric ratings)
  const hasDashRatingRow = sorted.some((r) => {
    if (r.isHeaderCandidate || r.role === 'table_header' || r.role === 'banner' || r.role === 'section_heading') {
      return false;
    }
    const dashInSku = r.cells.some((c) => skuColIndices.has(c.columnIndex) && DASH_CELL_PATTERN.test(c.text.trim()));
    const dashAnywhereWithNumeric =
      r.cells.some((c) => DASH_CELL_PATTERN.test(c.text.trim())) &&
      r.cells.some((c) => /^\d+(?:\.\d+)?$/.test(c.text.trim()));
    return dashInSku || dashAnywhereWithNumeric;
  });
  if (hasDashRatingRow) {
    matrixEvidence.push('Contains SKU-less dash ("--") rating row(s).');
  }

  // Matrix evidence 3: Explicit non-column-header family banner governing >= 3 compact rating-driven data rows
  const hasFamilyBanner = sorted.some(
    (r) =>
      (r.role === 'banner' || r.role === 'section_heading' || r.isHeaderCandidate) &&
      r.role !== 'table_header' &&
      r.rawText.trim().length > 0 &&
      !MATRIX_COLUMN_HEADER_ONLY.test(r.rawText.trim())
  );
  const dataRows = sorted.filter((r) => isProductAnchorRow(r));
  const ratingDrivenDataRows = dataRows.filter((r) =>
    r.cells.some(
      (c) =>
        (specCols.some((s) => s.columnIndex === c.columnIndex) || /^\d+(?:\.\d+)?\s*(?:A|kA|V|kV)?$/i.test(c.text.trim())) &&
        c.text.trim().length > 0
    )
  );
  if (hasFamilyBanner && specCols.length >= 1 && ratingDrivenDataRows.length >= 3 && skuCols.length >= 1) {
    matrixEvidence.push(`Family banner governs ${ratingDrivenDataRows.length} rating-driven variant rows.`);
  }

  // Linear evidence: Non-header, non-footnote unknown rows following a product anchor,
  // or product anchors with unclosed syntactic wraps or bulleted continuation lines
  let sawAnchor = false;
  for (let i = 0; i < sorted.length; i++) {
    const r = sorted[i]!;
    if (isProductAnchorRow(r)) {
      sawAnchor = true;
      const nonSkuText = r.cells
        .filter((c) => !skuColIndices.has(c.columnIndex) && !DASH_CELL_PATTERN.test(c.text.trim()))
        .map((c) => c.text.trim())
        .filter(Boolean)
        .join(' ');
      const openParens = (nonSkuText.match(/\(/g) ?? []).length;
      const closeParens = (nonSkuText.match(/\)/g) ?? []).length;
      if (nonSkuText.length > 0 && (openParens > closeParens || UNCLOSED_WRAP_PATTERN.test(nonSkuText))) {
        const msg = `Anchor ${r.rowId} exhibits unclosed syntactic description wrap.`;
        linearEvidence.push(msg);
        strictLinearConflictEvidence.push(msg);
      }
      continue;
    }

    if (
      sawAnchor &&
      r.role === 'unknown' &&
      !r.isHeaderCandidate &&
      !r.isCaptionCandidate &&
      r.rawText.trim().length > 0 &&
      !DASH_CELL_PATTERN.test(r.rawText.trim()) &&
      !FOOTNOTE_PREFIX_PATTERN.test(r.rawText.trim())
    ) {
      // Check if it looks like a wrapped description/attribute rather than a matrix dash row
      const hasDash = r.cells.some((c) => DASH_CELL_PATTERN.test(c.text.trim()));
      if (!hasDash) {
        const msg = `Post-anchor continuation candidate ${r.rowId} detected.`;
        linearEvidence.push(msg);
        if (matrixEvidence.length === 0) {
          // Only treat as strict linear conflict inside a matrix table if it's a lowercase continuation wrap
          // (not a standalone title/legend/trip-unit row)
        } else if (/^[a-z•]/.test(r.rawText.trim())) {
          strictLinearConflictEvidence.push(msg);
        }
      }
    }
  }

  if (matrixEvidence.length > 0 && strictLinearConflictEvidence.length > 0) {
    return {
      sectionId,
      route: 'MIXED_FAIL_CLOSED',
      evidence: [...matrixEvidence, ...strictLinearConflictEvidence],
    };
  }
  if (matrixEvidence.length > 0) {
    return {
      sectionId,
      route: 'MODULE_B_MATRIX',
      evidence: matrixEvidence,
    };
  }
  if (linearEvidence.length > 0) {
    // A section containing multiple rows with >= 2 distinct strong SKU tokens in separate
    // columns (e.g. Rockwell P23-T1 Table 14 multi-pole matrix with sub-table header rows)
    // is a multi-SKU table, not a single-SKU linear continuation table.
    const multiSkuRowCount = strictLinearConflictEvidence.length === 0
      ? sorted.filter((r) => {
          if (r.isHeaderCandidate || r.isCaptionCandidate) return false;
          const strongSkus = new Set<string>();
          for (const c of r.cells) {
            const t = c.text.trim();
            if (t && isStrongPartNumberToken(t)) strongSkus.add(t);
          }
          return strongSkus.size >= 3;
        }).length
      : 0;
    if (multiSkuRowCount >= 2) {
      return {
        sectionId,
        route: 'PASSTHROUGH_ONLY',
        evidence: [
          `Detected ${multiSkuRowCount} multi-SKU rows; routing to PASSTHROUGH_ONLY to preserve per-row SKU multiplicity.`,
        ],
      };
    }
    return {
      sectionId,
      route: 'MODULE_A_LINEAR',
      evidence: linearEvidence,
    };
  }
  return {
    sectionId,
    route: 'PASSTHROUGH_ONLY',
    evidence: ['No linear continuation or matrix variant evidence detected.'],
  };
}

/**
 * EntityAssemblyOrchestrator
 *
 * Isolated orchestration layer coordinating Module A (LinearContinuationAssembler)
 * and Module B (MatrixVariantResolver) on mutually exclusive (tableId, sectionId)
 * subsets with strict 1:1 physical row accounting and fail-closed conflict handling.
 */
const PASSTHROUGH_LEGRAND_SKU_PATTERN = /^(?:\d{3}\s\d{2,3}|\d\s\d{3}\s\d{2})$/;
const PASSTHROUGH_SKU_HEADER_HINT =
  /\b(?:cat(?:\.?\s*nos?\.?)?|catalog(?:ue)?\s*(?:no\.?|number|code)?|order(?:ing)?\s*(?:no\.?|code)|part\s*(?:no\.?|number)|product\s*number|article\s*no\.?|pack)\b/i;

const PASSTHROUGH_ASYMMETRIC_VARIANT_HEADER = /^\s*[1-4]P\s+[1-4][td]\s*$/i;

/**
 * Detects application-engineering motor-coordination / breaker-selection reference tables
 * (e.g., Motors P (kW) + I (A) across multiple voltage bands mapped to Circuit breakers Type + Rating In (A)).
 * Requires combined multi-signal structural evidence and zero explicit commercial SKU columns/headers
 * so legitimate commercial product tables (including those with a "Type" column) are never excluded.
 */
function isMotorCoordinationReferenceTable(
  sectionRows: OrchestratorInputRow[],
  columnClassifications: ColumnClassification[],
): boolean {
  const headerTexts: string[] = [];
  for (const col of columnClassifications) {
    if (col.headerText) headerTexts.push(col.headerText);
  }
  const firstSkuRowIdx = sectionRows.findIndex((r) =>
    r.cells.some((c) => isStrongPartNumberToken(c.text.trim())),
  );
  const preDataEnd = firstSkuRowIdx === -1 ? Math.min(3, sectionRows.length) : firstSkuRowIdx;
  for (let i = 0; i < sectionRows.length; i += 1) {
    const row = sectionRows[i]!;
    if (row.isHeaderCandidate || row.role === 'table_header' || i < preDataEnd) {
      if (row.rawText) headerTexts.push(row.rawText);
      for (const cell of row.cells) {
        if (cell.text) headerTexts.push(cell.text);
      }
    }
  }
  if (headerTexts.length === 0) return false;

  const hasSkuHeaderHint = headerTexts.some((t) => PASSTHROUGH_SKU_HEADER_HINT.test(t) || /\bsku\b|\breference\(?s?\)?\b/i.test(t));
  if (hasSkuHeaderHint) return false;

  const hasInferredSkuCol = columnClassifications.some((c) => c.role === 'sku');

  const hasMotorPowerHeader = headerTexts.some((t) => /\bP\s*\(\s*kW\s*\)/i.test(t));
  const hasMotorCurrentHeader = headerTexts.some((t) => /\bI\s*\(\s*A\s*\)/i.test(t));
  const hasTypeHeader = headerTexts.some((t) => /\bType\b/i.test(t));
  const hasBreakerRatingHeader = headerTexts.some(
    (t) => /\bIn\s*\(\s*A\s*\)/i.test(t) || /\bRating\b/i.test(t),
  );

  const voltageBands = new Set<string>();
  for (const t of headerTexts) {
    const matches = t.matchAll(/\b(\d{3}(?:\s*\/\s*\d{3})?)\s*V\b/gi);
    for (const m of matches) {
      voltageBands.add(m[1]!.replace(/\s+/g, ''));
    }
  }

  if (
    !hasInferredSkuCol &&
    hasMotorPowerHeader &&
    hasMotorCurrentHeader &&
    voltageBands.size >= 2 &&
    hasTypeHeader &&
    hasBreakerRatingHeader
  ) {
    return true;
  }

  // Multi-device motor-coordination combination table (e.g. Motor kW / Motor FLC mapped
  // to >= 2 distinct coordination device-role columns such as Circuit breaker + Contactor
  // + Overload relay, with zero commercial SKU header hint).
  const hasMotorInputHeader = headerTexts.some((t) =>
    /\b(?:motor\s*(?:power|kw|hp|flc|current)|flc)\b/i.test(t),
  ) || (hasMotorPowerHeader && hasMotorCurrentHeader);
  if (!hasMotorInputHeader) return false;

  const deviceRoles = new Set<string>();
  for (const t of headerTexts) {
    if (/\b(?:circuit\s*breaker|mccb|mcb|breaker|switch[-\s]*disconnector|fuse)\b/i.test(t)) {
      deviceRoles.add('breaker');
    }
    if (/\bcontactor\b/i.test(t)) {
      deviceRoles.add('contactor');
    }
    if (/\b(?:overload\s*relay|thermal\s*overload|starter\s*relay)\b/i.test(t)) {
      deviceRoles.add('relay');
    }
  }

  return deviceRoles.size >= 2;
}

function resolvePassthroughSkuColumns(
  sectionRows: OrchestratorInputRow[],
  columnClassifications: ColumnClassification[],
): { eligible: Set<number>; verified: Set<number> } {
  const eligible = new Set<number>();
  const verified = new Set<number>();
  const explicitSkuCols = columnClassifications.filter((c) => c.role === 'sku');
  for (const col of explicitSkuCols) {
    eligible.add(col.columnIndex);
    verified.add(col.columnIndex);
  }

  const anchorRows = sectionRows.filter(isProductAnchorRow);
  const candidateRows = anchorRows.length > 0 ? anchorRows : sectionRows.filter((r) => !r.isHeaderCandidate && !r.isCaptionCandidate);
  const maxAllowedMedianTokens = explicitSkuCols.length > 0 ? 1 : 2;
  const sectionHasSkuHeader = sectionRows.some((r) => PASSTHROUGH_SKU_HEADER_HINT.test(r.rawText));

  for (const col of columnClassifications) {
    const isAsymmetricVariantAmbiguous =
      col.role === 'ambiguous' && PASSTHROUGH_ASYMMETRIC_VARIANT_HEADER.test(col.headerText ?? '');
    if (col.role !== 'unknown' && !isAsymmetricVariantAmbiguous) continue;
    const hasHeaderHint = PASSTHROUGH_SKU_HEADER_HINT.test(col.headerText ?? '') || sectionHasSkuHeader;

    const populatedTexts: string[] = [];
    for (const r of candidateRows) {
      const cell = r.cells.find((c) => c.columnIndex === col.columnIndex);
      const text = cell?.text.trim() ?? '';
      if (text.length > 0 && !DASH_CELL_PATTERN.test(text)) {
        populatedTexts.push(text);
      }
    }
    const minRows = isAsymmetricVariantAmbiguous ? 2 : (hasHeaderHint ? 1 : 2);
    if (populatedTexts.length < minRows) continue;

    const tokenCounts = populatedTexts
      .map((t) => (PASSTHROUGH_LEGRAND_SKU_PATTERN.test(t) ? 1 : t.split(/\s+/).filter(Boolean).length))
      .sort((a, b) => a - b);
    const medianTokens = tokenCounts[Math.floor(tokenCounts.length / 2)] ?? 99;
    if (medianTokens > maxAllowedMedianTokens) continue;

    if (isAsymmetricVariantAmbiguous) {
      // Fail closed: 100% of populated cells must be single-token strong part-number tokens.
      const allStrongSkus = populatedTexts.every((t) => {
        const tokens = t.split(/\s+/).filter(Boolean);
        return tokens.length === 1 && isStrongPartNumberToken(tokens[0]!);
      });
      if (allStrongSkus) {
        eligible.add(col.columnIndex);
      }
      continue;
    }

    const validSkuCount = populatedTexts.filter((t) => {
      if (PASSTHROUGH_LEGRAND_SKU_PATTERN.test(t)) {
        return /^(?:\d{3}\s\d{3}|\d\s\d{3}\s\d{2})$/.test(t) || hasHeaderHint;
      }
      const tokens = t.split(/\s+/).filter(Boolean);
      return tokens.length === 1 && isValidCommercialMatrixSku(tokens[0]!, hasHeaderHint);
    }).length;

    if (validSkuCount / populatedTexts.length >= 0.8) {
      eligible.add(col.columnIndex);
      if (hasHeaderHint) verified.add(col.columnIndex);
    }
  }

  return { eligible, verified };
}

function extractPassthroughRowSkus(
  row: OrchestratorInputRow,
  eligibleCols: Set<number>,
  verifiedCols: Set<number> = new Set(),
  allowStrongMultiSkuCells = false,
): Array<{ sku: string; columnIndex: number; cellId: string | null }> {
  const results: Array<{ sku: string; columnIndex: number; cellId: string | null }> = [];
  const seenSkus = new Set<string>();
  const seenCellIds = new Set<string>();

  for (const cell of row.cells) {
    const text = cell.text.trim();
    if (!text || DASH_CELL_PATTERN.test(text)) continue;

    const span = cell.colSpan ?? 1;
    let spansVerifiedCol = false;
    if (span > 1) {
      for (let k = cell.columnIndex; k < cell.columnIndex + span; k++) {
        if (verifiedCols.has(k)) {
          spansVerifiedCol = true;
          break;
        }
      }
    }
    const isEligibleCol = eligibleCols.has(cell.columnIndex);
    const isStrongSingleCell =
      allowStrongMultiSkuCells &&
      isStrongPartNumberToken(text);
    if (!isEligibleCol && !isStrongSingleCell && !spansVerifiedCol) continue;

    const cellId = cell.cellId ?? null;
    if (cellId) {
      if (seenCellIds.has(cellId)) continue;
      seenCellIds.add(cellId);
    }

    if (PASSTHROUGH_LEGRAND_SKU_PATTERN.test(text)) {
      if (!seenSkus.has(text)) {
        seenSkus.add(text);
        results.push({ sku: text, columnIndex: cell.columnIndex, cellId });
      }
      continue;
    }

    // Cells admitted solely via colSpan overlap into a verified SKU column must be
    // whole-cell commercial SKUs (never multi-word prose/notes like "265 84 (supplied assembled)").
    if (!isEligibleCol && !isStrongSingleCell && spansVerifiedCol) {
      if (!/\s/.test(text) && isValidCommercialMatrixSku(text, true) && !seenSkus.has(text)) {
        seenSkus.add(text);
        results.push({ sku: text, columnIndex: cell.columnIndex, cellId });
      }
      continue;
    }

    const inVerified = verifiedCols.has(cell.columnIndex);
    const tokens = text.split(/\s+/).filter(Boolean);
    for (const tk of tokens) {
      if (isValidCommercialMatrixSku(tk, inVerified) && !seenSkus.has(tk)) {
        seenSkus.add(tk);
        results.push({ sku: tk, columnIndex: cell.columnIndex, cellId });
      }
    }
  }

  return results;
}

export function orchestrateEntityAssembly(
  input: OrchestratorInput,
  deps: OrchestratorDependencies = {}
): EntityAssemblyOrchestratorOutput {
  const runModuleA = deps.runModuleA ?? assembleLinearContinuations;
  const runModuleB = deps.runModuleB ?? resolveMatrixVariants;

  const rowOutcomes: OrchestratedRowOutcome[] = [];
  const acceptedEntities: OrchestratedEntity[] = [];
  const acceptedAssociations: OrchestratedAssociation[] = [];
  const provisionalRecords: OrchestratedProvisionalRecord[] = [];
  const rejectedCandidates: OrchestratedRejectedCandidate[] = [];
  const unresolvedCandidates: OrchestratedUnresolvedCandidate[] = [];
  const crossModuleConflicts: CrossModuleConflict[] = [];
  const sectionRoutes: Record<string, SectionRoutingDecision> = {};

  const seenAssociationKeys = new Set<string>();
  const rowIdCounts = new Map<string, number>();
  for (const r of input.rows) {
    if (r.rowId) {
      rowIdCounts.set(r.rowId, (rowIdCounts.get(r.rowId) ?? 0) + 1);
    }
  }

  const validRowsBySection = new Map<string, OrchestratorInputRow[]>();
  let conflictSeq = 0;
  let entitySeq = 0;

  const failRowAsConflict = (
    row: OrchestratorInputRow,
    conflictType: CrossModuleConflict['conflictType'],
    details: string,
    prov: OrchestratedProvenance
  ) => {
    conflictSeq++;
    crossModuleConflicts.push({
      conflictId: `${input.tableId || 'TABLE'}-CONF${conflictSeq}`,
      rowId: row.rowId || `ROW-${row.rowIndex}`,
      conflictType,
      details,
      provenance: prov,
    });
    unresolvedCandidates.push({
      rowId: row.rowId || `ROW-${row.rowIndex}`,
      attribution: 'ORCHESTRATOR',
      reasonCode: conflictType,
      rawText: row.rawText,
      rawCells: Array.isArray(row.cells) ? row.cells : [],
      provenance: prov,
    });
    rowOutcomes.push({
      rowId: row.rowId || `ROW-${row.rowIndex}`,
      disposition: 'CONFLICT',
      attribution: 'ORCHESTRATOR',
      parentAnchorOrFamilyId: null,
      explicitSkus: [],
      participatingRowIds: [row.rowId || `ROW-${row.rowIndex}`],
      reasonCode: conflictType,
      rawCells: Array.isArray(row.cells) ? row.cells : [],
      provenance: prov,
    });
  };

  // Pre-flight validation: provenance, duplicates, and table/section boundaries
  for (const row of input.rows) {
    const prov = buildProvenance(row, input.tableId, input.page, input.tableIndex);
    if (!hasValidRowProvenance(row)) {
      unresolvedCandidates.push({
        rowId: row.rowId || `INVALID_ROW_${row.rowIndex}`,
        attribution: 'ORCHESTRATOR',
        reasonCode: 'MISSING_PROVENANCE',
        rawText: row.rawText ?? '',
        rawCells: Array.isArray(row.cells) ? row.cells : [],
        provenance: prov,
      });
      rowOutcomes.push({
        rowId: row.rowId || `INVALID_ROW_${row.rowIndex}`,
        disposition: 'UNRESOLVED',
        attribution: 'ORCHESTRATOR',
        parentAnchorOrFamilyId: null,
        explicitSkus: [],
        participatingRowIds: [],
        reasonCode: 'MISSING_PROVENANCE',
        rawCells: Array.isArray(row.cells) ? row.cells : [],
        provenance: prov,
      });
      continue;
    }

    if ((rowIdCounts.get(row.rowId) ?? 0) > 1) {
      failRowAsConflict(row, 'DUPLICATE_ROW_ID', `Duplicate rowId "${row.rowId}" detected in input.`, prov);
      continue;
    }

    if (!input.tableId || !row.tableId || !row.sectionId) {
      unresolvedCandidates.push({
        rowId: row.rowId,
        attribution: 'ORCHESTRATOR',
        reasonCode: 'MISSING_BOUNDARY_INFO',
        rawText: row.rawText,
        rawCells: row.cells,
        provenance: prov,
      });
      rowOutcomes.push({
        rowId: row.rowId,
        disposition: 'UNRESOLVED',
        attribution: 'ORCHESTRATOR',
        parentAnchorOrFamilyId: null,
        explicitSkus: [],
        participatingRowIds: [row.rowId],
        reasonCode: 'MISSING_BOUNDARY_INFO',
        rawCells: row.cells,
        provenance: prov,
      });
      continue;
    }

    if (row.tableId !== input.tableId) {
      failRowAsConflict(
        row,
        'BOUNDARY_VIOLATION',
        `Row tableId "${row.tableId}" does not match orchestrator tableId "${input.tableId}".`,
        prov
      );
      continue;
    }

    const list = validRowsBySection.get(row.sectionId) ?? [];
    list.push(row);
    validRowsBySection.set(row.sectionId, list);
  }

  // Deterministic section iteration
  const sortedSectionIds = Array.from(validRowsBySection.keys()).sort();
  let prevMatrixSectionContext: MatrixSectionContext | null = null;

  for (const sectionId of sortedSectionIds) {
    const sectionRows = [...(validRowsBySection.get(sectionId) ?? [])].sort(
      (a, b) => a.rowIndex - b.rowIndex
    );
    const sectionRowIdSet = new Set(sectionRows.map((r) => r.rowId));
    const decision = routeSectionForAssembly(
      input.tableId,
      sectionId,
      sectionRows,
      input.columnClassifications
    );
    sectionRoutes[sectionId] = decision;

    if (decision.route === 'MIXED_FAIL_CLOSED') {
      prevMatrixSectionContext = null;
      for (const row of sectionRows) {
        const prov = buildProvenance(row, input.tableId, input.page, input.tableIndex);
        failRowAsConflict(
          row,
          'MIXED_ROUTE_AMBIGUITY',
          `Section "${sectionId}" exhibited both linear and matrix signals; failing closed.`,
          prov
        );
      }
      continue;
    }

    if (decision.route === 'PASSTHROUGH_ONLY') {
      prevMatrixSectionContext = null;
      if (isMotorCoordinationReferenceTable(sectionRows, input.columnClassifications)) {
        for (const row of sectionRows) {
          const prov = buildProvenance(row, input.tableId, input.page, input.tableIndex);
          rejectedCandidates.push({
            rowId: row.rowId,
            attribution: 'ORCHESTRATOR',
            reasonCode: 'NON_PRODUCT_MOTOR_COORDINATION_TABLE',
            rawText: row.rawText,
            rawCells: row.cells,
            provenance: prov,
          });
          rowOutcomes.push({
            rowId: row.rowId,
            disposition: 'REJECTED',
            attribution: 'ORCHESTRATOR',
            parentAnchorOrFamilyId: null,
            explicitSkus: [],
            participatingRowIds: [row.rowId],
            reasonCode: 'NON_PRODUCT_MOTOR_COORDINATION_TABLE',
            rawCells: row.cells,
            provenance: prov,
          });
        }
        continue;
      }
      const { eligible: passthroughSkuCols, verified: verifiedPassthroughCols } = resolvePassthroughSkuColumns(sectionRows, input.columnClassifications);
      const isMultiSkuSection = sectionRows.filter((r) => {
        if (r.isHeaderCandidate || r.isCaptionCandidate) return false;
        const strongSkus = new Set<string>();
        for (const c of r.cells) {
          const t = c.text.trim();
          if (t && isStrongPartNumberToken(t)) strongSkus.add(t);
        }
        return strongSkus.size >= 2;
      }).length >= 2;
      for (const row of sectionRows) {
        const prov = buildProvenance(row, input.tableId, input.page, input.tableIndex);
        const isStructural =
          row.isHeaderCandidate ||
          row.isCaptionCandidate ||
          row.role === 'table_header' ||
          row.role === 'section_heading' ||
          row.role === 'banner' ||
          row.role === 'footnote';
        const candidateCols = isProductAnchorRow(row)
          ? passthroughSkuCols
          : (verifiedPassthroughCols.size > 0 ? verifiedPassthroughCols : passthroughSkuCols);
        const recovered = !isStructural && (candidateCols.size > 0 || (isMultiSkuSection && isProductAnchorRow(row)))
          ? extractPassthroughRowSkus(row, candidateCols, verifiedPassthroughCols, isMultiSkuSection && isProductAnchorRow(row))
          : [];
        const inlineRefRecovered =
          recovered.length === 0 && passthroughSkuCols.size === 0 && !isMultiSkuSection
            ? extractInlineRefMatchesFromRow(row)
            : [];
        if (inlineRefRecovered.length > 0) {
          for (const item of inlineRefRecovered) {
            entitySeq++;
            acceptedEntities.push({
              entityId: `${input.tableId}-ENT${entitySeq}`,
              attribution: 'ORCHESTRATOR',
              anchorRowId: row.rowId,
              explicitSku: item.sku,
              skuColumnIndex: item.columnIndex,
              skuCellId: item.cellId,
              continuationRowIds: [],
              familyAnchorId: null,
              rawAnchorCells: row.cells,
              provenance: prov,
            });
          }
          rowOutcomes.push({
            rowId: row.rowId,
            disposition: 'ACCEPTED_ENTITY_ANCHOR',
            attribution: 'ORCHESTRATOR',
            parentAnchorOrFamilyId: null,
            explicitSkus: inlineRefRecovered.map((r) => r.sku),
            participatingRowIds: [row.rowId],
            reasonCode: 'PASSTHROUGH_INLINE_REF_SKU',
            rawCells: row.cells,
            provenance: prov,
          });
        } else if (isProductAnchorRow(row) || recovered.length > 0) {
          if (recovered.length > 0) {
            for (const item of recovered) {
              entitySeq++;
              acceptedEntities.push({
                entityId: `${input.tableId}-ENT${entitySeq}`,
                attribution: 'ORCHESTRATOR',
                anchorRowId: row.rowId,
                explicitSku: item.sku,
                skuColumnIndex: item.columnIndex,
                skuCellId: item.cellId,
                continuationRowIds: [],
                familyAnchorId: null,
                rawAnchorCells: row.cells,
                provenance: prov,
              });
            }
            rowOutcomes.push({
              rowId: row.rowId,
              disposition: 'ACCEPTED_ENTITY_ANCHOR',
              attribution: 'ORCHESTRATOR',
              parentAnchorOrFamilyId: null,
              explicitSkus: recovered.map((r) => r.sku),
              participatingRowIds: [row.rowId],
              reasonCode: 'PASSTHROUGH_DIRECT_SKU',
              rawCells: row.cells,
              provenance: prov,
            });
          } else {
            unresolvedCandidates.push({
              rowId: row.rowId,
              attribution: 'ORCHESTRATOR',
              reasonCode: 'NO_EXTRACTABLE_SKU_IN_PASSTHROUGH',
              rawText: row.rawText,
              rawCells: row.cells,
              provenance: prov,
            });
            rowOutcomes.push({
              rowId: row.rowId,
              disposition: 'UNRESOLVED',
              attribution: 'ORCHESTRATOR',
              parentAnchorOrFamilyId: null,
              explicitSkus: [],
              participatingRowIds: [row.rowId],
              reasonCode: 'NO_EXTRACTABLE_SKU_IN_PASSTHROUGH',
              rawCells: row.cells,
              provenance: prov,
            });
          }
        } else {
          if (isStructural) {
            rejectedCandidates.push({
              rowId: row.rowId,
              attribution: 'ORCHESTRATOR',
              reasonCode: 'PASSTHROUGH_NON_PRODUCT',
              rawText: row.rawText,
              rawCells: row.cells,
              provenance: prov,
            });
            rowOutcomes.push({
              rowId: row.rowId,
              disposition: 'REJECTED',
              attribution: 'ORCHESTRATOR',
              parentAnchorOrFamilyId: null,
              explicitSkus: [],
              participatingRowIds: [row.rowId],
              reasonCode: 'PASSTHROUGH_NON_PRODUCT',
              rawCells: row.cells,
              provenance: prov,
            });
          } else {
            unresolvedCandidates.push({
              rowId: row.rowId,
              attribution: 'ORCHESTRATOR',
              reasonCode: 'PASSTHROUGH_UNRESOLVED',
              rawText: row.rawText,
              rawCells: row.cells,
              provenance: prov,
            });
            rowOutcomes.push({
              rowId: row.rowId,
              disposition: 'UNRESOLVED',
              attribution: 'ORCHESTRATOR',
              parentAnchorOrFamilyId: null,
              explicitSkus: [],
              participatingRowIds: [row.rowId],
              reasonCode: 'PASSTHROUGH_UNRESOLVED',
              rawCells: row.cells,
              provenance: prov,
            });
          }
        }
      }
      continue;
    }

    if (decision.route === 'MODULE_A_LINEAR') {
      prevMatrixSectionContext = null;
      let modAOut: LinearAssemblerOutput;
      try {
        modAOut = runModuleA({
          tableId: input.tableId,
          page: input.page,
          tableIndex: input.tableIndex,
          columns: input.columns,
          columnClassifications: input.columnClassifications,
          rows: sectionRows,
          isMatrixTable: false,
        });

        // Validate Module A output integrity before committing any results
        if (!modAOut || !Array.isArray(modAOut.entities) || !Array.isArray(modAOut.unresolvedFragments)) {
          throw new Error('Malformed Module A output structure.');
        }
        const checkCovered = new Set<string>();
        for (const ent of modAOut.entities) {
          if (!sectionRowIdSet.has(ent.anchorIdentity) || !ent.provenance || ent.provenance.tableId !== input.tableId || ent.provenance.sectionId !== sectionId) {
            throw new Error(`Module A anchor boundary/provenance violation on ${ent.anchorIdentity}.`);
          }
          if (checkCovered.has(ent.anchorIdentity)) {
            throw new Error(`Duplicate Module A anchor ${ent.anchorIdentity}.`);
          }
          checkCovered.add(ent.anchorIdentity);
          for (const cont of ent.acceptedContinuations) {
            if (!sectionRowIdSet.has(cont.rowId) || !cont.evidence?.provenanceLocator || cont.evidence.tableId !== input.tableId || cont.evidence.sectionId !== sectionId) {
              throw new Error(`Module A continuation boundary/provenance violation on ${cont.rowId}.`);
            }
            if (checkCovered.has(cont.rowId)) {
              throw new Error(`Duplicate Module A continuation ${cont.rowId}.`);
            }
            checkCovered.add(cont.rowId);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unknown Module A failure';
        for (const row of sectionRows) {
          const prov = buildProvenance(row, input.tableId, input.page, input.tableIndex);
          failRowAsConflict(row, 'MODULE_EXECUTION_FAILURE', `Module A failed closed: ${msg}`, prov);
        }
        continue;
      }

      const assignedInSection = new Set<string>();
      for (const ent of modAOut.entities) {
        const anchorRow = sectionRows.find((r) => r.rowId === ent.anchorIdentity)!;
        const anchorProv = buildProvenance(anchorRow, input.tableId, input.page, input.tableIndex);
        const contIds = ent.acceptedContinuations.map((c) => c.rowId);
        const allSkus =
          ent.explicitSku !== null
            ? [
                { sku: ent.explicitSku, skuColumnIndex: ent.skuColumnIndex ?? null, skuCellId: ent.skuCellId ?? null },
                ...(ent.additionalSkus ?? []),
              ]
            : [{ sku: null as string | null, skuColumnIndex: ent.skuColumnIndex ?? null, skuCellId: ent.skuCellId ?? null }];
        for (const skuItem of allSkus) {
          entitySeq++;
          acceptedEntities.push({
            entityId: `${input.tableId}-ENT${entitySeq}`,
            attribution: 'MODULE_A',
            anchorRowId: ent.anchorIdentity,
            explicitSku: skuItem.sku,
            skuColumnIndex: skuItem.skuColumnIndex,
            skuCellId: skuItem.skuCellId,
            continuationRowIds: contIds,
            familyAnchorId: null,
            rawAnchorCells: anchorRow.cells,
            provenance: anchorProv,
          });
        }
        assignedInSection.add(ent.anchorIdentity);
        rowOutcomes.push({
          rowId: ent.anchorIdentity,
          disposition: 'ACCEPTED_ENTITY_ANCHOR',
          attribution: 'MODULE_A',
          parentAnchorOrFamilyId: null,
          explicitSkus: ent.explicitSku ? allSkus.map((s) => s.sku!).filter(Boolean) : [],
          participatingRowIds: [ent.anchorIdentity, ...contIds],
          reasonCode: ent.assemblyStatus,
          rawCells: anchorRow.cells,
          provenance: anchorProv,
        });

        for (const cont of ent.acceptedContinuations) {
          const contRow = sectionRows.find((r) => r.rowId === cont.rowId)!;
          const contProv = buildProvenance(contRow, input.tableId, input.page, input.tableIndex);
          const assocKey = `${cont.rowId}::${ent.anchorIdentity}`;
          if (seenAssociationKeys.has(assocKey)) {
            failRowAsConflict(contRow, 'DUPLICATE_ROW_OWNERSHIP', `Duplicate association on ${cont.rowId}.`, contProv);
            assignedInSection.add(cont.rowId);
            continue;
          }
          seenAssociationKeys.add(assocKey);
          acceptedAssociations.push({
            associationId: `${input.tableId}-ASSOC-${acceptedAssociations.length + 1}`,
            attribution: 'MODULE_A',
            associationKind: 'LINEAR_CONTINUATION',
            anchorOrParentRowId: ent.anchorIdentity,
            sourceRowId: cont.rowId,
            explicitSku: ent.explicitSku,
            ruleId: cont.evidence.ruleId,
            provenance: contProv,
          });
          assignedInSection.add(cont.rowId);
          rowOutcomes.push({
            rowId: cont.rowId,
            disposition: 'ACCEPTED_LINEAR_CONTINUATION',
            attribution: 'MODULE_A',
            parentAnchorOrFamilyId: ent.anchorIdentity,
            explicitSkus: ent.explicitSku ? [ent.explicitSku] : [],
            participatingRowIds: [ent.anchorIdentity, cont.rowId],
            reasonCode: cont.evidence.ruleId,
            rawCells: contRow.cells,
            provenance: contProv,
          });
        }
      }

      // Account for all remaining rows in section (unresolved/rejected)
      const unresMap = new Map(modAOut.unresolvedFragments.map((u) => [u.rowId, u]));
      for (const row of sectionRows) {
        if (assignedInSection.has(row.rowId)) continue;
        const prov = buildProvenance(row, input.tableId, input.page, input.tableIndex);
        const u = unresMap.get(row.rowId);
        const reason = u?.reasonCode ?? 'UNRESOLVED_FRAGMENT';
        const isExplicitRejection =
          reason === 'HEADER_OR_HEADING_ROW' ||
          reason === 'MID_TABLE_COLUMN_HEADER' ||
          reason === 'SUBHEADER_OR_CATEGORY_TITLE' ||
          reason === 'FOOTNOTE_OR_NOTE_PROSE' ||
          reason === 'EMPTY_ROW';
        if (isExplicitRejection) {
          rejectedCandidates.push({
            rowId: row.rowId,
            attribution: 'MODULE_A',
            reasonCode: reason,
            rawText: row.rawText,
            rawCells: row.cells,
            provenance: prov,
          });
          rowOutcomes.push({
            rowId: row.rowId,
            disposition: 'REJECTED',
            attribution: 'MODULE_A',
            parentAnchorOrFamilyId: null,
            explicitSkus: [],
            participatingRowIds: [row.rowId],
            reasonCode: reason,
            rawCells: row.cells,
            provenance: prov,
          });
        } else {
          unresolvedCandidates.push({
            rowId: row.rowId,
            attribution: 'MODULE_A',
            reasonCode: reason,
            rawText: row.rawText,
            rawCells: row.cells,
            provenance: prov,
          });
          rowOutcomes.push({
            rowId: row.rowId,
            disposition: 'UNRESOLVED',
            attribution: 'MODULE_A',
            parentAnchorOrFamilyId: null,
            explicitSkus: [],
            participatingRowIds: [row.rowId],
            reasonCode: reason,
            rawCells: row.cells,
            provenance: prov,
          });
        }
      }
      continue;
    }

    // MODULE_B_MATRIX
    let modBOut: MatrixResolverOutput;
    try {
      modBOut = runModuleB({
        tableId: input.tableId,
        page: input.page,
        tableIndex: input.tableIndex,
        columns: input.columns,
        columnClassifications: input.columnClassifications,
        rows: sectionRows,
        inheritedSectionContext: prevMatrixSectionContext,
        precedingTableBanner:
          input.precedingTableBanner && input.precedingTableBanner.page === input.page
            ? input.precedingTableBanner
            : null,
      });

      if (
        !modBOut ||
        !Array.isArray(modBOut.acceptedAssociations) ||
        !Array.isArray(modBOut.provisionalRecords) ||
        !Array.isArray(modBOut.rejectedRecords) ||
        !Array.isArray(modBOut.unresolvedRecords)
      ) {
        throw new Error('Malformed Module B output structure.');
      }

      for (const a of modBOut.acceptedAssociations) {
        if (!sectionRowIdSet.has(a.rowId) || !a.provenance || a.provenance.tableId !== input.tableId || a.provenance.sectionId !== sectionId) {
          throw new Error(`Module B association boundary/provenance violation on ${a.rowId}.`);
        }
      }
      for (const p of modBOut.provisionalRecords) {
        if (!sectionRowIdSet.has(p.rowId) || !p.provenance || p.provenance.tableId !== input.tableId || p.provenance.sectionId !== sectionId) {
          throw new Error(`Module B provisional boundary/provenance violation on ${p.rowId}.`);
        }
      }
      prevMatrixSectionContext = modBOut.sectionContext ?? null;
    } catch (err) {
      prevMatrixSectionContext = null;
      const msg = err instanceof Error ? err.message : 'Unknown Module B failure';
      for (const row of sectionRows) {
        const prov = buildProvenance(row, input.tableId, input.page, input.tableIndex);
        failRowAsConflict(row, 'MODULE_EXECUTION_FAILURE', `Module B failed closed: ${msg}`, prov);
      }
      continue;
    }

    const acceptedByRow = new Map<string, typeof modBOut.acceptedAssociations>();
    for (const a of modBOut.acceptedAssociations) {
      const assocKey = `${a.rowId}::${a.explicitSku}`;
      if (seenAssociationKeys.has(assocKey)) {
        const row = sectionRows.find((r) => r.rowId === a.rowId)!;
        const prov = buildProvenance(row, input.tableId, input.page, input.tableIndex);
        failRowAsConflict(row, 'DUPLICATE_ROW_OWNERSHIP', `Duplicate matrix SKU association ${assocKey}.`, prov);
        continue;
      }
      seenAssociationKeys.add(assocKey);
      const list = acceptedByRow.get(a.rowId) ?? [];
      list.push(a);
      acceptedByRow.set(a.rowId, list);
    }

    const recordedRowIds = new Set<string>(
      rowOutcomes.filter((o) => sectionRowIdSet.has(o.rowId)).map((o) => o.rowId)
    );

    for (const [rowId, assocs] of acceptedByRow.entries()) {
      if (recordedRowIds.has(rowId)) continue;
      const row = sectionRows.find((r) => r.rowId === rowId)!;
      const prov = buildProvenance(row, input.tableId, input.page, input.tableIndex);
      const skus = assocs.map((x) => x.explicitSku);

      for (const a of assocs) {
        entitySeq++;
        const modBColIdx = a.evidence.skuColumnIndex ?? null;
        const modBMatchingCells = modBColIdx !== null
          ? row.cells.filter((c) => c.columnIndex === modBColIdx)
          : [];
        const modBCellId = modBMatchingCells.length === 1 ? (modBMatchingCells[0]!.cellId ?? null) : null;
        acceptedEntities.push({
          entityId: `${input.tableId}-ENT${entitySeq}`,
          attribution: 'MODULE_B',
          anchorRowId: rowId,
          explicitSku: a.explicitSku,
          skuColumnIndex: modBColIdx,
          skuCellId: modBCellId,
          breakingCapacity: a.breakingCapacity ?? null,
          continuationRowIds: [],
          familyAnchorId: a.familyAnchor.anchorId,
          rawAnchorCells: row.cells,
          provenance: prov,
        });
        acceptedAssociations.push({
          associationId: a.associationId,
          attribution: 'MODULE_B',
          associationKind: 'MATRIX_VARIANT',
          anchorOrParentRowId: a.familyAnchor.rowId,
          sourceRowId: rowId,
          explicitSku: a.explicitSku,
          ruleId: a.evidence.ruleId,
          provenance: prov,
        });
      }

      recordedRowIds.add(rowId);
      rowOutcomes.push({
        rowId,
        disposition: 'ACCEPTED_MATRIX_VARIANT',
        attribution: 'MODULE_B',
        parentAnchorOrFamilyId: assocs[0]!.familyAnchor.anchorId,
        explicitSkus: skus,
        participatingRowIds: [assocs[0]!.familyAnchor.rowId, rowId],
        reasonCode: assocs[0]!.evidence.ruleId,
        rawCells: row.cells,
        provenance: prov,
      });
    }

    for (const pr of modBOut.provisionalRecords) {
      if (recordedRowIds.has(pr.rowId)) continue;
      const row = sectionRows.find((r) => r.rowId === pr.rowId)!;
      const prov = buildProvenance(row, input.tableId, input.page, input.tableIndex);
      provisionalRecords.push({
        provisionalId: pr.provisionalId,
        rowId: pr.rowId,
        explicitSku: null,
        attribution: 'MODULE_B',
        reasonCode: pr.reasonCode,
        rawCells: row.cells,
        provenance: prov,
      });
      recordedRowIds.add(pr.rowId);
      rowOutcomes.push({
        rowId: pr.rowId,
        disposition: 'PROVISIONAL_SKU_LESS',
        attribution: 'MODULE_B',
        parentAnchorOrFamilyId: pr.familyAnchor?.anchorId ?? null,
        explicitSkus: [],
        participatingRowIds: [pr.rowId],
        reasonCode: pr.reasonCode,
        rawCells: row.cells,
        provenance: prov,
      });
    }

    for (const rj of modBOut.rejectedRecords) {
      if (recordedRowIds.has(rj.rowId)) continue;
      const row = sectionRows.find((r) => r.rowId === rj.rowId)!;
      const prov = buildProvenance(row, input.tableId, input.page, input.tableIndex);
      rejectedCandidates.push({
        rowId: rj.rowId,
        attribution: 'MODULE_B',
        reasonCode: rj.reasonCode,
        rawText: row.rawText,
        rawCells: row.cells,
        provenance: prov,
      });
      recordedRowIds.add(rj.rowId);
      rowOutcomes.push({
        rowId: rj.rowId,
        disposition: 'REJECTED',
        attribution: 'MODULE_B',
        parentAnchorOrFamilyId: null,
        explicitSkus: [],
        participatingRowIds: [rj.rowId],
        reasonCode: rj.reasonCode,
        rawCells: row.cells,
        provenance: prov,
      });
    }

    for (const un of modBOut.unresolvedRecords) {
      if (recordedRowIds.has(un.rowId)) continue;
      const row = sectionRows.find((r) => r.rowId === un.rowId)!;
      const prov = buildProvenance(row, input.tableId, input.page, input.tableIndex);
      unresolvedCandidates.push({
        rowId: un.rowId,
        attribution: 'MODULE_B',
        reasonCode: un.reasonCode,
        rawText: row.rawText,
        rawCells: row.cells,
        provenance: prov,
      });
      recordedRowIds.add(un.rowId);
      rowOutcomes.push({
        rowId: un.rowId,
        disposition: 'UNRESOLVED',
        attribution: 'MODULE_B',
        parentAnchorOrFamilyId: null,
        explicitSkus: [],
        participatingRowIds: [un.rowId],
        reasonCode: un.reasonCode,
        rawCells: row.cells,
        provenance: prov,
      });
    }

    // Safety net: ensure zero silent row loss if a module omitted a section row
    for (const row of sectionRows) {
      if (!recordedRowIds.has(row.rowId)) {
        const prov = buildProvenance(row, input.tableId, input.page, input.tableIndex);
        failRowAsConflict(row, 'MODULE_EXECUTION_FAILURE', `Module B omitted row ${row.rowId} from its output.`, prov);
      }
    }
  }

  return {
    tableId: input.tableId,
    physicalRowsReceived: input.rows,
    sectionRoutes,
    rowOutcomes,
    acceptedEntities,
    acceptedAssociations,
    provisionalRecords,
    rejectedCandidates,
    unresolvedCandidates,
    crossModuleConflicts,
    metrics: {
      inputRowCount: input.rows.length,
      totalPrimaryOutcomeCount: rowOutcomes.length,
      acceptedEntitiesCount: acceptedEntities.length,
      acceptedAssociationsCount: acceptedAssociations.length,
      provisionalCount: provisionalRecords.length,
      rejectedCount: rejectedCandidates.length,
      unresolvedCount: unresolvedCandidates.length,
      conflictCount: crossModuleConflicts.length,
    },
  };
}
