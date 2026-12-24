import {
  isStrongPartNumberToken,
  type ColumnClassification,
  type ColumnSemanticRole,
} from './pdf-table-classifier.js';
import type { TableRowType } from './pdf-table-sections.js';
import type { TableColumnBoundary } from './pdf-tables-geometry.js';

/**
 * Input cell representation for LinearContinuationAssembler.
 * Preserves raw source text and geometric bounds losslessly.
 */
export interface LinearInputCell {
  columnIndex: number;
  cellId?: string;
  text: string;
  bbox?: [number, number, number, number] | null;
  colSpan?: number;
  itemIndices?: number[];
}

/**
 * Input physical row representation for LinearContinuationAssembler.
 */
export interface LinearInputRow {
  rowId: string;
  rowIndex: number;
  tableId: string | null | undefined;
  sectionId: string | null | undefined;
  role: TableRowType | 'product_row';
  isHeaderCandidate?: boolean;
  rawText: string;
  bbox?: [number, number, number, number] | null;
  top?: number;
  bottom?: number;
  cells: LinearInputCell[];
  provenanceLocator?: {
    page: number;
    tableIndex: number;
    sectionId?: string | null;
    rowIndex: number;
    itemIndices?: number[];
  };
}

/**
 * Input payload for LinearContinuationAssembler.
 */
export interface LinearAssemblerInput {
  tableId: string;
  page: number;
  tableIndex: number;
  columns: TableColumnBoundary[];
  columnClassifications: ColumnClassification[];
  rows: LinearInputRow[];
  /**
   * When true, table is a matrix specification table; Module A will NOT
   * perform linear continuation assembly and will emit anchors as single_row.
   */
  isMatrixTable?: boolean;
}

/**
 * Deterministic rejection and ambiguity reason codes.
 */
export type LinearRejectionReason =
  | 'CROSS_TABLE_BOUNDARY'
  | 'CROSS_SECTION_BOUNDARY'
  | 'MISSING_BOUNDARY_INFO'
  | 'INTERVENING_ANCHOR_OR_SKU'
  | 'EXCEEDS_MAX_LOOKAHEAD'
  | 'VERTICAL_GAP_TOO_LARGE'
  | 'MISSING_OR_UNRELIABLE_GEOMETRY'
  | 'INCOMPATIBLE_COLUMN_GEOMETRY'
  | 'CELL_OVERLAPS_MULTIPLE_COLUMNS'
  | 'SKU_COLUMN_NON_EMPTY'
  | 'SUBHEADER_OR_CATEGORY_TITLE'
  | 'MID_TABLE_COLUMN_HEADER'
  | 'HEADER_OR_HEADING_ROW'
  | 'FOOTNOTE_OR_NOTE_PROSE'
  | 'SHARED_GROUP_CELL_AMBIGUITY'
  | 'MULTIPLE_ELIGIBLE_ANCHORS'
  | 'MATRIX_VARIANT_ROW'
  | 'NARRATIVE_PARAGRAPH'
  | 'EMPTY_ROW'
  | 'UNKNOWN_ROLE_INSUFFICIENT_EVIDENCE'
  | 'CONTINUATION_CONTAINS_PRODUCT_CODE';

export type AssociationType =
  | 'description_wrap'
  | 'bullet_continuation'
  | 'technical_attribute'
  | 'fragmented_text_continuation';

export interface ProvenanceLocator {
  page: number;
  tableIndex: number;
  tableId: string;
  sectionId: string;
  rowIndex: number;
  rowId: string;
  cellIds: string[];
  itemIndices: number[];
}

export interface AssociationEvidence {
  associationType: AssociationType;
  anchorRowId: string;
  sourceRowId: string;
  tableId: string;
  sectionId: string;
  sourceCellIds: string[];
  columnCompatibilityEvidence: string;
  geometryEvidence: string;
  structuralEvidence: string;
  guardsEvaluated: string[];
  provenanceLocator: ProvenanceLocator;
  ruleId: string;
}

export interface AcceptedContinuation {
  rowId: string;
  rowIndex: number;
  rawText: string;
  rawCells: LinearInputCell[];
  evidence: AssociationEvidence;
}

export interface AssembledAttribute {
  text: string;
  attributeType: AssociationType;
  sourceRowId: string;
  sourceCellIds: string[];
  provenance: ProvenanceLocator;
}

export interface RejectedCandidate {
  rowId: string;
  rowIndex: number;
  rawText: string;
  reasonCode: LinearRejectionReason;
  details: string;
  candidateAnchors?: string[];
}

export interface AssemblyConflict {
  rowId: string;
  conflictType: 'MULTIPLE_ANCHORS' | 'SHARED_GROUP_CELL' | 'BOUNDARY_MISSING';
  candidateAnchorIds: string[];
  details: string;
}

export interface LinearSkuExtraction {
  sku: string;
  skuColumnIndex: number | null;
  skuCellId: string | null;
}

export interface AssembledLinearEntity {
  anchorIdentity: string;
  explicitSku: string | null;
  skuColumnIndex?: number | null;
  skuCellId?: string | null;
  additionalSkus?: LinearSkuExtraction[];
  rawAnchorCells: LinearInputCell[];
  rawAnchorText: string;
  acceptedContinuations: AcceptedContinuation[];
  assembledDescription: string;
  assembledAttributes: AssembledAttribute[];
  rejectedCandidates: RejectedCandidate[];
  ambiguityFlags: string[];
  conflicts: AssemblyConflict[];
  provenance: ProvenanceLocator;
  assemblyStatus: 'single_row' | 'multi_row_assembled' | 'unresolved_conflicts';
}

export interface UnresolvedFragment {
  rowId: string;
  rowIndex: number;
  rawText: string;
  reasonCode: LinearRejectionReason;
  details: string;
  candidateAnchorIds: string[];
}

export interface LinearAssemblerOutput {
  tableId: string;
  entities: AssembledLinearEntity[];
  unresolvedFragments: UnresolvedFragment[];
  metrics: {
    candidateCount: number;
    acceptedCount: number;
    rejectedCount: number;
    unresolvedCount: number;
  };
}

const MAX_LOOKAHEAD_ROWS = 2;

const FOOTNOTE_PATTERN =
  /^(?:[*†‡#]|(?:\(\s*(?:\*|\d+|[a-z])\s*\))|\[\s*(?:\*|\d+|[a-z])\s*\]|\b(?:note|notes|nb|important|caution|warning|notice|see\s+page|pictures\s+are\s+for\s+reference)\b)\s*:?/i;

const APPLICATION_NOTE_PATTERN =
  /\b(?:can\s+be\s+installed\s+with|for\s+reference\s+only|consult\s+(?:factory|catalog)|see\s+(?:table|page|note)|use\s+a\s+bul\.|not\s+for\s+use\s+with)\b/i;

const COLUMN_HEADER_TOKENS = [
  'description',
  'catalog number',
  'catalogue number',
  'cat. no.',
  'cat.no.',
  'cat no',
  'cat.nos',
  'article no',
  'order code',
  'ordering code',
  'frame size',
  'shaft length',
  'handle color',
  'amperes',
  'body type',
  'wire type',
  'wire class',
  'basic price',
  'per pu',
  'rating',
  'pack',
  'package',
];

const CATEGORY_NOUN_PATTERN =
  /\b(?:handles?|accessories|accessory|releases?|operators?|interfaces?|hardware|components?|adapters?|breakers?|switches?|terminals?|modules?|kits?|blocks?|locks?|plates?|shields?|bases?|spreaders?|covers?)\b/i;

const MATRIX_DASH_PATTERN = /(?:^|\|)\s*(?:--|—)\s*(?:\||$)/;

const LEGRAND_NUMERIC_SKU_PATTERN = /^(?:\d{3}\s\d{3}|\d\s\d{3}\s\d{2})$/;

const UNIT_PATTERN =
  /\b\d+(?:\.\d+)?\s*(?:A|kA|V|VAC|VDC|VA|kV|W|kW|HP|mm|in\.?|AWG|mm2|Hz|ms|poles?|P|NO|NC|CO)\b/i;

const FRAME_LIST_PATTERN = /^(?:[A-Z](?:\s*,\s*[A-Z])+|[A-Z])$/;

function isValidBbox(bbox: [number, number, number, number] | null | undefined): bbox is [number, number, number, number] {
  if (!bbox || bbox.length !== 4) return false;
  const [x1, y1, x2, y2] = bbox;
  return Number.isFinite(x1) && Number.isFinite(y1) && Number.isFinite(x2) && Number.isFinite(y2) && x2 > x1 && y2 > y1;
}

function isAnchorRole(row: LinearInputRow): boolean {
  return (row.role === 'data' || row.role === 'product_row') && !row.isHeaderCandidate;
}

function tokenizeRow(row: LinearInputRow): string[] {
  return row.cells
    .flatMap((c) => c.text.split(/\s+/))
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

function getColumnRoleMap(classifications: ColumnClassification[]): Map<number, ColumnSemanticRole> {
  const map = new Map<number, ColumnSemanticRole>();
  for (const col of classifications) {
    map.set(col.columnIndex, col.role);
  }
  return map;
}

function extractExplicitSku(row: LinearInputRow, colRoles: Map<number, ColumnSemanticRole>): string | null {
  for (const cell of row.cells) {
    const text = cell.text.trim();
    if (!text) continue;
    const role = colRoles.get(cell.columnIndex);
    if (role === 'sku') {
      const tokens = text.split(/\s+/);
      const strong = tokens.find((t) => isStrongPartNumberToken(t));
      if (strong) return strong;
      if (LEGRAND_NUMERIC_SKU_PATTERN.test(text)) return text;
    }
  }
  for (const token of tokenizeRow(row)) {
    if (isStrongPartNumberToken(token)) return token;
  }
  return null;
}

function hasSkuLikeToken(row: LinearInputRow, colRoles: Map<number, ColumnSemanticRole>): boolean {
  return extractExplicitSku(row, colRoles) !== null;
}

function extractExplicitSkuWithProvenance(
  row: LinearInputRow,
  colRoles: Map<number, ColumnSemanticRole>,
): { sku: string | null; skuColumnIndex: number | null; skuCellId: string | null } {
  const sku = extractExplicitSku(row, colRoles);
  if (!sku) return { sku: null, skuColumnIndex: null, skuCellId: null };

  const cellMatchesSku = (text: string): boolean => {
    const trimmed = text.trim();
    if (!trimmed) return false;
    return trimmed === sku || trimmed.split(/\s+/).includes(sku);
  };

  const skuColMatches = row.cells.filter(
    (c) => colRoles.get(c.columnIndex) === 'sku' && cellMatchesSku(c.text),
  );
  const matches = skuColMatches.length > 0
    ? skuColMatches
    : row.cells.filter((c) => cellMatchesSku(c.text));

  if (matches.length !== 1) {
    return { sku, skuColumnIndex: null, skuCellId: null };
  }

  const cell = matches[0]!;
  return {
    sku,
    skuColumnIndex: cell.columnIndex,
    skuCellId: cell.cellId ?? null,
  };
}

function computeMedianRowHeight(rows: LinearInputRow[]): number {
  const heights: number[] = [];
  for (const r of rows) {
    if (isValidBbox(r.bbox)) {
      heights.push(r.bbox[3] - r.bbox[1]);
    }
  }
  if (heights.length === 0) return 14;
  heights.sort((a, b) => a - b);
  return heights[Math.floor(heights.length / 2)] ?? 14;
}

function buildProvenance(row: LinearInputRow, tableId: string, page: number, tableIndex: number): ProvenanceLocator {
  const cellIds = row.cells
    .filter((c) => c.text.trim().length > 0)
    .map((c) => c.cellId ?? `${row.rowId}-C${c.columnIndex}`);
  const itemIndices = row.cells.flatMap((c) => c.itemIndices ?? []);
  return {
    page: row.provenanceLocator?.page ?? page,
    tableIndex: row.provenanceLocator?.tableIndex ?? tableIndex,
    tableId,
    sectionId: row.sectionId ?? 'MISSING_SECTION',
    rowIndex: row.rowIndex,
    rowId: row.rowId,
    cellIds,
    itemIndices: row.provenanceLocator?.itemIndices ?? itemIndices,
  };
}

function isMidTableColumnHeader(row: LinearInputRow): boolean {
  if (row.isHeaderCandidate || row.role === 'table_header' || row.role === 'section_heading' || row.role === 'banner') {
    return true;
  }
  const nonEmptyCells = row.cells.map((c) => c.text.trim()).filter((t) => t.length > 0);
  if (nonEmptyCells.length === 0) return false;

  let headerCellHits = 0;
  for (const cellText of nonEmptyCells) {
    const lower = cellText.toLowerCase();
    if (COLUMN_HEADER_TOKENS.some((kw) => lower === kw || lower.includes(kw))) {
      headerCellHits++;
    }
  }

  if (headerCellHits >= 2) return true;
  if (nonEmptyCells.length === 1) {
    const first = nonEmptyCells[0];
    if (first && COLUMN_HEADER_TOKENS.some((kw) => first.toLowerCase() === kw)) {
      return true;
    }
  }
  return false;
}

function isFootnoteOrApplicationNote(row: LinearInputRow): boolean {
  if (row.role === 'footnote') return true;
  const trimmed = row.rawText.trim();
  if (FOOTNOTE_PATTERN.test(trimmed)) return true;
  if (APPLICATION_NOTE_PATTERN.test(trimmed)) return true;
  return false;
}

function hasUnclosedSyntacticWrapText(txt: string): boolean {
  const trimmed = txt.trim();
  const openParens = (trimmed.match(/\(/g) ?? []).length;
  const closeParens = (trimmed.match(/\)/g) ?? []).length;
  if (openParens > closeParens) return true;
  if (/(?:,|-|\b(?:for|with|without|of|and|or|to|from|in|thermal\s+magnetic))\s*$/i.test(trimmed)) return true;
  return false;
}

function hasUnclosedSyntacticWrap(anchor: LinearInputRow, priorContinuations: AcceptedContinuation[] = []): boolean {
  const combined = priorContinuations.length > 0
    ? [anchor.rawText, ...priorContinuations.map((c) => c.rawText)].join(' ')
    : anchor.rawText;
  return hasUnclosedSyntacticWrapText(combined);
}

function isSubcategoryTitle(
  candidate: LinearInputRow,
  anchor: LinearInputRow,
  followingRow: LinearInputRow | undefined,
  colRoles: Map<number, ColumnSemanticRole>,
  priorContinuations: AcceptedContinuation[] = []
): boolean {
  const trimmed = candidate.rawText.trim();
  if (!trimmed) return false;
  if (/^[•\-\*]/.test(trimmed)) return false;
  if (hasUnclosedSyntacticWrap(anchor, priorContinuations)) return false;

  const nonEmptyCells = candidate.cells.filter((c) => c.text.trim().length > 0);
  const skuNonEmpty = nonEmptyCells.some((c) => colRoles.get(c.columnIndex) === 'sku');
  if (skuNonEmpty) return false;

  // Deduplicate repeated cell strings (common in colSpan-duplicated extractions)
  const uniqueCellTexts = Array.from(new Set(nonEmptyCells.map((c) => c.text.trim())));
  const combined = uniqueCellTexts.join(' ');
  const words = combined.split(/\s+/).filter(Boolean);

  if (words.length <= 6 && CATEGORY_NOUN_PATTERN.test(combined)) {
    const endsWithPageCrossref = /\(\s*p\.\s*\d+(?:\s*[-–]\s*\d+)?\s*\)$/i.test(combined);
    // Unless it ends a non-crossref parenthesis or starts lowercase
    if ((!combined.endsWith(')') || endsWithPageCrossref) && /^[A-Z]/.test(combined)) {
      return true;
    }
  }

  // Short title-case phrase followed immediately by a new anchor/product row
  if (
    words.length <= 5 &&
    /^[A-Z]/.test(combined) &&
    !UNIT_PATTERN.test(combined) &&
    !FRAME_LIST_PATTERN.test(combined) &&
    followingRow &&
    isAnchorRole(followingRow)
  ) {
    return true;
  }

  return false;
}

function isSharedGroupCell(
  candidate: LinearInputRow,
  anchor: LinearInputRow,
  followingRow: LinearInputRow | undefined,
  anchorSku: string | null,
  colRoles: Map<number, ColumnSemanticRole>
): boolean {
  const nonEmptyCells = candidate.cells.filter((c) => c.text.trim().length > 0);
  if (nonEmptyCells.length === 0) return false;

  const uniqueTexts = Array.from(new Set(nonEmptyCells.map((c) => c.text.trim())));
  const text = uniqueTexts.join(' ');

  // 1. Frame size list or single frame letter between anchors (e.g. "G, I", "H, J", "K", "M", "N")
  if (FRAME_LIST_PATTERN.test(text)) {
    return true;
  }

  const inSpecCol = nonEmptyCells.some((c) => colRoles.get(c.columnIndex) === 'specification');
  const isShortShared = uniqueTexts.every((t) => t.split(/\s+/).length <= 3);
  const hasSpecOrFrameIndicator = inSpecCol || isShortShared;

  // 2. Candidate sits directly between two product anchors and has valid bboxes
  if (followingRow && isAnchorRole(followingRow) && isValidBbox(anchor.bbox) && isValidBbox(candidate.bbox) && isValidBbox(followingRow.bbox)) {
    const anchorY = (anchor.bbox[1] + anchor.bbox[3]) / 2;
    const candY = (candidate.bbox[1] + candidate.bbox[3]) / 2;
    const nextY = (followingRow.bbox[1] + followingRow.bbox[3]) / 2;

    const distToAnchor = Math.abs(candY - anchorY);
    const distToNext = Math.abs(nextY - candY);

    // Vertically centered or equidistant between two sibling anchors
    if (distToNext <= distToAnchor * 1.35 && !hasUnclosedSyntacticWrap(anchor)) {
      if (hasSpecOrFrameIndicator) {
        return true;
      }
    }
  }

  // 3. Sibling SKU prefix family check (e.g., 140G-G-NVM12B and 140G-G-NVM12R)
  // Only applies to specification/frame/short shared cells, NOT multi-word description-column wraps
  if (anchorSku && followingRow && isAnchorRole(followingRow) && hasSpecOrFrameIndicator) {
    const nextTokens = tokenizeRow(followingRow);
    const nextSku = nextTokens.find((t) => isStrongPartNumberToken(t));
    if (nextSku && anchorSku.length >= 6 && nextSku.length >= 6) {
      const prefixLen = Math.min(anchorSku.length, nextSku.length) - 2;
      if (prefixLen >= 4 && anchorSku.slice(0, prefixLen) === nextSku.slice(0, prefixLen)) {
        if (!hasUnclosedSyntacticWrap(anchor) && !/^[•\-\*]/.test(text)) {
          return true;
        }
      }
    }
  }

  return false;
}

function checkColumnGeometryCompatibility(
  candidate: LinearInputRow,
  anchor: LinearInputRow,
  columns: TableColumnBoundary[],
  colRoles: Map<number, ColumnSemanticRole>
): { ok: true; evidence: string } | { ok: false; reason: LinearRejectionReason; details: string } {
  if (!isValidBbox(candidate.bbox) || !isValidBbox(anchor.bbox) || columns.length === 0) {
    return {
      ok: false,
      reason: 'MISSING_OR_UNRELIABLE_GEOMETRY',
      details: 'Missing or invalid bounding boxes on anchor, candidate, or table columns.',
    };
  }

  const nonEmptyCells = candidate.cells.filter((c) => c.text.trim().length > 0);
  if (nonEmptyCells.length === 0) {
    return { ok: false, reason: 'EMPTY_ROW', details: 'Candidate row contains no non-empty cells.' };
  }

  for (const cell of nonEmptyCells) {
    const colRole = colRoles.get(cell.columnIndex);
    if (colRole === 'sku') {
      return {
        ok: false,
        reason: 'SKU_COLUMN_NON_EMPTY',
        details: `Candidate cell in column ${cell.columnIndex} occupies a classified SKU column.`,
      };
    }
    if (colRole === 'illustration') {
      return {
        ok: false,
        reason: 'INCOMPATIBLE_COLUMN_GEOMETRY',
        details: `Candidate cell in column ${cell.columnIndex} occupies an illustration column.`,
      };
    }

    if (!isValidBbox(cell.bbox)) {
      return {
        ok: false,
        reason: 'MISSING_OR_UNRELIABLE_GEOMETRY',
        details: `Candidate cell at column ${cell.columnIndex} is missing a valid bounding box.`,
      };
    }

    // Check if cell overlaps multiple incompatible column boundaries
    const [cx1, , cx2] = cell.bbox;
    const cellWidth = cx2 - cx1;
    const overlappedCols = columns.filter((col) => {
      const overlap = Math.min(cx2, col.boundaryRight) - Math.max(cx1, col.boundaryLeft);
      return overlap > Math.min(8, cellWidth * 0.25);
    });

    if (overlappedCols.length > 1 && (cell.colSpan ?? 1) === 1) {
      // Check if it crosses into a SKU column
      if (overlappedCols.some((c) => colRoles.get(c.index) === 'sku')) {
        return {
          ok: false,
          reason: 'CELL_OVERLAPS_MULTIPLE_COLUMNS',
          details: `Cell "${cell.text.trim()}" horizontally spans into a SKU column boundary.`,
        };
      }
    }

    // Ensure target column exists in table boundaries and aligns horizontally
    const targetCol = columns.find((c) => c.index === cell.columnIndex);
    if (!targetCol) {
      return {
        ok: false,
        reason: 'INCOMPATIBLE_COLUMN_GEOMETRY',
        details: `Column index ${cell.columnIndex} not found in table column boundaries.`,
      };
    }
    const overlapWithCol = Math.min(cx2, targetCol.boundaryRight) - Math.max(cx1, targetCol.boundaryLeft);
    if (overlapWithCol < cellWidth * 0.5) {
      return {
        ok: false,
        reason: 'INCOMPATIBLE_COLUMN_GEOMETRY',
        details: `Cell X-bounds [${cx1.toFixed(1)}, ${cx2.toFixed(1)}] do not align with column ${targetCol.index} [${targetCol.boundaryLeft.toFixed(1)}, ${targetCol.boundaryRight.toFixed(1)}].`,
      };
    }
  }

  return {
    ok: true,
    evidence: `All ${nonEmptyCells.length} non-empty candidate cell(s) align within non-SKU column boundaries.`,
  };
}

function isMatrixVariantCandidate(row: LinearInputRow): boolean {
  if (MATRIX_DASH_PATTERN.test(row.rawText)) return true;
  const nonEmpty = row.cells.map((c) => c.text.trim()).filter(Boolean);
  if (nonEmpty.length >= 3 && nonEmpty.every((t) => /^\d+(?:\.\d+)?(?:\s*\.\.\.\s*\d+)?$|^--$|^—$/.test(t))) {
    return true;
  }
  return false;
}

function isNarrativeParagraph(row: LinearInputRow): boolean {
  const words = row.rawText.trim().split(/\s+/).filter(Boolean);
  if (words.length >= 18 && /[.!?]$/.test(row.rawText.trim()) && !/^[•\-\*]/.test(row.rawText.trim())) {
    return true;
  }
  return false;
}

/**
 * Module A: LinearContinuationAssembler
 *
 * Isolated, deterministic post-classification assembler for linear catalogue
 * layouts. Fails closed on ambiguity, shared cells, headers, footnotes, and
 * boundary uncertainty. Never modifies source cells or fabricates SKUs.
 */
function resolveLinearPromotedSkuColumns(
  rows: LinearInputRow[],
  colRoles: Map<number, ColumnSemanticRole>,
): Set<number> {
  const promoted = new Set<number>();
  const anchorRows = rows.filter(isAnchorRole);
  if (anchorRows.length < 2) return promoted;

  const colIndices = new Set<number>();
  for (const [colIdx, role] of colRoles.entries()) {
    if (role === 'unknown') colIndices.add(colIdx);
  }

  for (const colIdx of colIndices) {
    const populatedTexts: string[] = [];
    for (const r of anchorRows) {
      const cell = r.cells.find((c) => c.columnIndex === colIdx);
      const text = cell?.text.trim() ?? '';
      if (text.length > 0 && text !== '--' && text !== '—' && text !== '-') {
        populatedTexts.push(text);
      }
    }
    if (populatedTexts.length < 2) continue;

    const validCount = populatedTexts.filter((t) => {
      if (LEGRAND_NUMERIC_SKU_PATTERN.test(t)) return true;
      const tokens = t.split(/\s+/).filter(Boolean);
      return tokens.length === 1 && isStrongPartNumberToken(tokens[0]!);
    }).length;

    if (validCount / populatedTexts.length >= 0.8) {
      promoted.add(colIdx);
    }
  }
  return promoted;
}

function extractExplicitSkusWithProvenance(
  row: LinearInputRow,
  colRoles: Map<number, ColumnSemanticRole>,
  promotedSkuCols: Set<number>,
): LinearSkuExtraction[] {
  const results: LinearSkuExtraction[] = [];
  const seenSkus = new Set<string>();
  const seenCellIds = new Set<string>();

  for (const cell of row.cells) {
    const text = cell.text.trim();
    if (!text) continue;
    const role = colRoles.get(cell.columnIndex);
    if (role !== 'sku' && !promotedSkuCols.has(cell.columnIndex)) continue;

    const cellId = cell.cellId ?? null;
    if (cellId) {
      if (seenCellIds.has(cellId)) continue;
      seenCellIds.add(cellId);
    }

    if (LEGRAND_NUMERIC_SKU_PATTERN.test(text)) {
      if (!seenSkus.has(text)) {
        seenSkus.add(text);
        results.push({ sku: text, skuColumnIndex: cell.columnIndex, skuCellId: cellId });
      }
      continue;
    }

    const tokens = text.split(/\s+/).filter(Boolean);
    for (const tk of tokens) {
      if (isStrongPartNumberToken(tk) && !seenSkus.has(tk)) {
        seenSkus.add(tk);
        results.push({ sku: tk, skuColumnIndex: cell.columnIndex, skuCellId: cellId });
      }
    }
  }

  if (results.length > 0) return results;

  const fallback = extractExplicitSkuWithProvenance(row, colRoles);
  if (fallback.sku) {
    return [{ sku: fallback.sku, skuColumnIndex: fallback.skuColumnIndex, skuCellId: fallback.skuCellId }];
  }
  return [];
}

export function assembleLinearContinuations(input: LinearAssemblerInput): LinearAssemblerOutput {
  const colRoles = getColumnRoleMap(input.columnClassifications);
  const medianRowHeight = computeMedianRowHeight(input.rows);
  const sortedRows = [...input.rows].sort((a, b) => a.rowIndex - b.rowIndex);
  const promotedSkuCols = resolveLinearPromotedSkuColumns(sortedRows, colRoles);

  const entities: AssembledLinearEntity[] = [];
  const unresolvedFragments: UnresolvedFragment[] = [];
  const assignedRowIds = new Set<string>();

  let candidateCount = 0;
  let acceptedCount = 0;
  let rejectedCount = 0;

  for (let i = 0; i < sortedRows.length; i++) {
    const row = sortedRows[i];
    if (!row || !isAnchorRole(row)) {
      continue;
    }

    const extractedSkus = extractExplicitSkusWithProvenance(row, colRoles, promotedSkuCols);
    const primarySku = extractedSkus[0] ?? { sku: null, skuColumnIndex: null, skuCellId: null };
    const { sku: explicitSku, skuColumnIndex, skuCellId } = primarySku;
    const additionalSkus = extractedSkus.length > 1 ? extractedSkus.slice(1) : undefined;
    const anchorProvenance = buildProvenance(row, input.tableId, input.page, input.tableIndex);
    const acceptedContinuations: AcceptedContinuation[] = [];
    const assembledAttributes: AssembledAttribute[] = [];
    const rejectedCandidates: RejectedCandidate[] = [];
    const ambiguityFlags: string[] = [];
    const conflicts: AssemblyConflict[] = [];

    // Matrix tables are strictly excluded from linear continuation assembly
    if (input.isMatrixTable) {
      entities.push({
        anchorIdentity: row.rowId,
        explicitSku,
        skuColumnIndex,
        skuCellId,
        rawAnchorCells: row.cells,
        rawAnchorText: row.rawText,
        acceptedContinuations: [],
        assembledDescription: row.rawText,
        assembledAttributes: [],
        rejectedCandidates: [],
        ambiguityFlags: [],
        conflicts: [],
        provenance: anchorProvenance,
        assemblyStatus: 'single_row',
      });
      continue;
    }

    // Lookahead bounded to MAX_LOOKAHEAD_ROWS
    for (let offset = 1; offset <= MAX_LOOKAHEAD_ROWS; offset++) {
      const candIdx = i + offset;
      if (candIdx >= sortedRows.length) break;
      const cand = sortedRows[candIdx];
      if (!cand) break;
      const followingRow = candIdx + 1 < sortedRows.length ? sortedRows[candIdx + 1] : undefined;

      // Guard C: Immediate termination on intervening anchor
      if (isAnchorRole(cand)) {
        if (offset === 1) {
          // Normal boundary to next product; do not record as unresolved fragment
          break;
        }
        rejectedCandidates.push({
          rowId: cand.rowId,
          rowIndex: cand.rowIndex,
          rawText: cand.rawText,
          reasonCode: 'INTERVENING_ANCHOR_OR_SKU',
          details: 'Encountered subsequent product anchor; lookahead terminated.',
        });
        break;
      }

      // Guard G (pre-SKU check): Footnote / application note (even if it contains SKU-like strings)
      if (isFootnoteOrApplicationNote(cand)) {
        candidateCount++;
        rejectedCount++;
        const details = 'Candidate matched footnote or application note pattern.';
        rejectedCandidates.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'FOOTNOTE_OR_NOTE_PROSE', details });
        unresolvedFragments.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'FOOTNOTE_OR_NOTE_PROSE', details, candidateAnchorIds: [] });
        assignedRowIds.add(cand.rowId);
        break;
      }

      // Guard C (part 2): Continuation text containing another plausible product code
      // (Skip if all non-empty cells are in an illustration column, which is handled by Column Geometry Guard)
      const allIllustration = cand.cells
        .filter((c) => c.text.trim().length > 0)
        .every((c) => colRoles.get(c.columnIndex) === 'illustration');
      if (!allIllustration && hasSkuLikeToken(cand, colRoles)) {
        candidateCount++;
        rejectedCount++;
        const details = 'Candidate continuation contains a plausible product/SKU token; terminating lookahead.';
        rejectedCandidates.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'CONTINUATION_CONTAINS_PRODUCT_CODE', details });
        unresolvedFragments.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'CONTINUATION_CONTAINS_PRODUCT_CODE', details, candidateAnchorIds: [] });
        assignedRowIds.add(cand.rowId);
        break;
      }

      // Guard A: Table and Section Isolation (fail closed on missing boundary info)
      if (!row.tableId || !cand.tableId || !row.sectionId || !cand.sectionId) {
        candidateCount++;
        rejectedCount++;
        const rej: RejectedCandidate = {
          rowId: cand.rowId,
          rowIndex: cand.rowIndex,
          rawText: cand.rawText,
          reasonCode: 'MISSING_BOUNDARY_INFO',
          details: 'Missing tableId or sectionId on anchor or candidate; failing closed.',
        };
        rejectedCandidates.push(rej);
        conflicts.push({
          rowId: cand.rowId,
          conflictType: 'BOUNDARY_MISSING',
          candidateAnchorIds: [row.rowId],
          details: rej.details,
        });
        ambiguityFlags.push('MISSING_BOUNDARY_INFO');
        unresolvedFragments.push({
          rowId: cand.rowId,
          rowIndex: cand.rowIndex,
          rawText: cand.rawText,
          reasonCode: 'MISSING_BOUNDARY_INFO',
          details: rej.details,
          candidateAnchorIds: [row.rowId],
        });
        assignedRowIds.add(cand.rowId);
        break;
      }

      if (cand.tableId !== row.tableId) {
        candidateCount++;
        rejectedCount++;
        rejectedCandidates.push({
          rowId: cand.rowId,
          rowIndex: cand.rowIndex,
          rawText: cand.rawText,
          reasonCode: 'CROSS_TABLE_BOUNDARY',
          details: `Candidate tableId "${cand.tableId}" !== anchor tableId "${row.tableId}".`,
        });
        break;
      }

      if (cand.sectionId !== row.sectionId) {
        candidateCount++;
        rejectedCount++;
        rejectedCandidates.push({
          rowId: cand.rowId,
          rowIndex: cand.rowIndex,
          rawText: cand.rawText,
          reasonCode: 'CROSS_SECTION_BOUNDARY',
          details: `Candidate sectionId "${cand.sectionId}" !== anchor sectionId "${row.sectionId}".`,
        });
        break;
      }

      // Skip already-processed rows
      if (assignedRowIds.has(cand.rowId)) break;

      candidateCount++;
      const guardsEvaluated = [
        'TABLE_SECTION_ISOLATION',
        'INTERVENING_SKU_TERMINATION',
        'EMPTY_ROW_CHECK',
        'HEADER_CHECK',
        'FOOTNOTE_CHECK',
        'SUBCATEGORY_TITLE_GUARD',
        'MATRIX_VARIANT_GUARD',
        'COLUMN_GEOMETRY_GUARD',
        'SHARED_GROUP_CELL_GUARD',
        'DESCRIPTION_CONTINUITY_GUARD',
      ];

      // Empty row check
      if (cand.rawText.trim().length === 0 || cand.cells.every((c) => c.text.trim().length === 0)) {
        rejectedCount++;
        const details = 'Candidate row is empty.';
        rejectedCandidates.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'EMPTY_ROW', details });
        unresolvedFragments.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'EMPTY_ROW', details, candidateAnchorIds: [] });
        assignedRowIds.add(cand.rowId);
        break;
      }

      // Guard F: Mid-table column header / heading check
      if (isMidTableColumnHeader(cand)) {
        rejectedCount++;
        const reason: LinearRejectionReason = cand.isHeaderCandidate || cand.role === 'table_header' || cand.role === 'section_heading' || cand.role === 'banner'
          ? 'HEADER_OR_HEADING_ROW'
          : 'MID_TABLE_COLUMN_HEADER';
        const details = 'Candidate matched mid-table column header or section heading criteria.';
        rejectedCandidates.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: reason, details });
        unresolvedFragments.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: reason, details, candidateAnchorIds: [] });
        assignedRowIds.add(cand.rowId);
        break;
      }

      // Guard G: Footnote / application note check
      if (isFootnoteOrApplicationNote(cand)) {
        rejectedCount++;
        const details = 'Candidate matched footnote or application note pattern.';
        rejectedCandidates.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'FOOTNOTE_OR_NOTE_PROSE', details });
        unresolvedFragments.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'FOOTNOTE_OR_NOTE_PROSE', details, candidateAnchorIds: [] });
        assignedRowIds.add(cand.rowId);
        break;
      }

      // Narrative paragraph check
      if (isNarrativeParagraph(cand)) {
        rejectedCount++;
        const details = 'Candidate is a long-form narrative paragraph, not a tabular continuation.';
        rejectedCandidates.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'NARRATIVE_PARAGRAPH', details });
        unresolvedFragments.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'NARRATIVE_PARAGRAPH', details, candidateAnchorIds: [] });
        assignedRowIds.add(cand.rowId);
        break;
      }

      // Matrix variant row check
      if (isMatrixVariantCandidate(cand)) {
        rejectedCount++;
        const details = 'Candidate exhibits matrix rating-row pattern; excluded from linear continuation.';
        rejectedCandidates.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'MATRIX_VARIANT_ROW', details });
        unresolvedFragments.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'MATRIX_VARIANT_ROW', details, candidateAnchorIds: [] });
        assignedRowIds.add(cand.rowId);
        break;
      }

      // Guard E: Subcategory Title Guard
      if (isSubcategoryTitle(cand, row, followingRow, colRoles, acceptedContinuations)) {
        rejectedCount++;
        const details = `Candidate "${cand.rawText.trim()}" identified as a subcategory/category title.`;
        rejectedCandidates.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'SUBHEADER_OR_CATEGORY_TITLE', details });
        unresolvedFragments.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'SUBHEADER_OR_CATEGORY_TITLE', details, candidateAnchorIds: [] });
        assignedRowIds.add(cand.rowId);
        break;
      }

      // Guard D: Column Geometry Compatibility
      const geomCheck = checkColumnGeometryCompatibility(cand, row, input.columns, colRoles);
      if (!geomCheck.ok) {
        rejectedCount++;
        rejectedCandidates.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: geomCheck.reason, details: geomCheck.details });
        unresolvedFragments.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: geomCheck.reason, details: geomCheck.details, candidateAnchorIds: [row.rowId] });
        assignedRowIds.add(cand.rowId);
        break;
      }

      // Vertical gap check (after geometry validity confirmed)
      const prevRow = sortedRows[candIdx - 1];
      if (prevRow && isValidBbox(prevRow.bbox) && isValidBbox(cand.bbox)) {
        const verticalGap = prevRow.bbox[1] - cand.bbox[3]; // PDF Y is bottom-up, or check top-down if top/bottom provided
        const topDownGap = cand.top !== undefined && prevRow.bottom !== undefined
          ? cand.top - prevRow.bottom
          : Math.abs(prevRow.bbox[1] - cand.bbox[3]);
        const effectiveGap = Math.max(0, Math.min(Math.abs(verticalGap), Math.abs(topDownGap)));
        if (effectiveGap > Math.max(24, medianRowHeight * 2.0)) {
          rejectedCount++;
          const details = `Vertical gap (${effectiveGap.toFixed(1)}pt) exceeds allowed continuation threshold.`;
          rejectedCandidates.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'VERTICAL_GAP_TOO_LARGE', details });
          unresolvedFragments.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'VERTICAL_GAP_TOO_LARGE', details, candidateAnchorIds: [row.rowId] });
          assignedRowIds.add(cand.rowId);
          break;
        }
      }

      // Guard H: Shared-Group Cell Guard
      if (isSharedGroupCell(cand, row, followingRow, explicitSku, colRoles)) {
        rejectedCount++;
        const candidateAnchors = followingRow && isAnchorRole(followingRow) ? [row.rowId, followingRow.rowId] : [row.rowId];
        const details = `Candidate "${cand.rawText.trim()}" appears to be a shared/vertically-centered cell spanning multiple sibling SKUs.`;
        rejectedCandidates.push({
          rowId: cand.rowId,
          rowIndex: cand.rowIndex,
          rawText: cand.rawText,
          reasonCode: 'SHARED_GROUP_CELL_AMBIGUITY',
          details,
          candidateAnchors,
        });
        conflicts.push({
          rowId: cand.rowId,
          conflictType: 'SHARED_GROUP_CELL',
          candidateAnchorIds: candidateAnchors,
          details,
        });
        ambiguityFlags.push('SHARED_GROUP_CELL_AMBIGUITY');
        unresolvedFragments.push({
          rowId: cand.rowId,
          rowIndex: cand.rowIndex,
          rawText: cand.rawText,
          reasonCode: 'SHARED_GROUP_CELL_AMBIGUITY',
          details,
          candidateAnchorIds: candidateAnchors,
        });
        assignedRowIds.add(cand.rowId);
        break;
      }

      // Guard J: Multiple Eligible Anchors check (if equidistant between two anchors with no syntactic binding)
      if (followingRow && isAnchorRole(followingRow) && isValidBbox(row.bbox) && isValidBbox(cand.bbox) && isValidBbox(followingRow.bbox)) {
        const anchorY = (row.bbox[1] + row.bbox[3]) / 2;
        const candY = (cand.bbox[1] + cand.bbox[3]) / 2;
        const nextY = (followingRow.bbox[1] + followingRow.bbox[3]) / 2;
        const dPrev = Math.abs(candY - anchorY);
        const dNext = Math.abs(nextY - candY);
        if (Math.abs(dPrev - dNext) <= 2.5 && !hasUnclosedSyntacticWrap(row) && !/^[•\-\*]/.test(cand.rawText.trim())) {
          rejectedCount++;
          const candidateAnchors = [row.rowId, followingRow.rowId];
          const details = 'Candidate is geometrically equidistant between two eligible anchors without syntactic wrap binding.';
          rejectedCandidates.push({
            rowId: cand.rowId,
            rowIndex: cand.rowIndex,
            rawText: cand.rawText,
            reasonCode: 'MULTIPLE_ELIGIBLE_ANCHORS',
            details,
            candidateAnchors,
          });
          conflicts.push({
            rowId: cand.rowId,
            conflictType: 'MULTIPLE_ANCHORS',
            candidateAnchorIds: candidateAnchors,
            details,
          });
          ambiguityFlags.push('MULTIPLE_ELIGIBLE_ANCHORS');
          unresolvedFragments.push({
            rowId: cand.rowId,
            rowIndex: cand.rowIndex,
            rawText: cand.rawText,
            reasonCode: 'MULTIPLE_ELIGIBLE_ANCHORS',
            details,
            candidateAnchorIds: candidateAnchors,
          });
          assignedRowIds.add(cand.rowId);
          break;
        }
      }

      // Guard I: Positive Continuation Evidence
      const trimmedCand = cand.rawText.trim();
      const isBullet = /^[•\-\*]/.test(trimmedCand);
      const isSyntacticWrap = hasUnclosedSyntacticWrap(row);
      const nonEmptyCandCells = cand.cells.filter((c) => c.text.trim().length > 0);
      const hasSpecUnit = UNIT_PATTERN.test(trimmedCand);
      const isFragmentedAcrossCells = nonEmptyCandCells.length >= 2 && nonEmptyCandCells.every((c) => colRoles.get(c.columnIndex) !== 'sku');
      const isDescAlignedWrap = nonEmptyCandCells.some((c) => colRoles.get(c.columnIndex) === 'unknown' || colRoles.get(c.columnIndex) === 'specification');

      if (!(isBullet || isSyntacticWrap || hasSpecUnit || isFragmentedAcrossCells || isDescAlignedWrap)) {
        rejectedCount++;
        const details = 'Insufficient deterministic continuation evidence; failing closed.';
        rejectedCandidates.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'UNKNOWN_ROLE_INSUFFICIENT_EVIDENCE', details });
        unresolvedFragments.push({ rowId: cand.rowId, rowIndex: cand.rowIndex, rawText: cand.rawText, reasonCode: 'UNKNOWN_ROLE_INSUFFICIENT_EVIDENCE', details, candidateAnchorIds: [row.rowId] });
        assignedRowIds.add(cand.rowId);
        break;
      }

      // Determine conservative association type & ruleId
      let associationType: AssociationType = 'description_wrap';
      let ruleId = 'LINEAR_DESC_WRAP_V1';
      if (isBullet) {
        associationType = 'bullet_continuation';
        ruleId = 'LINEAR_BULLET_CONT_V1';
      } else if (isFragmentedAcrossCells && !isSyntacticWrap) {
        associationType = 'fragmented_text_continuation';
        ruleId = 'LINEAR_FRAGMENT_CONT_V1';
      } else if (hasSpecUnit && !isSyntacticWrap) {
        associationType = 'technical_attribute';
        ruleId = 'LINEAR_TECH_ATTR_V1';
      }

      const candProvenance = buildProvenance(cand, input.tableId, input.page, input.tableIndex);
      const evidence: AssociationEvidence = {
        associationType,
        anchorRowId: row.rowId,
        sourceRowId: cand.rowId,
        tableId: input.tableId,
        sectionId: row.sectionId,
        sourceCellIds: candProvenance.cellIds,
        columnCompatibilityEvidence: geomCheck.evidence,
        geometryEvidence: `Anchor bbox [${row.bbox?.join(', ')}], Candidate bbox [${cand.bbox?.join(', ')}]`,
        structuralEvidence: isSyntacticWrap
          ? 'Unclosed syntactic wrap on anchor completed by candidate.'
          : isBullet
          ? 'Bulleted specification line directly beneath anchor within same section.'
          : 'Column-aligned continuation directly beneath anchor within same section.',
        guardsEvaluated,
        provenanceLocator: candProvenance,
        ruleId,
      };

      acceptedContinuations.push({
        rowId: cand.rowId,
        rowIndex: cand.rowIndex,
        rawText: cand.rawText,
        rawCells: cand.cells,
        evidence,
      });

      assembledAttributes.push({
        text: cand.rawText,
        attributeType: associationType,
        sourceRowId: cand.rowId,
        sourceCellIds: candProvenance.cellIds,
        provenance: candProvenance,
      });

      assignedRowIds.add(cand.rowId);
      acceptedCount++;
    }

    const assembledDescription =
      acceptedContinuations.length > 0
        ? [row.rawText, ...acceptedContinuations.map((c) => c.rawText)].join('\n')
        : row.rawText;

    const assemblyStatus: AssembledLinearEntity['assemblyStatus'] =
      conflicts.length > 0
        ? 'unresolved_conflicts'
        : acceptedContinuations.length > 0
        ? 'multi_row_assembled'
        : 'single_row';

    entities.push({
      anchorIdentity: row.rowId,
      explicitSku,
      skuColumnIndex,
      skuCellId,
      ...(additionalSkus ? { additionalSkus } : {}),
      rawAnchorCells: row.cells,
      rawAnchorText: row.rawText,
      acceptedContinuations,
      assembledDescription,
      assembledAttributes,
      rejectedCandidates,
      ambiguityFlags,
      conflicts,
      provenance: anchorProvenance,
      assemblyStatus,
    });
  }

  // Record any remaining non-anchor rows that were never scanned as unresolved if needed
  for (const row of sortedRows) {
    if (!isAnchorRole(row) && !assignedRowIds.has(row.rowId)) {
      unresolvedFragments.push({
        rowId: row.rowId,
        rowIndex: row.rowIndex,
        rawText: row.rawText,
        reasonCode: row.role === 'footnote'
          ? 'FOOTNOTE_OR_NOTE_PROSE'
          : row.role === 'table_header' || row.role === 'section_heading' || row.role === 'banner'
          ? 'HEADER_OR_HEADING_ROW'
          : 'UNKNOWN_ROLE_INSUFFICIENT_EVIDENCE',
        details: 'Row was outside any anchor lookahead window or was not associated.',
        candidateAnchorIds: [],
      });
    }
  }

  return {
    tableId: input.tableId,
    entities,
    unresolvedFragments,
    metrics: {
      candidateCount,
      acceptedCount,
      rejectedCount,
      unresolvedCount: unresolvedFragments.length,
    },
  };
}
