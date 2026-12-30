import {
  EXCLUDED_SKU_TOKENS,
  isStrongPartNumberToken,
  type ColumnClassification,
  type ColumnSemanticRole,
} from './pdf-table-classifier.js';
import type { TableRowType } from './pdf-table-sections.js';
import type { TableColumnBoundary } from './pdf-tables-geometry.js';

/**
 * Input cell for MatrixVariantResolver. Preserves raw text and geometry losslessly.
 */
export interface MatrixInputCell {
  columnIndex: number;
  cellId?: string;
  text: string;
  bbox?: [number, number, number, number] | null;
  colSpan?: number;
  itemIndices?: number[];
}

/**
 * Input physical row for MatrixVariantResolver.
 */
export interface MatrixInputRow {
  rowId: string;
  rowIndex: number;
  tableId: string | null | undefined;
  sectionId: string | null | undefined;
  role: TableRowType | 'product_row';
  isHeaderCandidate?: boolean;
  isCaptionCandidate?: boolean;
  rawText: string;
  bbox?: [number, number, number, number] | null;
  cells: MatrixInputCell[];
}

export interface BreakingCapacityGroupEvidence {
  rawText: string;
  sourceRowId: string;
  sourceCellId: string;
}

export interface MatrixSectionContext {
  tableId: string;
  sectionId: string;
  familyAnchor: MatrixFamilyAnchor;
  hadConflict: boolean;
  explicitSkuColumnIndices: number[];
  anchorOrigin: 'independent' | 'inherited';
  trailingGroupHeading?: BreakingCapacityGroupEvidence | null;
}

export interface PrecedingTableFamilyBanner {
  text: string;
  page: number;
  sourceTableId: string;
  row: number;
}

/**
 * Input payload for MatrixVariantResolver.
 */
export interface MatrixResolverInput {
  tableId: string;
  page: number;
  tableIndex: number;
  columns: TableColumnBoundary[];
  columnClassifications: ColumnClassification[];
  rows: MatrixInputRow[];
  inheritedSectionContext?: MatrixSectionContext | null;
  precedingTableBanner?: PrecedingTableFamilyBanner | null;
}

export type MatrixRowStructuralRole =
  | 'CAPTION'
  | 'HEADER'
  | 'BULLET_OR_FOOTNOTE'
  | 'PRODUCT_CANDIDATE'
  | 'UNKNOWN';

export type MatrixRejectionReason =
  | 'STRUCTURAL_FILTER_CAPTION'
  | 'STRUCTURAL_FILTER_HEADER'
  | 'STRUCTURAL_FILTER_BULLET_OR_FOOTNOTE'
  | 'STRUCTURAL_FILTER_NON_PRODUCT';

export type MatrixUnresolvedReason =
  | 'MISSING_BOUNDARY_INFO'
  | 'CROSS_TABLE_BOUNDARY'
  | 'MISSING_IN_TABLE_FAMILY_ANCHOR'
  | 'AMBIGUOUS_PARENT'
  | 'NO_VALID_SKU_COLUMN'
  | 'NO_VALID_SKU_IN_SKU_COLUMN'
  | 'UNCERTAIN_ROW_CLASSIFICATION'
  | 'SKU_LESS_MATRIX_ROW';

export interface MatrixProvenance {
  page: number;
  tableIndex: number;
  tableId: string;
  sectionId: string;
  rowIndex: number;
  rowId: string;
  cellIds: string[];
  itemIndices: number[];
}

export interface MatrixFamilyAnchor {
  anchorId: string;
  tableId: string;
  sectionId: string;
  rowId: string;
  seriesText: string;
  rawText: string;
  provenance: MatrixProvenance;
}

export interface MatrixAssociationEvidence {
  ruleId: string;
  skuColumnIndex: number;
  skuColumnRole: ColumnSemanticRole | 'unknown_fallback';
  familyAnchorId: string;
  familyAnchorRowId: string;
  ratingCellIds: string[];
  guardsEvaluated: string[];
  provenance: MatrixProvenance;
}

export interface MatrixAcceptedAssociation {
  associationId: string;
  rowId: string;
  explicitSku: string;
  columnModifier: string | null;
  rowRatings: Record<string, string>;
  familyAnchor: MatrixFamilyAnchor;
  rawCells: MatrixInputCell[];
  rawText: string;
  breakingCapacity?: BreakingCapacityGroupEvidence | null;
  evidence: MatrixAssociationEvidence;
  provenance: MatrixProvenance;
}

export interface MatrixProvisionalRecord {
  provisionalId: string;
  rowId: string;
  explicitSku: null;
  provisionalStatus: 'SKU_LESS_MATRIX_ROW';
  rowRatings: Record<string, string>;
  familyAnchor: MatrixFamilyAnchor | null;
  rawCells: MatrixInputCell[];
  rawText: string;
  reasonCode: MatrixUnresolvedReason;
  details: string;
  provenance: MatrixProvenance;
}

export interface MatrixRejectedRecord {
  rowId: string;
  structuralRole: MatrixRowStructuralRole;
  reasonCode: MatrixRejectionReason;
  details: string;
  rawText: string;
  rawCells: MatrixInputCell[];
  provenance: MatrixProvenance;
}

export interface MatrixUnresolvedRecord {
  rowId: string;
  reasonCode: MatrixUnresolvedReason;
  details: string;
  candidateAnchorIds: string[];
  rawText: string;
  rawCells: MatrixInputCell[];
  provenance: MatrixProvenance;
}

export interface MatrixResolverOutput {
  tableId: string;
  familyAnchors: MatrixFamilyAnchor[];
  acceptedAssociations: MatrixAcceptedAssociation[];
  provisionalRecords: MatrixProvisionalRecord[];
  rejectedRecords: MatrixRejectedRecord[];
  unresolvedRecords: MatrixUnresolvedRecord[];
  sectionContext?: MatrixSectionContext | null;
  metrics: {
    totalInputRows: number;
    acceptedCount: number;
    provisionalCount: number;
    rejectedCount: number;
    unresolvedCount: number;
  };
}

const COLUMN_HEADER_ONLY_PATTERN =
  /^(?:Rating|Amps|In\s*\(A\)|Catalog\s+Number|Catalogue\s+Number|Cat\.?\s*Nos?\.?|Description|3P\s*3t|1P\s*1t|2P\s*2t|3P|4P|3-pole|4-pole|\+|\=|\||\s)+$/i;

const FOOTNOTE_OR_BULLET_PATTERN =
  /^(?:[•\-\*†‡#]|(?:\(\s*(?:\*|\d+|[a-z])\s*\))|\[\s*(?:\*|\d+|[a-z])\s*\]|\b(?:note|notes|nb|important|caution|warning|notice|pictures\s+are\s+for\s+reference)\b)\s*:?/i;

const DASH_PLACEHOLDER_PATTERN = /^(?:--|—|-)$/;

const KA_GROUP_HEADING_PATTERN = /^(\d+(?:\.\d+)?)\s*kA$/i;

const LEGRAND_NUMERIC_SKU_PATTERN = /^(?:\d{3}\s\d{2,3}|\d\s\d{3}\s\d{2})$/;

const NON_SKU_STANDARDS_PATTERN = /^(?:NFPA\d*(?:-?[a-z]+)?|UL\d*(?:-\d+)*|CSA|IEC\d*(?:-\d+)*|ANSI|DIN\d*|EN\d{4,}(?:-\d+)*)$/i;
const NON_SKU_ILLUSTRATION_PATTERN = /^(?:C?DB|CPB|PB)\d+[a-z0-9.]*$/i;
const NON_SKU_FRAME_LABEL_PATTERN = /^(?:XT\d+[A-Z]?-D|((?:\d[A-Z]{1,3}|[A-Z]{2,4}))\d+[A-Z]?\s*[-–…]\s*\1\d+[A-Z]?)$/i;
const NON_SKU_UNIT_PATTERN = /^\d+(?:\.\d+)?(?:-(?:in|mm)|VDC|VAC|V|VA|A|kA|Hz|W|kW)$/i;
const NON_SKU_TRIP_UNIT_PATTERN = /^TM\d{3}$/i;
const NON_SKU_ORDINAL_OR_PROSE_PATTERN = /^(?:\d+(?:st|nd|rd|th)|\d+-(?:digit|digits|inch|inches|pole|poles|pin|pins|wire|wires|foot|feet|ft|mm|cm|in|amp|amps|volt|volts|watt|watts|way|pack)|[A-Z]-\d{1,3})$/i;

function isCompactSkuInVerifiedColumn(token: string): boolean {
  const trimmed = token.trim();
  if (trimmed.length < 8 || trimmed.length > 35) return false;
  if (!/^[A-Z0-9]+$/.test(trimmed)) return false;
  if (EXCLUDED_SKU_TOKENS.has(trimmed.toUpperCase())) return false;
  const digitCount = (trimmed.match(/\d/g) || []).length;
  const letterCount = (trimmed.match(/[A-Z]/g) || []).length;
  return (digitCount >= 1 && letterCount >= 4) || /^KXT[A-Z]{4,15}$/.test(trimmed);
}

const FOOTNOTE_MARKED_SKU_PATTERN = /^([^\s*]+)\*$/;

export function isValidCommercialMatrixSku(token: string, inVerifiedSkuColumn = false): boolean {
  const trimmed = token.trim();
  if (!trimmed) return false;
  if (NON_SKU_STANDARDS_PATTERN.test(trimmed)) return false;
  if (NON_SKU_ILLUSTRATION_PATTERN.test(trimmed)) return false;
  if (NON_SKU_FRAME_LABEL_PATTERN.test(trimmed)) return false;
  if (NON_SKU_UNIT_PATTERN.test(trimmed)) return false;
  if (NON_SKU_TRIP_UNIT_PATTERN.test(trimmed)) return false;
  if (NON_SKU_ORDINAL_OR_PROSE_PATTERN.test(trimmed)) return false;

  if (inVerifiedSkuColumn) {
    const fnMatch = FOOTNOTE_MARKED_SKU_PATTERN.exec(trimmed);
    if (fnMatch) {
      const base = fnMatch[1]!;
      if (!/[A-Za-z0-9]$/.test(base) || base.includes('*')) return false;
      if (
        NON_SKU_STANDARDS_PATTERN.test(base) ||
        NON_SKU_ILLUSTRATION_PATTERN.test(base) ||
        NON_SKU_FRAME_LABEL_PATTERN.test(base) ||
        NON_SKU_UNIT_PATTERN.test(base) ||
        NON_SKU_TRIP_UNIT_PATTERN.test(base) ||
        NON_SKU_ORDINAL_OR_PROSE_PATTERN.test(base)
      ) {
        return false;
      }
      return isStrongPartNumberToken(base);
    }
  }

  return (
    isStrongPartNumberToken(trimmed) ||
    LEGRAND_NUMERIC_SKU_PATTERN.test(trimmed) ||
    (inVerifiedSkuColumn && isCompactSkuInVerifiedColumn(trimmed))
  );
}

function buildProvenance(
  row: MatrixInputRow,
  tableId: string,
  page: number,
  tableIndex: number
): MatrixProvenance {
  const cellIds = row.cells
    .filter((c) => c.text.trim().length > 0)
    .map((c) => c.cellId ?? `${row.rowId}-C${c.columnIndex}`);
  const itemIndices = row.cells.flatMap((c) => c.itemIndices ?? []);
  return {
    page,
    tableIndex,
    tableId,
    sectionId: row.sectionId ?? 'MISSING_SECTION',
    rowIndex: row.rowIndex,
    rowId: row.rowId,
    cellIds,
    itemIndices,
  };
}

function classifyStructuralRole(
  row: MatrixInputRow,
  firstHeaderRowIndex: number | null,
  nextRow: MatrixInputRow | undefined
): MatrixRowStructuralRole {
  if (row.isCaptionCandidate) return 'CAPTION';
  const trimmed = row.rawText.trim();
  if (!trimmed) return 'UNKNOWN';

  if (
    row.isHeaderCandidate ||
    row.role === 'table_header' ||
    row.role === 'section_heading' ||
    row.role === 'banner'
  ) {
    return 'HEADER';
  }

  if (row.role === 'footnote' || FOOTNOTE_OR_BULLET_PATTERN.test(trimmed)) {
    return 'BULLET_OR_FOOTNOTE';
  }

  // Pre-header picture-caption row (non-header row appearing before the primary column header,
  // or row 0 immediately followed by "Pictures are for reference only")
  if (
    (firstHeaderRowIndex !== null && row.rowIndex < firstHeaderRowIndex && row.role === 'unknown') ||
    (row.rowIndex === 0 && nextRow && /pictures\s+are\s+for\s+reference/i.test(nextRow.rawText))
  ) {
    return 'CAPTION';
  }

  if (row.role === 'data' || row.role === 'product_row') {
    return 'PRODUCT_CANDIDATE';
  }

  // Unknown role with dash placeholder or numeric ratings may be a SKU-less matrix row candidate
  const hasDash = row.cells.some((c) => DASH_PLACEHOLDER_PATTERN.test(c.text.trim()));
  const hasNumeric = row.cells.some((c) => /^\d+(?:\.\d+)?(?:\s*[A-Za-z]+)?$/.test(c.text.trim()));
  if (hasDash && hasNumeric) {
    return 'PRODUCT_CANDIDATE';
  }

  return 'UNKNOWN';
}

const GENERIC_NON_DESCRIPTIVE_TITLE_PATTERN =
  /^(?:type|model|series|order|ordering|reference(?:\s*\(s\))?|references|ref|cat\.?\s*nos?\.?|notes?|items?|products?|general|specifications?|characteristics?|selection|table)$/i;

const MARKETING_OR_PROSE_BANNER_PATTERN =
  /\b(?:new\s+solution|offering|suitable\s+for|competitive\s+costs|for\s+more\s+information|visit\s+our|see\s+page|premium\s+market\s+segment)\b/i;

function isValidFamilyAnchorText(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (!trimmed) return false;
  if (COLUMN_HEADER_ONLY_PATTERN.test(trimmed)) return false;
  if (/^(?:\+|\=|\s|\|)+$/.test(trimmed)) return false;
  if (FOOTNOTE_OR_BULLET_PATTERN.test(trimmed)) return false;
  return true;
}

function isValidDescriptiveTableTitle(titleText: string): boolean {
  const trimmed = titleText.trim();
  if (!isValidFamilyAnchorText(trimmed)) return false;
  if (!/[A-Za-z]{2,}/.test(trimmed)) return false;
  if (NON_SKU_UNIT_PATTERN.test(trimmed)) return false;
  if (/^\d+(?:\.\d+)?(?:\s*[A-Za-z]{1,4})?$/.test(trimmed)) return false;
  if (GENERIC_NON_DESCRIPTIVE_TITLE_PATTERN.test(trimmed)) return false;
  if (isValidCommercialMatrixSku(trimmed, true)) return false;
  return true;
}

function resolveSectionSkuColumns(
  sectionRows: MatrixInputRow[],
  columnClassifications: ColumnClassification[]
): Map<number, ColumnSemanticRole | 'unknown_fallback'> {
  const result = new Map<number, ColumnSemanticRole | 'unknown_fallback'>();
  const explicitSkuCols = columnClassifications.filter((c) => c.role === 'sku');

  for (const c of explicitSkuCols) {
    result.set(c.columnIndex, 'sku');
  }

  // Also scan unknown columns:
  // - If explicit SKU columns already exist, only promote split wide-SKU columns (majority colSpan > 1)
  // - If no explicit SKU columns exist, promote any high-density single-SKU unknown column
  const dataRows = sectionRows.filter((r) => r.role === 'data' || r.role === 'product_row');
  const maxMedianTokens = explicitSkuCols.length > 0 ? 1 : 2;
  for (const col of columnClassifications) {
    if (col.role !== 'unknown') continue;

    const populatedTexts: string[] = [];
    let wideSpanCount = 0;
    for (const r of dataRows) {
      const cell = r.cells.find((c) => c.columnIndex === col.columnIndex);
      if (cell && cell.text.trim().length > 0) {
        populatedTexts.push(cell.text.trim());
        if ((cell.colSpan ?? 1) > 1) wideSpanCount++;
      }
    }

    if (populatedTexts.length < 5) continue;
    if (explicitSkuCols.length > 0 && wideSpanCount / populatedTexts.length < 0.8) continue;

    const tokenCounts = populatedTexts.map((t) => t.split(/\s+/).filter(Boolean).length);
    tokenCounts.sort((a, b) => a - b);
    const medianTokens = tokenCounts[Math.floor(tokenCounts.length / 2)] ?? 99;
    if (medianTokens > maxMedianTokens) continue;

    const singleSkuCount = populatedTexts.filter((t) => {
      const tokens = t.split(/\s+/).filter(Boolean);
      return tokens.length === 1 && isValidCommercialMatrixSku(tokens[0]!);
    }).length;

    const singleSkuRatio = singleSkuCount / populatedTexts.length;
    if (singleSkuRatio >= 0.8) {
      result.set(col.columnIndex, 'unknown_fallback');
    }
  }

  return result;
}

function extractRowRatings(
  row: MatrixInputRow,
  columnClassifications: ColumnClassification[],
  skuCols: Map<number, ColumnSemanticRole | 'unknown_fallback'>
): { ratings: Record<string, string>; ratingCellIds: string[] } {
  const ratings: Record<string, string> = {};
  const ratingCellIds: string[] = [];

  for (const cell of row.cells) {
    const val = cell.text.trim();
    if (!val || DASH_PLACEHOLDER_PATTERN.test(val)) continue;
    if (skuCols.has(cell.columnIndex)) continue;

    const colClass = columnClassifications.find((c) => c.columnIndex === cell.columnIndex);
    if (colClass?.role === 'illustration') continue;

    const key = colClass?.attributeKey ?? (colClass?.headerText?.trim() || `col_${cell.columnIndex}`);
    if (colClass?.role === 'specification' || /^\d+(?:\.\d+)?(?:\s*(?:A|kA|V|VAC|VDC|kV|W|Hz|P))?$/i.test(val)) {
      ratings[key] = val;
      ratingCellIds.push(cell.cellId ?? `${row.rowId}-C${cell.columnIndex}`);
    }
  }

  return { ratings, ratingCellIds };
}

/**
 * Module B: MatrixVariantResolver (Isolated)
 *
 * Deterministically resolves explicit-SKU and SKU-less provisional variants
 * within matrix-style catalogue tables. Never fabricates SKUs, never crosses
 * table/section boundaries, and never invokes Module A.
 */
export function resolveMatrixVariants(input: MatrixResolverInput): MatrixResolverOutput {
  const sortedRows = [...input.rows].sort((a, b) => a.rowIndex - b.rowIndex);
  const familyAnchors: MatrixFamilyAnchor[] = [];
  const acceptedAssociations: MatrixAcceptedAssociation[] = [];
  const provisionalRecords: MatrixProvisionalRecord[] = [];
  const rejectedRecords: MatrixRejectedRecord[] = [];
  const unresolvedRecords: MatrixUnresolvedRecord[] = [];

  // Identify first header row index for caption detection
  const firstHeaderRow = sortedRows.find(
    (r) => r.isHeaderCandidate || r.role === 'table_header'
  );
  const firstHeaderRowIndex = firstHeaderRow ? firstHeaderRow.rowIndex : null;

  // Group rows by sectionId (preserving missing-section rows separately so they fail closed)
  const rowsBySection = new Map<string, MatrixInputRow[]>();
  for (const r of sortedRows) {
    if (!r.tableId || r.tableId !== input.tableId || !r.sectionId) {
      const prov = buildProvenance(r, input.tableId, input.page, input.tableIndex);
      unresolvedRecords.push({
        rowId: r.rowId,
        reasonCode: !r.tableId || !r.sectionId ? 'MISSING_BOUNDARY_INFO' : 'CROSS_TABLE_BOUNDARY',
        details: !r.tableId || !r.sectionId
          ? 'Row is missing tableId or sectionId; failing closed.'
          : `Row tableId "${r.tableId}" does not match input tableId "${input.tableId}".`,
        candidateAnchorIds: [],
        rawText: r.rawText,
        rawCells: r.cells,
        provenance: prov,
      });
      continue;
    }

    const list = rowsBySection.get(r.sectionId) ?? [];
    list.push(r);
    rowsBySection.set(r.sectionId, list);
  }

  let assocSeq = 0;
  let provSeq = 0;
  let anchorSeq = 0;

  const parseSectionNumber = (sid: string): number | null => {
    const m = sid.match(/(?:^|-)S(\d+)$/);
    return m ? Number(m[1]) : null;
  };

  let prevSectionAnchor: MatrixFamilyAnchor | null = null;
  let prevSectionHadConflict = false;
  let prevSectionExplicitSkuCols = new Set<number>();
  let prevSectionNumber: number | null = null;
  let prevSectionTableId: string | null = null;

  const incomingCtx = input.inheritedSectionContext;
  if (
    incomingCtx &&
    incomingCtx.tableId === input.tableId &&
    !incomingCtx.hadConflict &&
    incomingCtx.familyAnchor &&
    incomingCtx.familyAnchor.rowId &&
    isValidFamilyAnchorText(incomingCtx.familyAnchor.rawText) &&
    Array.isArray(incomingCtx.explicitSkuColumnIndices) &&
    incomingCtx.explicitSkuColumnIndices.length > 0
  ) {
    prevSectionAnchor = incomingCtx.familyAnchor;
    prevSectionHadConflict = false;
    prevSectionExplicitSkuCols = new Set(incomingCtx.explicitSkuColumnIndices);
    prevSectionNumber = parseSectionNumber(incomingCtx.sectionId);
    prevSectionTableId = incomingCtx.tableId;
  }

  let exportedSectionContext: MatrixSectionContext | null = null;

  for (const [sectionId, sectionRows] of rowsBySection.entries()) {
    const skuCols = resolveSectionSkuColumns(sectionRows, input.columnClassifications);
    const hasExplicitSkuCols =
      input.columnClassifications.some((c) => c.role === 'sku') && skuCols.size > 0;
    const currentExplicitSkuCols = new Set<number>();
    for (const [colIdx, colRole] of skuCols.entries()) {
      if (colRole === 'sku') currentExplicitSkuCols.add(colIdx);
    }

    const currentSectionNumber = parseSectionNumber(sectionId);
    const isConsecutiveSameTable =
      prevSectionTableId === input.tableId &&
      (prevSectionNumber === null ||
        currentSectionNumber === null ||
        currentSectionNumber === prevSectionNumber + 1);
    const isSkuColSubset =
      hasExplicitSkuCols &&
      currentExplicitSkuCols.size > 0 &&
      Array.from(skuCols.keys()).every((c) => prevSectionExplicitSkuCols.has(c));

    let startsWithRepeatedHeader = false;
    let hasDisqualifyingBoundaryRow = false;
    for (let k = 0; k < sectionRows.length; k++) {
      const r = sectionRows[k]!;
      const sr = classifyStructuralRole(r, firstHeaderRowIndex, sectionRows[k + 1]);
      if (sr === 'PRODUCT_CANDIDATE') break;
      if (r.role === 'section_heading' || r.role === 'banner') {
        hasDisqualifyingBoundaryRow = true;
        break;
      }
      if (!startsWithRepeatedHeader && r.rawText.trim().length > 0) {
        if (r.role === 'table_header' && !r.isHeaderCandidate) {
          startsWithRepeatedHeader = true;
        } else {
          break;
        }
      }
    }

    const canInheritAnchor: boolean =
      prevSectionAnchor !== null &&
      !prevSectionHadConflict &&
      isConsecutiveSameTable &&
      startsWithRepeatedHeader &&
      !hasDisqualifyingBoundaryRow &&
      isSkuColSubset;

    let activeAnchor: MatrixFamilyAnchor | null = canInheritAnchor ? prevSectionAnchor : null;
    let lastAnchorOrigin: 'independent' | 'inherited' | null = canInheritAnchor ? 'inherited' : null;
    const inheritedBreakingCapacity: BreakingCapacityGroupEvidence | null =
      canInheritAnchor && incomingCtx?.trailingGroupHeading && prevSectionTableId === input.tableId
        ? incomingCtx.trailingGroupHeading
        : null;
    const groupBreakingCapacityBySkuCol = new Map<number, BreakingCapacityGroupEvidence>();
    const ambiguousBreakingCapacityCols = new Set<number>();
    let trailingGroupHeading: BreakingCapacityGroupEvidence | null = null;
    const sectionAnchors: MatrixFamilyAnchor[] = [];
    let conflictingAnchorsInSection = false;
    let sawProductCandidateInSection = false;

    // Bounded preceding-table family banner fallback (e.g. P73-T0 -> P73-T1):
    // Activated only lazily at the first PRODUCT_CANDIDATE if the section has no in-table family anchor.
    const rawPreBanner = input.precedingTableBanner;
    const validPreBannerText =
      rawPreBanner &&
      rawPreBanner.page === input.page &&
      rawPreBanner.sourceTableId &&
      rawPreBanner.sourceTableId !== input.tableId &&
      rawPreBanner.text.trim().length > 0 &&
      isValidFamilyAnchorText(rawPreBanner.text) &&
      isValidDescriptiveTableTitle(rawPreBanner.text) &&
      !MARKETING_OR_PROSE_BANNER_PATTERN.test(rawPreBanner.text)
        ? rawPreBanner.text.trim()
        : null;

    for (let rIdx = 0; rIdx < sectionRows.length; rIdx++) {
      const row = sectionRows[rIdx]!;
      const nextRow = rIdx + 1 < sectionRows.length ? sectionRows[rIdx + 1] : undefined;
      const prov = buildProvenance(row, input.tableId, input.page, input.tableIndex);
      const structuralRole = classifyStructuralRole(row, firstHeaderRowIndex, nextRow);

      if (structuralRole === 'CAPTION') {
        rejectedRecords.push({
          rowId: row.rowId,
          structuralRole,
          reasonCode: 'STRUCTURAL_FILTER_CAPTION',
          details: 'Excluded pre-header caption row.',
          rawText: row.rawText,
          rawCells: row.cells,
          provenance: prov,
        });
        continue;
      }

      if (structuralRole === 'BULLET_OR_FOOTNOTE') {
        rejectedRecords.push({
          rowId: row.rowId,
          structuralRole,
          reasonCode: 'STRUCTURAL_FILTER_BULLET_OR_FOOTNOTE',
          details: 'Excluded bullet note or footnote row.',
          rawText: row.rawText,
          rawCells: row.cells,
          provenance: prov,
        });
        continue;
      }

      if (structuralRole === 'HEADER') {
        const uniqueNonEmptyCells = Array.from(
          new Set(row.cells.map((c) => c.text.trim()).filter(Boolean))
        );
        const isSingleSpanningBanner = uniqueNonEmptyCells.length === 1 && uniqueNonEmptyCells[0]!.split(/\s+/).length >= 2;
        const isPrecedingColumnHeader =
          nextRow !== undefined && (nextRow.role === 'table_header' || Boolean(nextRow.isHeaderCandidate));
        const isDescriptiveTableTitle =
          hasExplicitSkuCols &&
          row.role === 'table_header' &&
          uniqueNonEmptyCells.length === 1 &&
          isPrecedingColumnHeader &&
          isValidDescriptiveTableTitle(uniqueNonEmptyCells[0]!);
        const descriptiveHeaderCells = uniqueNonEmptyCells.filter(
          (t) =>
            !COLUMN_HEADER_ONLY_PATTERN.test(t) &&
            !GENERIC_NON_DESCRIPTIVE_TITLE_PATTERN.test(t) &&
            !/^pack$/i.test(t) &&
            isValidDescriptiveTableTitle(t) &&
            t.split(/\s+/).length >= 2,
        );
        const hasDescriptiveTitleInMixedHeader =
          hasExplicitSkuCols &&
          row.role === 'table_header' &&
          descriptiveHeaderCells.length === 1 &&
          uniqueNonEmptyCells.every(
            (t) =>
              t === descriptiveHeaderCells[0] ||
              COLUMN_HEADER_ONLY_PATTERN.test(t) ||
              GENERIC_NON_DESCRIPTIVE_TITLE_PATTERN.test(t) ||
              /^pack$/i.test(t),
          );
        const canBeFamilyAnchor =
          (row.role !== 'table_header' ||
            isSingleSpanningBanner ||
            isDescriptiveTableTitle ||
            hasDescriptiveTitleInMixedHeader) &&
          isValidFamilyAnchorText(row.rawText);
        if (canBeFamilyAnchor) {
          // Detect conflicting simultaneous non-sequential family declarations on same row
          if (uniqueNonEmptyCells.length >= 2 && uniqueNonEmptyCells.every((t) => /\b(?:EasyPact|3VA\d+|Tmax|XT\d+)\b/i.test(t))) {
            conflictingAnchorsInSection = true;
          } else {
            conflictingAnchorsInSection = false;
          }

          anchorSeq++;
          const anchor: MatrixFamilyAnchor = {
            anchorId: `${input.tableId}-${sectionId}-FA${anchorSeq}`,
            tableId: input.tableId,
            sectionId,
            rowId: row.rowId,
            seriesText: hasDescriptiveTitleInMixedHeader
              ? descriptiveHeaderCells[0]!
              : uniqueNonEmptyCells.join(' | '),
            rawText: row.rawText,
            provenance: prov,
          };
          activeAnchor = anchor;
          lastAnchorOrigin = 'independent';
          sectionAnchors.push(anchor);
          familyAnchors.push(anchor);
        }

        if (!sawProductCandidateInSection) {
          const kaCells = row.cells
            .filter((c) => KA_GROUP_HEADING_PATTERN.test(c.text.trim()))
            .sort((a, b) => a.columnIndex - b.columnIndex);
          if (kaCells.length >= 2) {
            for (const skuCol of skuCols.keys()) {
              let matchedGroup: BreakingCapacityGroupEvidence | null = null;
              let matchCount = 0;
              for (let j = 0; j < kaCells.length; j++) {
                const g = kaCells[j]!;
                const bandStart = j === 0 ? 0 : g.columnIndex;
                const bandEnd = j + 1 < kaCells.length ? kaCells[j + 1]!.columnIndex : Number.MAX_SAFE_INTEGER;
                if (skuCol >= bandStart && skuCol < bandEnd) {
                  matchCount++;
                  matchedGroup = {
                    rawText: g.text.trim(),
                    sourceRowId: row.rowId,
                    sourceCellId: g.cellId ?? `${row.rowId}-C${g.columnIndex}`,
                  };
                }
              }
              if (matchCount === 1 && matchedGroup) {
                const existing = groupBreakingCapacityBySkuCol.get(skuCol);
                if (existing && existing.rawText !== matchedGroup.rawText) {
                  ambiguousBreakingCapacityCols.add(skuCol);
                  groupBreakingCapacityBySkuCol.delete(skuCol);
                } else if (!ambiguousBreakingCapacityCols.has(skuCol)) {
                  groupBreakingCapacityBySkuCol.set(skuCol, matchedGroup);
                }
              } else if (matchCount > 1) {
                ambiguousBreakingCapacityCols.add(skuCol);
                groupBreakingCapacityBySkuCol.delete(skuCol);
              }
            }
          }
        }

        rejectedRecords.push({
          rowId: row.rowId,
          structuralRole,
          reasonCode: 'STRUCTURAL_FILTER_HEADER',
          details: 'Excluded header/banner/section-heading row from product emission.',
          rawText: row.rawText,
          rawCells: row.cells,
          provenance: prov,
        });
        continue;
      }

      if (structuralRole === 'UNKNOWN') {
        const nonEmptyCells = row.cells.map((c) => c.text.trim()).filter(Boolean);
        const singleCellText = nonEmptyCells.length === 1 ? nonEmptyCells[0]! : '';
        const isPrecedingHeader =
          nextRow !== undefined && (nextRow.role === 'table_header' || Boolean(nextRow.isHeaderCandidate));
        const wordCount = singleCellText ? singleCellText.split(/\s+/).length : 0;
        const isConciseHeading =
          singleCellText.length > 0 &&
          singleCellText.length <= 60 &&
          wordCount <= 6 &&
          !/[.!?]$/.test(singleCellText) &&
          !MARKETING_OR_PROSE_BANNER_PATTERN.test(singleCellText);

        if (
          !sawProductCandidateInSection &&
          hasExplicitSkuCols &&
          nonEmptyCells.length === 1 &&
          isPrecedingHeader &&
          isConciseHeading &&
          isValidDescriptiveTableTitle(singleCellText)
        ) {
          conflictingAnchorsInSection = false;
          anchorSeq++;
          const anchor: MatrixFamilyAnchor = {
            anchorId: `${input.tableId}-${sectionId}-FA${anchorSeq}`,
            tableId: input.tableId,
            sectionId,
            rowId: row.rowId,
            seriesText: singleCellText,
            rawText: row.rawText,
            provenance: prov,
          };
          activeAnchor = anchor;
          lastAnchorOrigin = 'independent';
          sectionAnchors.push(anchor);
          familyAnchors.push(anchor);
          rejectedRecords.push({
            rowId: row.rowId,
            structuralRole: 'HEADER',
            reasonCode: 'STRUCTURAL_FILTER_HEADER',
            details: 'Promoted leading single-cell descriptive heading to MatrixFamilyAnchor.',
            rawText: row.rawText,
            rawCells: row.cells,
            provenance: prov,
          });
          continue;
        }

        if (sawProductCandidateInSection && nonEmptyCells.length === 1 && KA_GROUP_HEADING_PATTERN.test(singleCellText)) {
          const kaCell = row.cells.find((c) => c.text.trim().length > 0)!;
          trailingGroupHeading = {
            rawText: singleCellText,
            sourceRowId: row.rowId,
            sourceCellId: kaCell.cellId ?? `${row.rowId}-C${kaCell.columnIndex}`,
          };
        }

        unresolvedRecords.push({
          rowId: row.rowId,
          reasonCode: 'UNCERTAIN_ROW_CLASSIFICATION',
          details: 'Row structural role is uncertain; preserved as unresolved.',
          candidateAnchorIds: activeAnchor ? [activeAnchor.anchorId] : [],
          rawText: row.rawText,
          rawCells: row.cells,
          provenance: prov,
        });
        continue;
      }

      // PRODUCT_CANDIDATE processing
      sawProductCandidateInSection = true;
      trailingGroupHeading = null;
      if (conflictingAnchorsInSection) {
        unresolvedRecords.push({
          rowId: row.rowId,
          reasonCode: 'AMBIGUOUS_PARENT',
          details: 'Conflicting family declarations in section; failing closed.',
          candidateAnchorIds: sectionAnchors.map((a) => a.anchorId),
          rawText: row.rawText,
          rawCells: row.cells,
          provenance: prov,
        });
        continue;
      }

      if (!activeAnchor && validPreBannerText && rawPreBanner) {
        anchorSeq++;
        const srcRowIdx = Math.max(0, rawPreBanner.row - 1);
        const srcRowId = `${rawPreBanner.sourceTableId}-R${srcRowIdx}`;
        const anchor: MatrixFamilyAnchor = {
          anchorId: `${input.tableId}-${sectionId}-FA${anchorSeq}`,
          tableId: input.tableId,
          sectionId,
          rowId: srcRowId,
          seriesText: validPreBannerText,
          rawText: validPreBannerText,
          provenance: {
            page: rawPreBanner.page,
            tableIndex: input.tableIndex,
            tableId: rawPreBanner.sourceTableId,
            sectionId,
            rowIndex: srcRowIdx,
            rowId: srcRowId,
            cellIds: [],
            itemIndices: [],
          },
        };
        activeAnchor = anchor;
        lastAnchorOrigin = 'inherited';
        sectionAnchors.push(anchor);
        familyAnchors.push(anchor);
      }

      if (!activeAnchor) {
        unresolvedRecords.push({
          rowId: row.rowId,
          reasonCode: 'MISSING_IN_TABLE_FAMILY_ANCHOR',
          details: 'No valid in-table MatrixFamilyAnchor precedes this row in section.',
          candidateAnchorIds: [],
          rawText: row.rawText,
          rawCells: row.cells,
          provenance: prov,
        });
        continue;
      }

      if (skuCols.size === 0) {
        unresolvedRecords.push({
          rowId: row.rowId,
          reasonCode: 'NO_VALID_SKU_COLUMN',
          details: 'No explicit SKU column or qualifying unknown-column fallback in section.',
          candidateAnchorIds: [activeAnchor.anchorId],
          rawText: row.rawText,
          rawCells: row.cells,
          provenance: prov,
        });
        continue;
      }

      const { ratings, ratingCellIds } = extractRowRatings(row, input.columnClassifications, skuCols);

      // Extract valid SKUs strictly from eligible skuCols
      const extractedSkus: Array<{
        sku: string;
        colIndex: number;
        colRole: ColumnSemanticRole | 'unknown_fallback';
        colModifier: string | null;
      }> = [];
      const seenSkusInRow = new Set<string>();
      let sawDashPlaceholderInSkuCol = false;

      for (const cell of row.cells) {
        const colRole = skuCols.get(cell.columnIndex);
        if (!colRole) continue;
        const cellText = cell.text.trim();
        if (!cellText) continue;

        if (DASH_PLACEHOLDER_PATTERN.test(cellText)) {
          sawDashPlaceholderInSkuCol = true;
          continue;
        }

        const tokens = cellText.split(/\s+/).filter(Boolean);
        // Handle space-separated 6-digit Legrand numeric SKU if whole cell matches
        if (LEGRAND_NUMERIC_SKU_PATTERN.test(cellText) && !seenSkusInRow.has(cellText)) {
          seenSkusInRow.add(cellText);
          const colClass = input.columnClassifications.find((c) => c.columnIndex === cell.columnIndex);
          extractedSkus.push({
            sku: cellText,
            colIndex: cell.columnIndex,
            colRole,
            colModifier: colClass?.headerText?.trim() || null,
          });
          continue;
        }

        for (const tk of tokens) {
          if (isValidCommercialMatrixSku(tk, colRole === 'sku') && !seenSkusInRow.has(tk)) {
            seenSkusInRow.add(tk);
            const colClass = input.columnClassifications.find((c) => c.columnIndex === cell.columnIndex);
            extractedSkus.push({
              sku: tk,
              colIndex: cell.columnIndex,
              colRole,
              colModifier: colClass?.headerText?.trim() || null,
            });
          }
        }
      }

      if (extractedSkus.length > 0) {
        for (const item of extractedSkus) {
          assocSeq++;
          const bcGroup = !ambiguousBreakingCapacityCols.has(item.colIndex)
            ? (groupBreakingCapacityBySkuCol.get(item.colIndex) ?? inheritedBreakingCapacity)
            : null;
          const itemRatings =
            bcGroup && !ratings['breaking_capacity']
              ? { ...ratings, breaking_capacity: bcGroup.rawText }
              : ratings;
          const itemRatingCellIds =
            bcGroup && !ratings['breaking_capacity']
              ? [...ratingCellIds, bcGroup.sourceCellId]
              : ratingCellIds;

          acceptedAssociations.push({
            associationId: `${input.tableId}-MA${assocSeq}`,
            rowId: row.rowId,
            explicitSku: item.sku,
            columnModifier: item.colModifier,
            rowRatings: itemRatings,
            familyAnchor: activeAnchor,
            rawCells: row.cells,
            rawText: row.rawText,
            breakingCapacity: bcGroup,
            evidence: {
              ruleId: extractedSkus.length > 1 ? 'MATRIX_MULTI_SKU_ROW_V1' : 'MATRIX_FAMILY_VARIANT_V1',
              skuColumnIndex: item.colIndex,
              skuColumnRole: item.colRole,
              familyAnchorId: activeAnchor.anchorId,
              familyAnchorRowId: activeAnchor.rowId,
              ratingCellIds: itemRatingCellIds,
              guardsEvaluated: [
                'BOUNDARY_ISOLATION',
                'STRUCTURAL_ROW_FILTER',
                'SKU_COLUMN_ISOLATION',
                'FAMILY_ANCHOR_REQUIRED',
                'NO_SKU_FABRICATION',
              ],
              provenance: prov,
            },
            provenance: prov,
          });
        }
      } else if (sawDashPlaceholderInSkuCol && Object.keys(ratings).length > 0) {
        provSeq++;
        provisionalRecords.push({
          provisionalId: `${input.tableId}-PROV${provSeq}`,
          rowId: row.rowId,
          explicitSku: null,
          provisionalStatus: 'SKU_LESS_MATRIX_ROW',
          rowRatings: ratings,
          familyAnchor: activeAnchor,
          rawCells: row.cells,
          rawText: row.rawText,
          reasonCode: 'SKU_LESS_MATRIX_ROW',
          details: 'Rating row has dash placeholder in SKU column; emitted as provisional without SKU fabrication.',
          provenance: prov,
        });
      } else {
        unresolvedRecords.push({
          rowId: row.rowId,
          reasonCode: 'NO_VALID_SKU_IN_SKU_COLUMN',
          details: 'Product candidate lacks a valid commercial SKU in eligible SKU column(s).',
          candidateAnchorIds: [activeAnchor.anchorId],
          rawText: row.rawText,
          rawCells: row.cells,
          provenance: prov,
        });
      }
    }

    prevSectionAnchor = activeAnchor;
    prevSectionHadConflict = conflictingAnchorsInSection;
    prevSectionExplicitSkuCols = currentExplicitSkuCols;
    prevSectionNumber = currentSectionNumber;
    prevSectionTableId = input.tableId;

    exportedSectionContext =
      activeAnchor !== null &&
      !conflictingAnchorsInSection &&
      currentExplicitSkuCols.size > 0 &&
      lastAnchorOrigin !== null
        ? {
            tableId: input.tableId,
            sectionId,
            familyAnchor: activeAnchor,
            hadConflict: false,
            explicitSkuColumnIndices: Array.from(currentExplicitSkuCols),
            anchorOrigin: lastAnchorOrigin,
            trailingGroupHeading,
          }
        : null;
  }

  return {
    tableId: input.tableId,
    familyAnchors,
    acceptedAssociations,
    provisionalRecords,
    rejectedRecords,
    unresolvedRecords,
    sectionContext: exportedSectionContext,
    metrics: {
      totalInputRows: sortedRows.length,
      acceptedCount: acceptedAssociations.length,
      provisionalCount: provisionalRecords.length,
      rejectedCount: rejectedRecords.length,
      unresolvedCount: unresolvedRecords.length,
    },
  };
}
