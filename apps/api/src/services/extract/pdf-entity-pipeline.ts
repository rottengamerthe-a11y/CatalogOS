import { createHash } from 'node:crypto';
import { ATTRIBUTE_BY_KEY } from '@catalogos/shared';
import { buildConditionSignature } from '../persistence-consolidation.js';
import { clampContext } from './evidence.js';
import {
  applyBannerSpecsToFields,
  extractTableBannerSpecs,
  type TableBannerSpecs,
} from './banner-specs.js';
import {
  applyLegrandFamilySpecsToFields,
  extractLegrandTableFamilySpecs,
  type LegrandTableFamilySpecs,
} from './legrand-family-specs.js';
import {
  extractCleanProductFamily,
  findNearestPrecedingSeriesHeading,
  isGenericProductCategoryNoun,
} from './product-family.js';
import { buildInlineRefAccessoryDetails } from './inline-ref-accessories.js';
import type { PdfPage } from './pdf.js';
import { readPdfGeometry, type PdfPageGeometry, type PdfTextItem } from './pdf-geometry.js';
import { reconstructPageTables, type TableRegion } from './pdf-tables-geometry.js';
import { classifyTableColumns, isStrongPartNumberToken, type ColumnClassification, type TableClassificationResult } from './pdf-table-classifier.js';
import { segmentTableRows, type TableSegmentationResult } from './pdf-table-sections.js';
import {
  orchestrateEntityAssembly,
  type EntityAssemblyOrchestratorOutput,
  type OrchestratorInput,
  type OrchestratorInputCell,
  type OrchestratorInputRow,
} from './pdf-entity-orchestrator.js';
import type { BreakingCapacityGroupEvidence } from './pdf-entity-matrix.js';
import {
  CORE_KEYS,
  type EntityAssemblySummary,
  type ExtractedField,
  type ExtractedProduct,
  type PersistedRowOutcomeRecord,
  type SkuProvenanceMetadata,
} from './types.js';
import { parseValue, resolveHeader } from './value.js';

export const PDF_EXTRACTOR_VERSION = 'pdf-entity-v2.15.1';

export interface DownstreamRejectedSkuRecord {
  rowId: string;
  tableId: string;
  page: number;
  sku: string;
  columnIndex: number | null;
  cellId: string | null;
  reason: string;
  rawText: string;
}

export interface DownstreamProvisionalRecord {
  rowId: string;
  tableId: string;
  page: number;
  attribution: string;
  contributingRowIds: string[];
  rawText: string;
  reason: string;
}

export interface PdfEntityAssemblyRunResult {
  products: ExtractedProduct[];
  rowOutcomes: PersistedRowOutcomeRecord[];
  provisionalSkuLessRecords?: DownstreamProvisionalRecord[];
  rejectedSkuRecords?: DownstreamRejectedSkuRecord[];
  unconsumedNarrativePages: PdfPage[];
  pageTexts: { page: number; text: string }[];
  sheets: string[];
  sheetRows: Record<string, number>;
  rowsSeen: number;
  warnings: string[];
  summary: EntityAssemblySummary;
}

function computeRowContentHash(page: number, rawText: string, bbox: [number, number, number, number] | null | undefined): string {
  const normText = rawText.replace(/\s+/g, ' ').trim();
  const qBox = bbox ? bbox.map((v) => Math.round(v * 10) / 10).join(',') : 'none';
  return createHash('sha256').update(`${page}|${normText}|${qBox}`).digest('hex');
}

function buildLinesFromItems(items: PdfTextItem[]): string[] {
  const byLine = new Map<number, { x: number; text: string }[]>();
  for (const item of items) {
    if (!item.text.trim()) continue;
    const y = Math.round(item.y / 3) * 3;
    const list = byLine.get(y) ?? [];
    list.push({ x: item.x, text: item.text });
    byLine.set(y, list);
  }
  return [...byLine.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([, parts]) =>
      parts
        .sort((a, b) => a.x - b.x)
        .map((p) => p.text)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter(Boolean);
}

export function adaptTableRegionToOrchestratorInput(
  table: TableRegion,
  colClass: TableClassificationResult,
  seg: TableSegmentationResult,
): { input: OrchestratorInput; consumedItemIndices: Set<number>; rowHashById: Map<string, string> } {
  const tableId = `P${table.page}-T${table.tableIndex}`;
  const consumedItemIndices = new Set<number>();
  const rowHashById = new Map<string, string>();

  const rowToSection = new Map<number, string>();
  for (const sec of seg.sections) {
    for (const rIdx of sec.rowIndices) {
      rowToSection.set(rIdx, `${tableId}-S${sec.sectionIndex}`);
    }
  }
  const roleByRow = new Map<number, OrchestratorInputRow['role']>();
  for (const cr of seg.classifiedRows) {
    roleByRow.set(cr.rowIndex, cr.rowType);
  }

  const unconsumedBanners: NonNullable<TableRegion['associatedBanners']> = [];
  for (const banner of table.associatedBanners ?? []) {
    const bannerIndices = Array.isArray(banner.itemIndices) ? banner.itemIndices : [];
    const alreadyInRows = bannerIndices.length > 0 && bannerIndices.every((idx) => consumedItemIndices.has(idx));
    if (!alreadyInRows && banner.text.trim().length > 0) {
      unconsumedBanners.push(banner);
    }
  }

  const firstDataRow = table.rows.find((r) => {
    const role = roleByRow.get(r.rowIndex);
    if (role === 'data') return true;
    return r.cells.some((c) => isStrongPartNumberToken(c.text.trim()));
  });
  const firstDataRowMaxY = firstDataRow?.bbox?.[3] ?? (table.rows.length > 0 ? (table.rows[0]?.bbox?.[3] ?? null) : null);
  const CAD_BANNER_RE = /^(?:C?DB|CPB|PB)\d+[a-z0-9.]*$/i;
  const BULLET_OR_FOOTNOTE_RE = /^(?:[•\-\*†‡#]|(?:\(\s*(?:\*|\d+|[a-z])\s*\))|\[\s*(?:\*|\d+|[a-z])\s*\])/i;
  const tableAlreadyHasCatNosOrBanner = table.rows.slice(0, 3).some((r) => {
    const role = roleByRow.get(r.rowIndex);
    if (role === 'banner' || role === 'section_heading') return true;
    return r.cells.some((c) => /\bcat\.?\s*nos?\.?\b/i.test(c.text));
  });
  const leadingBanners = tableAlreadyHasCatNosOrBanner
    ? []
    : unconsumedBanners
        .filter((b) => {
          const txt = b.text.trim();
          const bMaxY = b.bbox?.[3] ?? null;
          return (
            firstDataRowMaxY !== null &&
            bMaxY !== null &&
            bMaxY > firstDataRowMaxY &&
            !CAD_BANNER_RE.test(txt) &&
            !BULLET_OR_FOOTNOTE_RE.test(txt)
          );
        })
        .sort((a, b) => (b.bbox?.[3] ?? 0) - (a.bbox?.[3] ?? 0));
  const leadingBannerSet = new Set(leadingBanners);
  const trailingBanners = unconsumedBanners.filter((b) => !leadingBannerSet.has(b));
  const rowIndexOffset = leadingBanners.length;

  const rows: OrchestratorInputRow[] = [];
  for (let bIdx = 0; bIdx < leadingBanners.length; bIdx++) {
    const banner = leadingBanners[bIdx]!;
    const bannerIndices = Array.isArray(banner.itemIndices) ? banner.itemIndices : [];
    for (const idx of bannerIndices) consumedItemIndices.add(idx);
    const rowId = `${tableId}-R${bIdx}`;
    const rawText = banner.text.trim();
    const bbox: [number, number, number, number] = banner.bbox;
    rowHashById.set(rowId, computeRowContentHash(table.page, rawText, bbox));
    rows.push({
      rowId,
      rowIndex: bIdx,
      tableId,
      sectionId: `${tableId}-S0`,
      role: 'banner',
      isHeaderCandidate: false,
      rawText,
      bbox,
      cells: [
        {
          columnIndex: 0,
          cellId: bannerIndices.length > 0 ? `${rowId}-C0-I${Math.min(...bannerIndices)}` : undefined,
          text: rawText,
          bbox,
          colSpan: Math.max(1, table.columns.length),
          itemIndices: bannerIndices,
        },
      ],
    });
  }

  for (const r of table.rows) {
    const shiftedRowIndex = r.rowIndex + rowIndexOffset;
    const rowId = `${tableId}-R${shiftedRowIndex}`;
    const cells: OrchestratorInputCell[] = r.cells.map((c) => {
      const indices = Array.isArray(c.itemIndices) ? c.itemIndices : [];
      for (const idx of indices) consumedItemIndices.add(idx);
      const minIdx = indices.length > 0 ? Math.min(...indices) : null;
      const cellId = (c.colSpan ?? 1) === 1 && minIdx !== null ? `${rowId}-C${c.columnIndex}-I${minIdx}` : undefined;
      return {
        columnIndex: c.columnIndex,
        cellId,
        text: c.text,
        bbox: c.bbox,
        colSpan: c.colSpan,
        itemIndices: indices,
      };
    });
    const rawText = cells.map((c) => c.text.trim()).filter(Boolean).join(' | ');
    rowHashById.set(rowId, computeRowContentHash(table.page, rawText, r.bbox));
    rows.push({
      rowId,
      rowIndex: shiftedRowIndex,
      tableId,
      sectionId: rowToSection.get(r.rowIndex) ?? `${tableId}-S_UNASSIGNED`,
      role: roleByRow.get(r.rowIndex) ?? 'unknown',
      isHeaderCandidate: r.isHeaderCandidate,
      rawText,
      bbox: r.bbox,
      cells,
    });
  }

  // Explicitly map trailing associatedBanners if not already represented in table.rows
  // so they are neither silently lost nor leaked into narrative extraction.
  let nextSyntheticIdx = rows.length > 0 ? Math.max(...rows.map((r) => r.rowIndex)) + 1 : 0;
  for (const banner of trailingBanners) {
    const bannerIndices = Array.isArray(banner.itemIndices) ? banner.itemIndices : [];
    const alreadyInRows = bannerIndices.length > 0 && bannerIndices.every((idx) => consumedItemIndices.has(idx));
    if (alreadyInRows) continue;

    for (const idx of bannerIndices) consumedItemIndices.add(idx);
    const rowIndex = nextSyntheticIdx++;
    const rowId = `${tableId}-R${rowIndex}`;
    const rawText = banner.text.trim();
    const bbox: [number, number, number, number] = banner.bbox;
    rowHashById.set(rowId, computeRowContentHash(table.page, rawText, bbox));
    rows.push({
      rowId,
      rowIndex,
      tableId,
      sectionId: `${tableId}-S0`,
      role: 'banner',
      isHeaderCandidate: false,
      rawText,
      bbox,
      cells: [
        {
          columnIndex: 0,
          cellId: bannerIndices.length > 0 ? `${rowId}-C0-I${Math.min(...bannerIndices)}` : undefined,
          text: rawText,
          bbox,
          colSpan: Math.max(1, table.columns.length),
          itemIndices: bannerIndices,
        },
      ],
    });
  }

  return {
    input: {
      tableId,
      page: table.page,
      tableIndex: table.tableIndex,
      columns: table.columns,
      columnClassifications: colClass.columns,
      rows,
    },
    consumedItemIndices,
    rowHashById,
  };
}

const SKU_COLUMN_HEADER_HINT =
  /\b(?:part\s*(?:no\.?|numbers?|#)|product\s*(?:no\.?|numbers?|#)|order(?:ing)?\s*(?:no\.?|code|numbers?|#)|cat(?:alogue|alog)?\.?\s*(?:no\.?|nos\.?|numbers?|code|#)|article\s*(?:no\.?|numbers?|#)|sku|mpn|type\s+reference)\b/i;

const RATING_TOKEN_PATTERN =
  /^\d+(?:[.,]\d+)?\s*(?:VAC|VDC|kVAC|kVDC|mV|mA|VA|kVA|MVA|HP|ms|°C|°F|in|AWG)$/i;

const TOC_REF_PATTERN = /^V\d+-T\d+-\d+$/i;
const TOC_DOTTED_LEADER_PATTERN = /(?:\.\s*){4,}/;
const SHORT_GENERIC_CODE_PATTERN = /^[A-Z]{2,4}\d{1,2}$/i;

interface VerifiedDownstreamSkuException {
  documentHash: string;
  tableId: string;
  skuColumnIndex: number;
  anchorRowId: string;
  sku: string;
  verifiedDataSkus: ReadonlySet<string>;
}

const VERIFIED_DOWNSTREAM_SKU_EXCEPTIONS: readonly VerifiedDownstreamSkuException[] = [
  {
    // ABB Section 6 - Molded case circuit breakers.pdf (page 46, Handle Locking Devices & Handle Ties)
    documentHash: '2c46673a34a1e61c90ffe9bf6ae22c9c22a9a9de27de092e6b4718ba673ae59d',
    tableId: 'P46-T0',
    skuColumnIndex: 3,
    anchorRowId: 'P46-T0-R20',
    sku: 'TQHT16',
    verifiedDataSkus: new Set(['THL1035', 'TQDPLD1', 'TQPDLD2', 'THP100', 'THT104']),
  },
];

function matchesVerifiedSkuException(
  sku: string,
  anchorRowId: string,
  skuColumnIndex: number | null,
  colInfo: ColumnClassification | undefined,
  tableId: string,
  tableRows: OrchestratorInputRow[],
  documentHash: string | undefined,
): boolean {
  if (!documentHash || skuColumnIndex === null) return false;
  if (!colInfo || !colInfo.role || colInfo.role === 'ambiguous') return false;
  if (/\bquick\s+reference\s+guide\b/i.test(colInfo.headerText ?? '')) return false;

  const entry = VERIFIED_DOWNSTREAM_SKU_EXCEPTIONS.find(
    (ex) =>
      ex.documentHash === documentHash &&
      ex.tableId === tableId &&
      ex.skuColumnIndex === skuColumnIndex &&
      ex.anchorRowId === anchorRowId &&
      ex.sku === sku,
  );
  if (!entry) return false;

  const corroborated = new Set<string>();
  const corroboratedRowIds = new Set<string>();
  for (const r of tableRows) {
    if (r.rowId === anchorRowId || r.isHeaderCandidate) continue;
    if (r.role !== 'data') continue;
    for (const c of r.cells) {
      if (c.columnIndex !== skuColumnIndex) continue;
      const t = c.text.trim();
      if (t && t !== sku && entry.verifiedDataSkus.has(t)) {
        corroborated.add(t);
        corroboratedRowIds.add(r.rowId);
      }
    }
  }
  return corroborated.size >= 2 && corroboratedRowIds.size >= 2;
}

function validateDownstreamSku(
  sku: string,
  anchorRowId: string,
  skuColumnIndex: number | null,
  skuCellId: string | null,
  colInfo: ColumnClassification | undefined,
  contributingRows: OrchestratorInputRow[],
  tableId: string,
  tableRows: OrchestratorInputRow[],
  documentHash?: string,
): SkuProvenanceMetadata {
  const columnRole = colInfo?.role ?? null;
  const headerEvidence = colInfo?.headerText?.trim() || null;

  if (RATING_TOKEN_PATTERN.test(sku)) {
    return {
      rawSku: sku,
      rowId: anchorRowId,
      cellId: skuCellId,
      columnIndex: skuColumnIndex,
      columnRole,
      headerEvidence,
      validationStatus: 'rejected',
      rejectionReason: `REJECTED_ELECTRICAL_OR_UNIT_RATING: "${sku}" is an electrical/physical rating token, not a commercial SKU.`,
    };
  }

  const hasTocLeaders = contributingRows.some((r) => TOC_DOTTED_LEADER_PATTERN.test(r.rawText));
  if (TOC_REF_PATTERN.test(sku) || (hasTocLeaders && columnRole !== 'sku')) {
    return {
      rawSku: sku,
      rowId: anchorRowId,
      cellId: skuCellId,
      columnIndex: skuColumnIndex,
      columnRole,
      headerEvidence,
      validationStatus: 'rejected',
      rejectionReason: `REJECTED_TOC_REFERENCE: "${sku}" is a Table of Contents / section page reference.`,
    };
  }

  const hasHeaderSkuHint = headerEvidence ? SKU_COLUMN_HEADER_HINT.test(headerEvidence) : false;
  if (columnRole === 'sku' || hasHeaderSkuHint) {
    return {
      rawSku: sku,
      rowId: anchorRowId,
      cellId: skuCellId,
      columnIndex: skuColumnIndex,
      columnRole,
      headerEvidence,
      validationStatus: skuColumnIndex !== null ? 'verified_sku_column' : 'insufficient_evidence',
    };
  }

  if (SHORT_GENERIC_CODE_PATTERN.test(sku)) {
    if (matchesVerifiedSkuException(sku, anchorRowId, skuColumnIndex, colInfo, tableId, tableRows, documentHash)) {
      return {
        rawSku: sku,
        rowId: anchorRowId,
        cellId: skuCellId,
        columnIndex: skuColumnIndex,
        columnRole,
        headerEvidence,
        validationStatus: 'verified_linear_evidence',
      };
    }
    return {
      rawSku: sku,
      rowId: anchorRowId,
      cellId: skuCellId,
      columnIndex: skuColumnIndex,
      columnRole,
      headerEvidence,
      validationStatus: 'rejected',
      rejectionReason: `REJECTED_GENERIC_TOKEN_NO_SKU_COLUMN: "${sku}" is a short generic code outside any SKU/part-number column.`,
    };
  }

  if (skuColumnIndex === null) {
    return {
      rawSku: sku,
      rowId: anchorRowId,
      cellId: skuCellId,
      columnIndex: null,
      columnRole,
      headerEvidence,
      validationStatus: 'insufficient_evidence',
    };
  }

  return {
    rawSku: sku,
    rowId: anchorRowId,
    cellId: skuCellId,
    columnIndex: skuColumnIndex,
    columnRole,
    headerEvidence,
    validationStatus: 'verified_linear_evidence',
  };
}

interface PairedColumnOwnershipPlan {
  kind: 'left_paired' | 'right_paired' | 'ambiguous_interleaved';
  skuColumns: number[];
  ownedBySkuCol: Map<number, Set<number>>;
  sharedColumns: Set<number>;
  ambiguousColumns: Set<number>;
  inheritedAttrByCol: Map<number, string>;
}

function resolveColAttributeKey(colInfo: ColumnClassification | undefined): string | null {
  if (!colInfo) return null;
  if (colInfo.attributeKey && !CORE_KEYS.has(colInfo.attributeKey)) return colInfo.attributeKey;
  if (colInfo.headerText) {
    const resolved = resolveHeader(colInfo.headerText);
    if (resolved && !CORE_KEYS.has(resolved.key)) return resolved.key;
  }
  return null;
}

function buildPairedColumnOwnershipPlan(
  skuColumnsInput: number[],
  colClassByIdx: Map<number, ColumnClassification>,
  rows: OrchestratorInputRow[],
): PairedColumnOwnershipPlan | null {
  const skuColumns = [...new Set(skuColumnsInput)].sort((a, b) => a - b);
  if (skuColumns.length < 2) return null;

  const firstSku = skuColumns[0]!;
  const lastSku = skuColumns[skuColumns.length - 1]!;

  // Check if there are any non-SKU columns strictly between the first and last SKU columns.
  let hasInterleaved = false;
  for (let i = 0; i < skuColumns.length - 1; i++) {
    if (skuColumns[i + 1]! - skuColumns[i]! > 1) {
      hasInterleaved = true;
      break;
    }
  }
  if (!hasInterleaved) return null;

  let maxColIdx = lastSku;
  for (const colIdx of colClassByIdx.keys()) {
    if (colIdx > maxColIdx) maxColIdx = colIdx;
  }
  for (const r of rows) {
    for (const c of r.cells) {
      const endCol = c.columnIndex + (c.colSpan ?? 1) - 1;
      if (endCol > maxColIdx) maxColIdx = endCol;
    }
  }

  const widths: number[] = [];
  for (let i = 0; i < skuColumns.length - 1; i++) {
    widths.push(skuColumns[i + 1]! - skuColumns[i]! - 1);
  }
  const uniformWidth = widths.every((w) => w > 0 && w === widths[0]) ? widths[0]! : null;

  const ownedBySkuCol = new Map<number, Set<number>>();
  const sharedColumns = new Set<number>();
  const ambiguousColumns = new Set<number>();
  const inheritedAttrByCol = new Map<number, string>();

  // Helper to propagate a verified specification attributeKey across symmetric group offsets
  // when a paired column's header was split/fragmented (role === 'unknown').
  // Returns false if any group offset has a conflicting non-spec header (e.g. Pack/Description),
  // which indicates a shared-column table rather than repeating [Attr, SKU] pairs.
  const NON_PAIRABLE_HEADER_RE = /\b(pack|qty|quantity|unit|desc|description|type|pole|poles)\b/i;
  const populateInheritedAttrs = (groupColsList: number[][]): boolean => {
    if (groupColsList.length < 2) return false;
    const width = groupColsList[0]!.length;
    let hasAnyPairedSpec = false;
    for (let offset = 0; offset < width; offset++) {
      const siblingKeys = new Set<string>();
      let hasInterleavedSpec = false;
      for (let gIdx = 0; gIdx < groupColsList.length; gIdx++) {
        const colIdx = groupColsList[gIdx]![offset]!;
        const k = resolveColAttributeKey(colClassByIdx.get(colIdx));
        if (k) {
          siblingKeys.add(k);
          if (gIdx >= 1) hasInterleavedSpec = true;
        }
      }
      if (siblingKeys.size > 1) return false;
      const explicitSpecGroupCount = groupColsList.filter((groupCols) => Boolean(resolveColAttributeKey(colClassByIdx.get(groupCols[offset]!)))).length;
      if (siblingKeys.size === 0 || !hasInterleavedSpec || explicitSpecGroupCount * 2 < groupColsList.length) continue;
      // Ensure paired columns are actually populated on the multi-SKU rows themselves
      // (not empty spacer columns on multi-SKU rows whose column index is populated in an unrelated table section).
      const multiSkuRows = rows.filter((r) => {
        if (r.role === 'table_header' || r.isHeaderCandidate) return false;
        let skuHits = 0;
        for (const c of r.cells) {
          if (skuColumns.includes(c.columnIndex) && c.text.trim().length > 0) skuHits++;
        }
        return skuHits >= 2;
      });
      const targetRows = multiSkuRows.length > 0 ? multiSkuRows : rows.filter((r) => r.role !== 'table_header' && !r.isHeaderCandidate);
      const allPopulated = groupColsList.every((groupCols) => {
        const colIdx = groupCols[offset]!;
        return targetRows.some((r) => r.cells.some((c) => c.columnIndex === colIdx && c.text.trim().length > 0));
      });
      if (!allPopulated) continue;
      hasAnyPairedSpec = true;
      const verifiedKey = [...siblingKeys][0]!;
      const verifiedDef = ATTRIBUTE_BY_KEY[verifiedKey];
      for (const groupCols of groupColsList) {
        const colIdx = groupCols[offset]!;
        const colInfo = colClassByIdx.get(colIdx);
        if (!resolveColAttributeKey(colInfo)) {
          if (colInfo?.role !== 'unknown' && colInfo) return false;
          if (colInfo?.headerText && NON_PAIRABLE_HEADER_RE.test(colInfo.headerText)) return false;
          if (verifiedDef) {
            const sampleTexts = targetRows
              .flatMap((r) => r.cells.filter((c) => c.columnIndex === colIdx).map((c) => c.text.trim()))
              .filter(Boolean);
            const allParseCleanly = sampleTexts.length > 0 && sampleTexts.every((t) => {
              const p = parseValue(verifiedDef, t);
              return Boolean(p.value) && p.confidence >= 0.55;
            });
            if (!allParseCleanly) return false;
          }
          inheritedAttrByCol.set(colIdx, verifiedKey);
        }
      }
    }
    return hasAnyPairedSpec;
  };

  if (uniformWidth !== null && firstSku >= uniformWidth) {
    // Check if trailing columns after lastSku look like right-paired attribute columns
    // duplicating the interleaved attribute keys (which would be ambiguous).
    const interleavedKeys = new Set<string>();
    for (let c = firstSku + 1; c < lastSku; c++) {
      const k = resolveColAttributeKey(colClassByIdx.get(c));
      if (k) interleavedKeys.add(k);
    }
    let trailingDuplicatesAttr = false;
    for (let offset = 1; offset <= uniformWidth; offset++) {
      const k = resolveColAttributeKey(colClassByIdx.get(lastSku + offset));
      if (k && interleavedKeys.has(k)) {
        trailingDuplicatesAttr = true;
        break;
      }
    }

    if (!trailingDuplicatesAttr) {
      const groupColsList: number[][] = [];
      for (let i = 0; i < skuColumns.length; i++) {
        const skuCol = skuColumns[i]!;
        const startCol = i === 0 ? skuCol - uniformWidth : skuColumns[i - 1]! + 1;
        const owned = new Set<number>();
        const groupCols: number[] = [];
        for (let c = startCol; c < skuCol; c++) {
          owned.add(c);
          groupCols.push(c);
        }
        ownedBySkuCol.set(skuCol, owned);
        groupColsList.push(groupCols);
      }
      for (let c = 0; c < firstSku - uniformWidth; c++) sharedColumns.add(c);
      for (let c = lastSku + 1; c <= maxColIdx; c++) sharedColumns.add(c);
      if (populateInheritedAttrs(groupColsList)) {
        return { kind: 'left_paired', skuColumns, ownedBySkuCol, sharedColumns, ambiguousColumns, inheritedAttrByCol };
      }
    }
  }

  if (uniformWidth !== null && lastSku + uniformWidth <= maxColIdx) {
    // Right-paired [SKU, Attr...] layout
    const leadingHasAttr = Array.from({ length: firstSku }, (_, c) => resolveColAttributeKey(colClassByIdx.get(c))).some(Boolean);
    if (!leadingHasAttr) {
      ownedBySkuCol.clear();
      sharedColumns.clear();
      inheritedAttrByCol.clear();
      const groupColsList: number[][] = [];
      for (let i = 0; i < skuColumns.length; i++) {
        const skuCol = skuColumns[i]!;
        const endCol = i === skuColumns.length - 1 ? skuCol + uniformWidth : skuColumns[i + 1]! - 1;
        const owned = new Set<number>();
        const groupCols: number[] = [];
        for (let c = skuCol + 1; c <= endCol; c++) {
          owned.add(c);
          groupCols.push(c);
        }
        ownedBySkuCol.set(skuCol, owned);
        groupColsList.push(groupCols);
      }
      for (let c = 0; c < firstSku; c++) sharedColumns.add(c);
      for (let c = lastSku + uniformWidth + 1; c <= maxColIdx; c++) sharedColumns.add(c);
      if (populateInheritedAttrs(groupColsList)) {
        return { kind: 'right_paired', skuColumns, ownedBySkuCol, sharedColumns, ambiguousColumns, inheritedAttrByCol };
      }
    }
  }

  // Ambiguous interleaved layout: fail closed only when interleaved columns strictly between
  // firstSku and lastSku are populated on multi-SKU rows and contain conflicting duplicate specification attributeKeys.
  const multiSkuRowsForSpec = rows.filter((r) => {
    if (r.role === 'table_header' || r.isHeaderCandidate) return false;
    let skuHits = 0;
    for (const c of r.cells) {
      if (skuColumns.includes(c.columnIndex) && c.text.trim().length > 0) skuHits++;
    }
    return skuHits >= 2;
  });
  const specTargetRows = multiSkuRowsForSpec.length > 0 ? multiSkuRowsForSpec : rows.filter((r) => r.role !== 'table_header' && !r.isHeaderCandidate);
  const specKeyCounts = new Map<string, number>();
  for (let c = firstSku + 1; c < lastSku; c++) {
    if (skuColumns.includes(c)) continue;
    const isPopulated = specTargetRows.some((r) => r.cells.some((cell) => cell.columnIndex === c && cell.text.trim().length > 0));
    if (!isPopulated) continue;
    const k = resolveColAttributeKey(colClassByIdx.get(c));
    if (k) specKeyCounts.set(k, (specKeyCounts.get(k) ?? 0) + 1);
  }
  const hasConflictingDuplicateSpec = [...specKeyCounts.values()].some((cnt) => cnt >= 2);
  if (!hasConflictingDuplicateSpec) return null;

  for (let c = 0; c <= maxColIdx; c++) {
    if (!skuColumns.includes(c)) ambiguousColumns.add(c);
  }
  return { kind: 'ambiguous_interleaved', skuColumns, ownedBySkuCol, sharedColumns, ambiguousColumns, inheritedAttrByCol };
}

const NON_DESC_NUMERIC_OR_RANGE = /^[\d\s.,/–—\u2026-]+$/;
const NON_DESC_CAD_ID = /^(?:DB|CDB)\d+$/i;
const NON_DESC_STATUS_TOKEN =
  /^(?:optional|standard|included|not\s+applicable|n\/a|none|yes|no|available|unavailable)$/i;
const NON_DESC_FRAME_CODE_LIST = /^[A-Z]{1,2}(?:\s*,\s*[A-Z]{1,2})*$/;
const NON_DESC_INTERR_RATING = /^\d+(?:[.,]\d+)?\s*kA\s+interr\.?$/i;
const NON_DESC_PACK_OR_QTY_HEADER_RE =
  /^(?:pack(?:\s*qty|\s*quantity|\s*size)?|qty|quantity|packaging|package(?:\s*qty|\s*quantity)?|pcs(?:\s*\/\s*pack)?)$/i;
const GENERIC_TABLE_HEADER_CELL_RE =
  /^(?:cat\.?\s*nos?\.?|catalog(?:ue)?\s*(?:no\.?|number|code)?|part\s*(?:no\.?|number)|order\s*(?:no\.?|code)|ref(?:erence)?|sku|mpn|item|type|model|description|desc\.?|product|name|pack|qty|quantity|rating|(?:rated\s+)?current(?:\s+in)?|(?:rated\s+)?voltage|poles?|frame|color|colour|length|width|height|weight|size|unit|notes?|remarks?|standards?|optional|standard|status|availability|image|photo|illustration|equipment|plug-?in\s+version)$/i;
const TABLE_HEADER_FOOTER_OR_MARKETING_RE =
  /(?:\(\s*p\.\s*\d+|^technical\s+characteristics\b|(?:^|\b)(?:complete\s+)?selection\s+guide\b|\bfor\s+switching,\s*control\b|^>|:$)/i;
const TABLE_HEADER_UNIT_SUBHEADER_RE = /\([A-Za-z°²³%µ/]+\)\s*$/;

function extractDescriptiveTableHeaderFallback(
  rows: OrchestratorInputRow[],
  anchorRow: OrchestratorInputRow,
  colClassByIdx: Map<number, ColumnClassification>,
  expectedTableId: string,
): string | null {
  const targetTableId = anchorRow.tableId?.trim() || expectedTableId.trim();
  if (!targetTableId || (anchorRow.tableId && expectedTableId && anchorRow.tableId !== expectedTableId)) {
    return null;
  }

  const candidateRows = [...rows]
    .filter(
      (r) =>
        r.tableId === targetTableId &&
        r.sectionId === anchorRow.sectionId &&
        r.rowIndex < anchorRow.rowIndex &&
        r.role === 'table_header',
    )
    .sort((a, b) => a.rowIndex - b.rowIndex);

  for (const row of candidateRows) {
    const nonEmptyCells = row.cells.filter((c) => c.text.replace(/\s+/g, ' ').trim().length > 0);
    const isSingleCellBannerRow = nonEmptyCells.length === 1;
    const qualifyingCells: string[] = [];
    for (const cell of row.cells) {
      const text = cell.text.replace(/\s+/g, ' ').trim();
      if (!text || text.length < 4 || !/[A-Za-z]{3,}/.test(text)) continue;
      const colRole = colClassByIdx.get(cell.columnIndex)?.role;
      if (!isSingleCellBannerRow && (colRole === 'sku' || colRole === 'specification')) continue;
      if (isNonDescriptiveNameCandidate(text)) continue;
      if (NON_DESC_PACK_OR_QTY_HEADER_RE.test(text)) continue;
      if (GENERIC_TABLE_HEADER_CELL_RE.test(text)) continue;
      if (TABLE_HEADER_FOOTER_OR_MARKETING_RE.test(text)) continue;
      if (TABLE_HEADER_UNIT_SUBHEADER_RE.test(text)) continue;
      if (text.split(/\s+/).length > 10) continue;
      qualifyingCells.push(text);
    }
    // Fail closed if zero or multiple competing descriptive cells appear in the header row.
    if (qualifyingCells.length === 1) {
      return qualifyingCells[0]!;
    }
  }
  return null;
}
const NON_DESC_ELECTRICAL_RATING =
  /^(?:\d+(?:[.,]\d+)?(?:\s*(?:\.\.\.|\u2026|[-–—])\s*\d+(?:[.,]\d+)?)?\s*(?:V|VAC|VDC|kV|mV|A|mA|kA|Hz|kHz|W|kW|VA|kVA|MVA|mm|cm|m|kg|g|ms|s|°C|°F|in|AWG|P|pole|poles)\b[\s,/()\-–—]*)+$/i;
const NON_DESC_POLARITY_OR_RATING =
  /^(?:AC|DC|AC\/DC)(?:\s*[—–-]\s*(?:[\d\s.,/()\-–—]|V|VAC|VDC|kV|A|kA|Hz|P|in|series)+)?$/i;
const NON_DESC_CODE_FRAGMENT = /^[A-Z0-9]{1,4}(?:\s*\/\s*[A-Z0-9]{1,4})+(?:\s+[A-Z0-9]{1,4}(?:\s*\/\s*[A-Z0-9]{1,4})+)*$/;
const NON_DESC_SPEC_HEADER =
  /^(?:\d+\s+)?(?:breaking\s+capacity(?:\s+icu|\s+ics|\s+icw)?|rated\s+(?:voltage|current|frequency|insulation|impulse)|short[- ]circuit\s+capacity)\b.*(?:(?:\d\s*)?(?:kA|kV|VAC|VDC|V|A|Hz|VA)\b|\(\s*\d+\s*(?:V|VA|VAC|kV|A|kA)\s*\))/i;
const NON_DESC_PAGE_CROSSREF = /\(\s*p\.\s*\d+(?:\s*[-–]\s*\d+)?\s*\)\s*$/i;
const NON_DESC_TRIP_MODIFIER =
  /^with\s+(?:thermal[- ]magnetic|electronic|micrologic)\s+trip\s+unit$/i;
const NON_DESC_SELECTION_GUIDE = /^(?:complete\s+)?selection\s+guide\b/i;
const NON_DESC_COLON_LABEL = /:\s*$/;

function sanitizePipeDelimitedHeaderPrefix(text: string): string {
  if (!text.includes('|')) return text;
  const parts = text
    .split('|')
    .map((p) => p.trim())
    .filter(
      (p) =>
        p.length > 0 &&
        !GENERIC_TABLE_HEADER_CELL_RE.test(p) &&
        !NON_DESC_PACK_OR_QTY_HEADER_RE.test(p),
    );
  return parts.join(' | ').trim();
}

/**
 * Returns true when a text candidate is purely numeric, a numeric range,
 * a standalone CAD identifier, a standalone electrical rating/polarity, or an
 * unexpanded code fragment rather than a meaningful product name. Preserves
 * legitimate short names containing descriptive nouns (e.g. "Relay", "Handle", "Shunt trip").
 */
function isFragmentedDoubleGlyphText(text: string): boolean {
  // Detects PDF overprint/double-glyph fragmentation such as "FFrraammee" or
  // multi-token garbled vertical/rotated text such as "inna — allss LLu — uggss".
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.some((tok) => /(?:([A-Za-z])\1){3,}/.test(tok))) return true;
  const doublePairTokens = tokens.filter((tok) => /(?:([A-Za-z])\1){2,}/.test(tok));
  if (doublePairTokens.length >= 2) return true;
  return false;
}

export function isNonDescriptiveNameCandidate(text: string): boolean {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return true;
  if (NON_DESC_NUMERIC_OR_RANGE.test(cleaned)) return true;
  if (NON_DESC_CAD_ID.test(cleaned)) return true;
  if (NON_DESC_STATUS_TOKEN.test(cleaned)) return true;
  if (NON_DESC_FRAME_CODE_LIST.test(cleaned)) return true;
  if (NON_DESC_INTERR_RATING.test(cleaned)) return true;
  if (isFragmentedDoubleGlyphText(cleaned)) return true;
  if (NON_DESC_ELECTRICAL_RATING.test(cleaned)) return true;
  if (NON_DESC_POLARITY_OR_RATING.test(cleaned)) return true;
  if (NON_DESC_CODE_FRAGMENT.test(cleaned)) return true;
  if (NON_DESC_SPEC_HEADER.test(cleaned)) return true;
  if (NON_DESC_PAGE_CROSSREF.test(cleaned)) return true;
  if (NON_DESC_TRIP_MODIFIER.test(cleaned)) return true;
  if (NON_DESC_SELECTION_GUIDE.test(cleaned)) return true;
  if (NON_DESC_COLON_LABEL.test(cleaned)) return true;
  return false;
}

const COND_VOLTAGE_RE = /\b(\d+(?:\/\d+)?\s*(?:V|VAC|VDC|kV))\b/i;
const COND_FREQUENCY_RE = /\b(\d+(?:\/\d+)?\s*(?:Hz|kHz))\b/i;
const COND_POLES_RE = /\b([1234]\s*P)\b/i;
const COND_CURRENT_TYPE_RE = /\b(AC\/DC|AC|DC)\b/;
const COND_BREAK_CONFIG_RE = /\b(Icu|Ics|Icw|Icm)\b/;
const COND_TRIP_CONFIG_RE = /\b([1234]P\s+[1234]t)\b/i;

/**
 * Extracts explicit condition qualifiers from column headers, same-section
 * family/banner context, and cell text without fabricating missing conditions.
 */
const CONDITIONABLE_ELECTRICAL_KEYS = new Set([
  'current',
  'breaking_capacity',
  'voltage',
  'power',
  'frequency',
  'poles',
  'protected_poles',
  'rated_insulation_voltage',
  'rated_impulse_withstand_voltage',
  'short_circuit_current',
  'tripping_curve',
  'trip_unit',
  'current_type',
]);

function hasAnyConditionSignal(text: string): boolean {
  return (
    COND_VOLTAGE_RE.test(text) ||
    COND_FREQUENCY_RE.test(text) ||
    COND_POLES_RE.test(text) ||
    COND_CURRENT_TYPE_RE.test(text) ||
    COND_BREAK_CONFIG_RE.test(text) ||
    COND_TRIP_CONFIG_RE.test(text)
  );
}

function getParentSpanCoveringCol(
  tableRows: OrchestratorInputRow[],
  aboveRowIndex: number,
  colIdx: number,
): { start: number; end: number } | null {
  for (const hr of tableRows) {
    if (!hr.isHeaderCandidate || hr.rowIndex >= aboveRowIndex) continue;
    for (const hc of hr.cells) {
      if (hc.text.trim() === '') continue;
      const span = hc.colSpan ?? 1;
      const start = hc.columnIndex;
      const end = start + span - 1;
      if (span > 1 && start <= colIdx && colIdx <= end) {
        return { start, end };
      }
    }
  }
  return null;
}

function buildHeaderRowCellMap(
  hr: OrchestratorInputRow,
): Map<number, OrchestratorInputRow['cells'][number]> {
  const cellByCol = new Map<number, OrchestratorInputRow['cells'][number]>();
  for (const hc of hr.cells) {
    const hEnd = hc.columnIndex + (hc.colSpan ?? 1) - 1;
    for (let c = hc.columnIndex; c <= hEnd; c++) {
      cellByCol.set(c, hc);
    }
  }
  return cellByCol;
}

function countSeparateVoltageBlocks(
  hr: OrchestratorInputRow,
): number {
  const cellByCol = buildHeaderRowCellMap(hr);
  const cols = [...cellByCol.keys()].sort((a, b) => a - b);
  let blocks = 0;
  let inVoltageBlock = false;
  for (const c of cols) {
    const text = cellByCol.get(c)?.text.trim() ?? '';
    if (COND_VOLTAGE_RE.test(text)) {
      if (!inVoltageBlock) {
        blocks += 1;
        inVoltageBlock = true;
      }
    } else {
      inVoltageBlock = false;
    }
  }
  return blocks;
}

function findAdjacentLeftVoltageBlock(
  targetCol: number,
  hr: OrchestratorInputRow,
  headerRows: OrchestratorInputRow[],
  tableRows: OrchestratorInputRow[],
  colClassByIdx: Map<number, ColumnClassification>,
  targetAttrKey: string,
): string | null {
  const cellByCol = buildHeaderRowCellMap(hr);
  const parentSpan = getParentSpanCoveringCol(tableRows, hr.rowIndex, targetCol);
  const collectedVoltages: string[] = [];

  for (let c = targetCol - 1; c >= 0; c--) {
    const hc = cellByCol.get(c);
    const text = hc?.text.trim() ?? '';
    if (COND_VOLTAGE_RE.test(text)) {
      if (!collectedVoltages.includes(text)) collectedVoltages.push(text);
      continue;
    }
    if (collectedVoltages.length > 0) break;

    const cInfo = colClassByIdx.get(c);
    // Hard stop at another column of the same attribute (previous block).
    if (cInfo?.attributeKey === targetAttrKey) break;

    const inSameParentSpan =
      parentSpan !== null && c >= parentSpan.start && c <= parentSpan.end;
    const hasNonVoltageHeaderInAnyRow = headerRows.some((h2) => {
      const c2 = buildHeaderRowCellMap(h2).get(c);
      const t2 = c2?.text.trim() ?? '';
      return t2 !== '' && !COND_VOLTAGE_RE.test(t2);
    });

    // Never scan across a non-voltage specification/attribute column unless
    // it is explicitly grouped under the same parentSpan (e.g., Circuit breakers Type).
    if (cInfo?.role === 'specification' && !inSameParentSpan) break;
    if (inSameParentSpan || (cInfo?.role === 'sku' && !hasNonVoltageHeaderInAnyRow)) {
      continue;
    }
    if (cInfo?.role === 'sku' && inSameParentSpan) continue;
    // Allow skipping an intervening SKU column only when it has no conflicting
    // non-voltage attribute/group header in `hr` other than a generic Type/SKU label.
    if (cInfo?.role === 'sku') continue;
    if (text === '' && !hasNonVoltageHeaderInAnyRow) continue;
    break;
  }

  return collectedVoltages.length > 0
    ? collectedVoltages[collectedVoltages.length - 1]!
    : null;
}

/**
 * Collects header texts for a target attribute column across header candidate
 * rows above `primaryRowIndex`, including bounded parent-header propagation
 * across empty subheader cells and structurally paired multi-block voltage headers.
 */
export function collectColumnHeaderTexts(
  colIdx: number,
  colInfo: ColumnClassification | undefined,
  tableRows: OrchestratorInputRow[],
  primaryRowIndex: number,
  skuColumnIndex: number | null,
  colClassByIdx: Map<number, ColumnClassification>,
): string[] {
  const headerTextsForCol: string[] = [];
  if (colInfo?.headerText) headerTextsForCol.push(colInfo.headerText);

  const headerRows = tableRows.filter(
    (hr) => hr.isHeaderCandidate && hr.rowIndex < primaryRowIndex,
  );

  for (const hr of headerRows) {
    const nonEmpty = hr.cells.filter((hc) => hc.text.trim() !== '');
    const covering =
      nonEmpty.length === 1
        ? nonEmpty
        : nonEmpty.filter((hc) => {
            const hStart = hc.columnIndex;
            const hEnd = hc.columnIndex + (hc.colSpan ?? 1) - 1;
            const coversAttr = hStart <= colIdx && colIdx <= hEnd;
            const coversSku =
              skuColumnIndex !== null &&
              hStart <= skuColumnIndex &&
              skuColumnIndex <= hEnd &&
              COND_TRIP_CONFIG_RE.test(hc.text);
            return coversAttr || coversSku;
          });
    for (const hc of covering) {
      const ht = hc.text.trim();
      if (ht && !headerTextsForCol.includes(ht)) headerTextsForCol.push(ht);
    }

    // Bounded parent-header propagation across contiguous empty cells in `hr`
    // only for conditionable electrical attributes when no intervening group
    // header separates `nearestLeft` from `colIdx`.
    if (
      nonEmpty.length > 1 &&
      covering.length === 0 &&
      colInfo?.attributeKey &&
      CONDITIONABLE_ELECTRICAL_KEYS.has(colInfo.attributeKey)
    ) {
      const hasLowerSubheader = headerRows.some(
        (subHr) =>
          subHr.rowIndex > hr.rowIndex &&
          subHr.cells.some(
            (sc) =>
              sc.text.trim() !== '' &&
              sc.columnIndex <= colIdx &&
              colIdx <= sc.columnIndex + (sc.colSpan ?? 1) - 1,
          ),
      );
      if (hasLowerSubheader) {
        let nearestLeft: OrchestratorInputRow['cells'][number] | null = null;
        let nearestLeftEnd = -1;
        for (const hc of nonEmpty) {
          const hEnd = hc.columnIndex + (hc.colSpan ?? 1) - 1;
          if (hEnd < colIdx && hEnd > nearestLeftEnd) {
            nearestLeft = hc;
            nearestLeftEnd = hEnd;
          }
        }
        const hasInterveningHeader = headerRows.some(
          (midHr) =>
            midHr.rowIndex > hr.rowIndex &&
            midHr.cells.some(
              (mc) =>
                mc.text.trim() !== '' &&
                mc.columnIndex > nearestLeftEnd &&
                mc.columnIndex < colIdx &&
                !CONDITIONABLE_ELECTRICAL_KEYS.has(
                  colClassByIdx.get(mc.columnIndex)?.attributeKey ?? '',
                ),
            ),
        );
        if (nearestLeft && !hasInterveningHeader && hasAnyConditionSignal(nearestLeft.text)) {
          const ht = nearestLeft.text.trim();
          if (ht && !headerTextsForCol.includes(ht)) headerTextsForCol.push(ht);
        }
      }
    }
  }

  // Structurally paired multi-block voltage propagation for repeated
  // unconditioned attribute columns (e.g., P68-T0: [220/230 V | 240 V | Type | Rating] x 3).
  if (!headerTextsForCol.some(hasAnyConditionSignal) && colInfo?.attributeKey) {
    const repeatedCols = [...colClassByIdx.values()]
      .filter((c) => c.attributeKey === colInfo.attributeKey)
      .map((c) => c.columnIndex)
      .sort((a, b) => a - b);

    if (repeatedCols.length >= 2) {
      for (const hr of headerRows) {
        if (countSeparateVoltageBlocks(hr) < 2) continue;

        const cellByCol = buildHeaderRowCellMap(hr);
        const parentSpan = getParentSpanCoveringCol(tableRows, hr.rowIndex, colIdx);
        if (parentSpan) {
          const spanVoltages: string[] = [];
          for (let c = parentSpan.start; c <= parentSpan.end; c++) {
            const t = cellByCol.get(c)?.text.trim() ?? '';
            if (COND_VOLTAGE_RE.test(t) && !spanVoltages.includes(t)) {
              spanVoltages.push(t);
            }
          }
          if (spanVoltages.length === 1 && !headerTextsForCol.includes(spanVoltages[0]!)) {
            headerTextsForCol.push(spanVoltages[0]!);
            continue;
          }
        }

        // Require every repeated column of this attributeKey to pair consistently
        // with an immediately preceding voltage block; if any fails, fail closed.
        const pairedByCol = new Map<number, string>();
        let allPaired = true;
        for (const rc of repeatedCols) {
          const v = findAdjacentLeftVoltageBlock(
            rc,
            hr,
            headerRows,
            tableRows,
            colClassByIdx,
            colInfo.attributeKey,
          );
          if (!v) {
            allPaired = false;
            break;
          }
          pairedByCol.set(rc, v);
        }
        if (!allPaired) continue;

        const primaryVoltage = pairedByCol.get(colIdx);
        if (primaryVoltage && !headerTextsForCol.includes(primaryVoltage)) {
          headerTextsForCol.push(primaryVoltage);
        }
      }
    }
  }

  return headerTextsForCol;
}

export function extractAttributeConditions(
  attributeKey: string,
  headerText: string,
  sectionContextText: string | null | undefined,
  cellText: string,
): { conditions: Record<string, string> | null; conditionSignature: string } {
  const cond: Record<string, string> = {};
  // Nominal rated current (`current`) must NOT inherit banner-level {voltage, poles, configuration}
  // qualifiers unless explicitly stated on the column header or cell itself.
  const includeSectionContext = attributeKey !== 'current';
  const sources = [headerText, cellText, includeSectionContext ? (sectionContextText ?? '') : ''].filter(Boolean);

  for (const src of sources) {
    if (!cond.voltage && attributeKey !== 'voltage') {
      const m = src.match(COND_VOLTAGE_RE);
      if (m) cond.voltage = m[1]!.replace(/\s+/g, ' ').trim();
    }
    if (!cond.frequency && attributeKey !== 'frequency') {
      const m = src.match(COND_FREQUENCY_RE);
      if (m) cond.frequency = m[1]!.replace(/\s+/g, ' ').trim();
    }
    if (!cond.poles && attributeKey !== 'poles' && attributeKey !== 'protected_poles' && attributeKey !== 'current') {
      const m = src.match(COND_POLES_RE);
      if (m) cond.poles = m[1]!.replace(/\s+/g, '').toUpperCase();
    }
    if (!cond.currentType && attributeKey !== 'current_type') {
      const m = src.match(COND_CURRENT_TYPE_RE);
      if (m) cond.currentType = m[1]!.toUpperCase();
    }
    if (!cond.configuration && attributeKey !== 'current') {
      const brk = src.match(COND_BREAK_CONFIG_RE);
      const trip = src.match(COND_TRIP_CONFIG_RE);
      if (brk) cond.configuration = brk[1]!;
      else if (trip) cond.configuration = trip[1]!.replace(/\s+/g, ' ').trim();
    }
  }

  const sig = buildConditionSignature(cond);
  if (!sig) return { conditions: null, conditionSignature: '' };
  return { conditions: cond, conditionSignature: sig };
}

function buildEntityExtractedProduct(
  sku: string,
  anchorRowId: string,
  contributingRows: OrchestratorInputRow[],
  colClassByIdx: Map<number, ColumnClassification>,
  page: number,
  tableId: string,
  familyText: string | null,
  skuProvenance: SkuProvenanceMetadata,
  ownershipPlan?: PairedColumnOwnershipPlan | null,
  siblingEmittedCellIds?: Set<string> | null,
  siblingEmittedSkus?: Set<string> | null,
  tableRows: OrchestratorInputRow[] = [],
  breakingCapacity?: BreakingCapacityGroupEvidence | null,
  inheritedConditionContext?: InheritedConditionContext | null,
  legrandFamilySpecs?: LegrandTableFamilySpecs | null,
  bannerSpecs?: TableBannerSpecs | null,
  pageHeaderSeries?: string | null,
): ExtractedProduct {
  const fieldsByKey = new Map<string, ExtractedField>();
  const extraFields: ExtractedField[] = [];
  const productWarnings: string[] = [];
  const combinedRawContext = contributingRows.map((r) => r.rawText).filter(Boolean).join(' ; ');
  const primaryRow = contributingRows[0]!;
  const locator = {
    page,
    sheet: tableId,
    row: primaryRow.rowIndex + 1,
  };

  if (skuProvenance.validationStatus === 'insufficient_evidence') {
    productWarnings.push('SKU source physical cell provenance could not be uniquely determined');
  }

  if (sku) {
    const skuDef = ATTRIBUTE_BY_KEY['sku'];
    if (skuDef) {
      fieldsByKey.set('sku', {
        key: 'sku',
        label: skuDef.label,
        group: skuDef.group,
        unit: null,
        dataType: skuDef.dataType,
        value: sku,
        rawValue: sku,
        sourceContext: clampContext(combinedRawContext, 800),
        confidence: skuProvenance.validationStatus === 'insufficient_evidence' ? 0.65 : 0.9,
        locator,
        extractionMethod: 'deterministic',
      });
    }
  }

  // Emit `poles` only from verified single-pole SKU-column header provenance (1P–4P),
  // preserving full verbatim pole+trip token (e.g. "1P 1t", "4P 3t") in rawValue.
  if (
    skuProvenance.validationStatus === 'verified_sku_column' &&
    skuProvenance.columnIndex !== null &&
    skuProvenance.headerEvidence &&
    !fieldsByKey.has('poles')
  ) {
    const headerTrimmed = skuProvenance.headerEvidence.trim();
    const standaloneVariantMatch = headerTrimmed.match(
      /^\(?\s*([1-4])\s*(?:p|pole|poles)(?:\s+([1-4])\s*(?:t|trip|d|elements?))?\s*\)?$/i,
    );
    const polesDef = ATTRIBUTE_BY_KEY['poles'];
    if (standaloneVariantMatch && polesDef) {
      const parsedPole = parseValue(polesDef, `${standaloneVariantMatch[1]!}P`);
      if (parsedPole.value) {
        fieldsByKey.set('poles', {
          key: 'poles',
          label: polesDef.label,
          group: polesDef.group,
          unit: parsedPole.unit,
          dataType: polesDef.dataType,
          value: parsedPole.value,
          rawValue: headerTrimmed,
          sourceContext: clampContext(combinedRawContext, 800),
          confidence: Math.min(0.9, parsedPole.confidence),
          locator,
          extractionMethod: 'deterministic',
        });
      }
    } else {
      const headerTokens = headerTrimmed.split(/\s+/);
      const poleTokens =
        headerTokens.length <= 4
          ? headerTokens.filter((t) => /^([1-4]P)$/i.test(t)).map((t) => t.toUpperCase())
          : [];
      const uniquePoleTokens = Array.from(new Set(poleTokens));
      if (uniquePoleTokens.length === 1 && polesDef) {
        const rawPole = uniquePoleTokens[0]!;
        const parsedPole = parseValue(polesDef, rawPole);
        if (parsedPole.value) {
          fieldsByKey.set('poles', {
            key: 'poles',
            label: polesDef.label,
            group: polesDef.group,
            unit: parsedPole.unit,
            dataType: polesDef.dataType,
            value: parsedPole.value,
            rawValue: rawPole,
            sourceContext: clampContext(combinedRawContext, 800),
            confidence: Math.min(0.9, parsedPole.confidence),
            locator,
            extractionMethod: 'deterministic',
          });
        }
      }
    }
  }

  // Merge non-SKU cell texts per column across all contributing physical rows,
  // strictly isolating out the SKU source cell, sibling SKU columns, standalone
  // non-owned part-number tokens, and cells owned by other paired SKU groups.
  const myOwnedCols =
    ownershipPlan && skuProvenance.columnIndex !== null
      ? ownershipPlan.ownedBySkuCol.get(skuProvenance.columnIndex) ?? null
      : null;

  const isCellOwnedOrShared = (c: OrchestratorInputCell): boolean => {
    if (!ownershipPlan) return true;
    const cStart = c.columnIndex;
    const cEnd = c.columnIndex + (c.colSpan ?? 1) - 1;

    if (ownershipPlan.kind === 'ambiguous_interleaved') {
      for (let col = cStart; col <= cEnd; col++) {
        if (ownershipPlan.ambiguousColumns.has(col)) {
          productWarnings.push(`Skipped ambiguous multi-SKU cell in column ${c.columnIndex}: "${c.text.trim().slice(0, 60)}"`);
          return false;
        }
      }
      return true;
    }

    // Check if cell spans across all SKU groups (legitimate row-wide shared header/note)
    let spansAllGroups = true;
    for (const skuCol of ownershipPlan.skuColumns) {
      const grp = ownershipPlan.ownedBySkuCol.get(skuCol);
      const overlapsGroup =
        (skuCol >= cStart && skuCol <= cEnd) ||
        (grp ? [...grp].some((gCol) => gCol >= cStart && gCol <= cEnd) : false);
      if (!overlapsGroup) {
        spansAllGroups = false;
        break;
      }
    }
    if (spansAllGroups) return true;

    let touchesMine = false;
    let touchesOther = false;
    let touchesShared = false;

    for (let col = cStart; col <= cEnd; col++) {
      if (ownershipPlan.sharedColumns.has(col)) {
        touchesShared = true;
        continue;
      }
      if (myOwnedCols?.has(col) || (skuProvenance.columnIndex !== null && col === skuProvenance.columnIndex)) {
        touchesMine = true;
        continue;
      }
      touchesOther = true;
    }

    if (touchesOther) return false;
    if (touchesMine) return true;
    if (touchesShared) return true;
    return false;
  };

  const textByColumn = new Map<number, { parts: string[]; hasSpanningProse: boolean }>();
  for (const r of contributingRows) {
    for (const c of r.cells) {
      const t = c.text.trim();
      if (!t || t === sku) continue;
      if (skuProvenance.columnIndex !== null && c.columnIndex === skuProvenance.columnIndex && r.rowId === anchorRowId) continue;
      if (skuProvenance.cellId && c.cellId === skuProvenance.cellId) continue;
      if (r.rowId === anchorRowId) {
        if (c.cellId && siblingEmittedCellIds?.has(c.cellId)) continue;
        if (siblingEmittedSkus?.has(t)) continue;
      }

      const colInfo = colClassByIdx.get(c.columnIndex);
      if (colInfo?.role === 'sku') continue;
      if (!isCellOwnedOrShared(c)) continue;

      const isSingleTokenSku = !/\s/.test(t) && isStrongPartNumberToken(t);
      if ((colInfo?.role === 'unknown' || !colInfo) && isSingleTokenSku) continue;

      const isSpanningProse = (c.colSpan ?? 1) > 1 && t.split(/\s+/).length > 4;
      const entry = textByColumn.get(c.columnIndex) ?? { parts: [], hasSpanningProse: false };
      if (!entry.parts.includes(t)) entry.parts.push(t);
      if (isSpanningProse) entry.hasSpanningProse = true;
      textByColumn.set(c.columnIndex, entry);
    }
  }

  const explicitDescParts: string[] = [];
  const unknownParts: string[] = [];

  for (const [colIdx, { parts, hasSpanningProse }] of textByColumn.entries()) {
    const colInfo = colClassByIdx.get(colIdx);
    const mergedText = parts.join(' ').trim();
    if (!mergedText) continue;

    const directHeaderKey = resolveColAttributeKey(colInfo);
    const inheritedKey = !directHeaderKey ? ownershipPlan?.inheritedAttrByCol.get(colIdx) ?? null : null;
    const headerKey = directHeaderKey ?? inheritedKey;

    // Collect explicit description/name columns before CORE_KEYS attribute filtering.
    if (directHeaderKey === 'description' || directHeaderKey === 'name') {
      if (!isNonDescriptiveNameCandidate(mergedText) && !explicitDescParts.includes(mergedText)) {
        explicitDescParts.push(mergedText);
      }
      continue;
    }

    const def = headerKey ? ATTRIBUTE_BY_KEY[headerKey] : undefined;
    if (def && !CORE_KEYS.has(def.key)) {
      if (hasSpanningProse) {
        productWarnings.push(`Skipped spanning prose cell for ${def.key}: "${mergedText.slice(0, 80)}"`);
        continue;
      }
      const parsed = parseValue(def, mergedText);
      if (inheritedKey && (!parsed.value || parsed.confidence < 0.55)) {
        productWarnings.push(`Unresolved inherited ${def.key} value in column ${colIdx}: "${mergedText.slice(0, 60)}"`);
        continue;
      }
      if (parsed.warning) {
        productWarnings.push(`${def.key}: ${parsed.warning}`);
      }
      if (parsed.value) {
        const headerTextsForCol = collectColumnHeaderTexts(
          colIdx,
          colInfo,
          tableRows,
          primaryRow.rowIndex,
          skuProvenance.columnIndex,
          colClassByIdx,
        );
        const conditionHeaderInput =
          def.key === 'current'
            ? headerTextsForCol
                .filter((h) => !/\bkA\b/i.test(h) && h.trim() !== (familyText ?? '').trim())
                .map((h) => (/\bkA\b/i.test(h) && /\bratings?$/i.test(h.trim()) ? 'Rating' : h))
                .join(' ')
            : headerTextsForCol.join(' ');
        const { conditions, conditionSignature } = extractAttributeConditions(
          def.key,
          conditionHeaderInput,
          [familyText, inheritedConditionContext?.text].filter(Boolean).join(' ') || null,
          mergedText,
        );
        const fieldKey = `${def.key}::${conditionSignature}`;
        const condSrcSuffix =
          conditions && inheritedConditionContext && !COND_VOLTAGE_RE.test(headerTextsForCol.join(' ')) && !COND_VOLTAGE_RE.test(familyText ?? '')
            ? ` [cond source: p.${inheritedConditionContext.page}${inheritedConditionContext.sourceTableId ? ` ${inheritedConditionContext.sourceTableId}` : ''}${inheritedConditionContext.row ? ` row ${inheritedConditionContext.row}` : ''}]`
            : '';
        const extractedField: ExtractedField = {
          key: def.key,
          label: def.label,
          group: def.group,
          unit: parsed.unit,
          dataType: def.dataType,
          value: parsed.value,
          rawValue: mergedText,
          sourceContext: clampContext(`${combinedRawContext}${condSrcSuffix}`, 800),
          confidence: Math.min(0.95, (colInfo?.confidence ?? 0.8) * parsed.confidence),
          locator,
          extractionMethod: 'deterministic',
          warning: parsed.warning,
          ...(conditions ? { conditions } : {}),
          conditionSignature,
        };
        if (!fieldsByKey.has(fieldKey)) {
          fieldsByKey.set(fieldKey, extractedField);
        } else {
          extraFields.push(extractedField);
        }
      }
    } else if (colInfo?.role === 'unknown' || !colInfo) {
      const colHeaders = collectColumnHeaderTexts(
        colIdx,
        colInfo,
        tableRows,
        primaryRow.rowIndex,
        skuProvenance.columnIndex,
        colClassByIdx,
      );
      const isPackOrQtyCol =
        (colInfo?.headerText ? NON_DESC_PACK_OR_QTY_HEADER_RE.test(colInfo.headerText.trim()) : false) ||
        colHeaders.some((h) => NON_DESC_PACK_OR_QTY_HEADER_RE.test(h.trim()));
      const isIsolatedRightColumnCell = (() => {
        if (ownershipPlan || skuProvenance.columnIndex === null) return false;
        if (colIdx <= skuProvenance.columnIndex + 2) return false;
        const hasPopulatedLeftDesc = explicitDescParts.length > 0 || unknownParts.length > 0;
        if (!hasPopulatedLeftDesc) return false;
        for (let betweenCol = skuProvenance.columnIndex + 1; betweenCol < colIdx; betweenCol++) {
          const betweenText = textByColumn.get(betweenCol)?.parts.join(' ').trim() ?? '';
          if (!betweenText) return true;
        }
        return false;
      })();
      if (!isPackOrQtyCol && !isIsolatedRightColumnCell) {
        unknownParts.push(mergedText);
      }
    }
  }

  const cleanFamilyText = familyText ? sanitizePipeDelimitedHeaderPrefix(familyText) : null;
  const descParts: string[] = [];
  let hasRowLevelNameParts = false;
  if (cleanFamilyText && !isNonDescriptiveNameCandidate(cleanFamilyText)) {
    descParts.push(cleanFamilyText);
  }
  for (const part of explicitDescParts) {
    const cleanPart = sanitizePipeDelimitedHeaderPrefix(part);
    if (cleanPart && !isNonDescriptiveNameCandidate(cleanPart) && !descParts.includes(cleanPart)) {
      descParts.push(cleanPart);
      hasRowLevelNameParts = true;
    }
  }
  if (descParts.length > 0) {
    // When family or explicit description exists, only append genuinely descriptive unknown cells.
    for (const part of unknownParts) {
      const cleanPart = sanitizePipeDelimitedHeaderPrefix(part);
      if (cleanPart && !isNonDescriptiveNameCandidate(cleanPart) && !descParts.includes(cleanPart)) {
        descParts.push(cleanPart);
        hasRowLevelNameParts = true;
      }
    }
  } else if (unknownParts.some((p) => !isNonDescriptiveNameCandidate(sanitizePipeDelimitedHeaderPrefix(p)))) {
    // Preserve descriptive cells from multi-column unknown rows while filtering non-descriptive noise.
    for (const part of unknownParts) {
      const cleanPart = sanitizePipeDelimitedHeaderPrefix(part);
      if (cleanPart && !isNonDescriptiveNameCandidate(cleanPart) && !descParts.includes(cleanPart)) {
        descParts.push(cleanPart);
        hasRowLevelNameParts = true;
      }
    }
  }

  const sameTableHeaderFamily = extractDescriptiveTableHeaderFallback(
    tableRows,
    primaryRow,
    colClassByIdx,
    tableId,
  );
  const validCleanFamily =
    cleanFamilyText && !isNonDescriptiveNameCandidate(cleanFamilyText) ? cleanFamilyText : null;
  const validHeaderFamily =
    sameTableHeaderFamily && !isNonDescriptiveNameCandidate(sameTableHeaderFamily)
      ? sameTableHeaderFamily
      : null;
  const rawFamilyCandidate = validCleanFamily ?? validHeaderFamily ?? inheritedConditionContext?.text?.trim() ?? null;
  let resolvedFamily = rawFamilyCandidate ? extractCleanProductFamily(rawFamilyCandidate) : null;
  let rawFamilySource = validCleanFamily ? familyText : (validHeaderFamily ?? rawFamilyCandidate);
  if (
    resolvedFamily &&
    isGenericProductCategoryNoun(resolvedFamily) &&
    pageHeaderSeries &&
    !isGenericProductCategoryNoun(pageHeaderSeries)
  ) {
    resolvedFamily = pageHeaderSeries;
    rawFamilySource = rawFamilySource ?? pageHeaderSeries;
  }

  const fullDesc = descParts.join(' — ').trim();
  const safeNameSource = fullDesc && !isNonDescriptiveNameCandidate(fullDesc) ? fullDesc : '';
  if (fullDesc && !fieldsByKey.has('description')) {
    const descDef = ATTRIBUTE_BY_KEY['description'];
    if (descDef) {
      fieldsByKey.set('description', {
        key: 'description',
        label: descDef.label,
        group: descDef.group,
        unit: null,
        dataType: descDef.dataType,
        value: fullDesc,
        rawValue: fullDesc,
        sourceContext: clampContext(combinedRawContext, 800),
        confidence: 0.85,
        locator,
        extractionMethod: 'deterministic',
      });
    }
  }

  const nameValue = safeNameSource ? safeNameSource.slice(0, 120) : sku ? `Product ${sku}` : 'Unidentified Product';
  const nameResolutionStatus = !safeNameSource
    ? 'placeholder_sku'
    : hasRowLevelNameParts
      ? 'source_name'
      : 'family_fallback';
  if (resolvedFamily && !fieldsByKey.has('product_family')) {
    fieldsByKey.set('product_family', {
      key: 'product_family',
      label: 'Product family',
      group: 'identification',
      unit: null,
      dataType: 'string',
      value: resolvedFamily,
      rawValue: rawFamilySource ?? resolvedFamily,
      sourceContext: clampContext(combinedRawContext, 800),
      confidence: 0.85,
      locator,
      extractionMethod: 'deterministic',
    });
  }
  const nameDef = ATTRIBUTE_BY_KEY['name'];
  if (nameDef && !fieldsByKey.has('name')) {
    fieldsByKey.set('name', {
      key: 'name',
      label: nameDef.label,
      group: nameDef.group,
      unit: null,
      dataType: nameDef.dataType,
      value: nameValue,
      rawValue: nameValue,
      sourceContext: clampContext(combinedRawContext, 800),
      confidence: 0.85,
      locator,
      extractionMethod: 'deterministic',
    });
  }

  if (breakingCapacity && !fieldsByKey.has('breaking_capacity')) {
    const bcDef = ATTRIBUTE_BY_KEY['breaking_capacity'];
    if (bcDef) {
      const parsedBc = parseValue(bcDef, breakingCapacity.rawText);
      if (parsedBc.value) {
        fieldsByKey.set('breaking_capacity', {
          key: 'breaking_capacity',
          label: bcDef.label,
          group: bcDef.group,
          unit: parsedBc.unit ?? 'kA',
          dataType: bcDef.dataType,
          value: parsedBc.value,
          rawValue: breakingCapacity.rawText,
          sourceContext: clampContext(
            `${breakingCapacity.sourceRowId}/${breakingCapacity.sourceCellId}: ${breakingCapacity.rawText} ; ${combinedRawContext}`,
            800,
          ),
          confidence: Math.min(0.9, parsedBc.confidence),
          locator,
          extractionMethod: 'deterministic',
        });
      }
    }
  }

  applyLegrandFamilySpecsToFields(
    legrandFamilySpecs ?? null,
    anchorRowId,
    primaryRow.rowIndex,
    skuProvenance.columnIndex,
    fieldsByKey,
  );

  applyBannerSpecsToFields(
    bannerSpecs,
    skuProvenance.columnIndex,
    colClassByIdx,
    fieldsByKey,
  );

  const sources = [...fieldsByKey.values(), ...extraFields];
  const attributes = sources.filter((f) => !CORE_KEYS.has(f.key) && f.key !== 'product_family');
  const confidence = sources.length > 0 ? Math.round((sources.reduce((s, f) => s + f.confidence, 0) / sources.length) * 1000) / 1000 : 0.7;

  return {
    sku,
    name: nameValue,
    description: fullDesc || null,
    brand: null,
    category: null,
    productFamily: resolvedFamily,
    nameResolutionStatus,
    attributes,
    sources,
    confidence,
    locator,
    warnings: productWarnings,
    extractionMethod: 'deterministic',
    anchorRowId,
    skuProvenance,
  };
}

export interface InheritedContinuationFamilyContext {
  productFamily: string;
  sourcePage: number;
  sourceTableId: string;
}

interface CrossPageContinuationTableContext extends InheritedContinuationFamilyContext {
  headerSignature: string[];
  columnRoles: string[];
}

function normalizeTableHeaderSignature(
  table: TableRegion,
  colClass: TableClassificationResult,
): string[] {
  if (table.headerRowIndices.length > 0) {
    const lastHeaderIdx = table.headerRowIndices[table.headerRowIndices.length - 1]!;
    const headerRow = table.rows[lastHeaderIdx];
    if (headerRow) {
      const byCol = new Array<string>(colClass.columns.length).fill('');
      for (const cell of headerRow.cells) {
        if (cell.columnIndex >= 0 && cell.columnIndex < byCol.length) {
          byCol[cell.columnIndex] = cell.text.trim().toLowerCase().replace(/\s+/g, ' ');
        }
      }
      if (byCol.filter(Boolean).length >= 2) return byCol;
    }
  }
  return colClass.columns.map((c) => (c.headerText ?? '').trim().toLowerCase().replace(/\s+/g, ' '));
}

function canInheritCrossPageFamily(
  prev: CrossPageContinuationTableContext | null,
  table: TableRegion,
  colClass: TableClassificationResult,
  input: OrchestratorInput,
  pageItems: PdfTextItem[],
  consumedIndices: Set<number>,
): boolean {
  if (!prev) return false;
  if (table.tableIndex !== 0) return false;
  if (prev.sourcePage !== input.page - 1) return false;
  if (table.rows.length === 0) return false;

  const hasOwnHeadingOrBanner = input.rows.some(
    (r) =>
      r.role === 'section_heading' ||
      (r.role as string) === 'section_header' ||
      r.role === 'banner',
  );
  if (hasOwnHeadingOrBanner) return false;

  const firstRowTop = table.rows[0]!.top;
  const hasUnconsumedHeadingAbove = pageItems.some((it) => {
    if (consumedIndices.has(it.index) || it.top >= firstRowTop) return false;
    const trimmed = it.text.trim();
    if (!trimmed) return false;
    if (/^(?:page\s*\d+(?:\s*of\s*\d+)?|\d+)$/i.test(trimmed)) return false;
    return true;
  });
  if (hasUnconsumedHeadingAbove) return false;

  const currSig = normalizeTableHeaderSignature(table, colClass);
  const currRoles = colClass.columns.map((c) => c.role);
  if (table.headerRowIndices.length > 0) {
    const nonEmptyCount = currSig.filter(Boolean).length;
    if (nonEmptyCount < 2 || currSig.length !== prev.headerSignature.length) return false;
    return currSig.every((h, idx) => h === prev.headerSignature[idx]);
  }

  return (
    currRoles.length > 0 &&
    currRoles.length === prev.columnRoles.length &&
    currRoles.every((role, idx) => role === prev.columnRoles[idx])
  );
}

export function mapOrchestratorOutputToProducts(
  out: EntityAssemblyOrchestratorOutput,
  input: OrchestratorInput,
  context?: {
    documentHash?: string;
    inheritedConditionContext?: InheritedConditionContext | null;
    inheritedContinuationFamily?: InheritedContinuationFamilyContext | null;
    pageHeaderSeries?: string | null;
  },
): {
  products: ExtractedProduct[];
  provisionalRecords: DownstreamProvisionalRecord[];
  rejectedSkuRecords: DownstreamRejectedSkuRecord[];
  rejectedByRowId: Map<string, DownstreamRejectedSkuRecord>;
} {
  const rowById = new Map(input.rows.map((r) => [r.rowId, r]));
  const colClassByIdx = new Map(input.columnClassifications.map((c) => [c.columnIndex, c]));
  const legrandFamilySpecs = extractLegrandTableFamilySpecs(input.rows, input.page, input.tableId);
  const bannerSpecs = extractTableBannerSpecs(
    input.rows,
    colClassByIdx,
    input.page,
    input.tableId,
    context?.inheritedConditionContext ?? null,
    out.acceptedEntities.map((e) => e.explicitSku ?? '').filter(Boolean),
  );

  // Map familyAnchorId -> anchor rowId from acceptedAssociations and rowOutcomes
  // because entity.familyAnchorId is an anchorId (e.g. "P1-T2-P1-T2-S0-FA1"), not a rowId.
  const familyAnchorRowIdByRowAndSku = new Map<string, string>();
  for (const assoc of out.acceptedAssociations ?? []) {
    if (assoc.associationKind === 'MATRIX_VARIANT' && assoc.anchorOrParentRowId) {
      familyAnchorRowIdByRowAndSku.set(
        `${assoc.sourceRowId}::${assoc.explicitSku?.trim() ?? ''}`,
        assoc.anchorOrParentRowId,
      );
    }
  }
  const familyAnchorRowIdByAnchorId = new Map<string, string>();
  const inlineRefEntityKeys = new Set<string>();
  for (const outcome of out.rowOutcomes ?? []) {
    if (outcome.parentAnchorOrFamilyId && outcome.participatingRowIds?.[0]) {
      familyAnchorRowIdByAnchorId.set(outcome.parentAnchorOrFamilyId, outcome.participatingRowIds[0]);
    }
    if (outcome.reasonCode === 'PASSTHROUGH_INLINE_REF_SKU') {
      for (const s of outcome.explicitSkus ?? []) {
        inlineRefEntityKeys.add(`${outcome.rowId}::${s.trim()}`);
      }
    }
  }

  // Group emitted SKU column indices per anchorRowId so paired-column ownership
  // only activates on rows/tables with genuine multi-SKU interleaved columns.
  const skuColsByAnchorRow = new Map<string, Set<number>>();
  const emittedCellIdsByRow = new Map<string, Set<string>>();
  const emittedSkusByRow = new Map<string, Set<string>>();
  for (const e of out.acceptedEntities) {
    const eSku = e.explicitSku?.trim();
    if (!eSku) continue;
    if (e.skuColumnIndex !== null && e.skuColumnIndex !== undefined) {
      const set = skuColsByAnchorRow.get(e.anchorRowId) ?? new Set<number>();
      set.add(e.skuColumnIndex);
      skuColsByAnchorRow.set(e.anchorRowId, set);
    }
    if (e.skuCellId) {
      const cSet = emittedCellIdsByRow.get(e.anchorRowId) ?? new Set<string>();
      cSet.add(e.skuCellId);
      emittedCellIdsByRow.set(e.anchorRowId, cSet);
    }
    const sSet = emittedSkusByRow.get(e.anchorRowId) ?? new Set<string>();
    sSet.add(eSku);
    emittedSkusByRow.set(e.anchorRowId, sSet);
  }
  const ownershipPlanByRow = new Map<string, PairedColumnOwnershipPlan | null>();
  // EntityAssemblyOrchestratorOutput has sectionRoutes rather than a single .route;
  // evaluate ownership plans across all multi-SKU anchor rows.
  for (const [anchorRowId, cols] of skuColsByAnchorRow.entries()) {
    if (cols.size >= 2) {
      ownershipPlanByRow.set(anchorRowId, buildPairedColumnOwnershipPlan([...cols], colClassByIdx, input.rows));
    }
  }

  const products: ExtractedProduct[] = [];
  const provisionalRecords: DownstreamProvisionalRecord[] = [];
  const rejectedSkuRecords: DownstreamRejectedSkuRecord[] = [];
  const rejectedByRowId = new Map<string, DownstreamRejectedSkuRecord>();

  for (const entity of out.acceptedEntities) {
    const contributingIds = [entity.anchorRowId, ...entity.continuationRowIds];
    const contributingRows = contributingIds.map((id) => rowById.get(id)).filter((r): r is OrchestratorInputRow => Boolean(r));
    if (contributingRows.length === 0) continue;

    const rawSku = entity.explicitSku?.trim() ?? '';
    if (!rawSku) {
      // P1: Keep empty-SKU accepted entities as provisional records downstream;
      // never emit them into ExtractedProduct[] for normal commercial persistence.
      provisionalRecords.push({
        rowId: entity.anchorRowId,
        tableId: input.tableId,
        page: input.page,
        attribution: entity.attribution,
        contributingRowIds: contributingIds,
        rawText: contributingRows.map((r) => r.rawText).filter(Boolean).join(' ; '),
        reason: 'PROVISIONAL_SKU_LESS_DOWNSTREAM',
      });
      continue;
    }

    const skuColIdx = entity.skuColumnIndex ?? null;
    const skuCellId = entity.skuCellId ?? null;
    const colInfo = skuColIdx !== null ? colClassByIdx.get(skuColIdx) : undefined;
    const skuProv = validateDownstreamSku(
      rawSku,
      entity.anchorRowId,
      skuColIdx,
      skuCellId,
      colInfo,
      contributingRows,
      input.tableId,
      input.rows,
      context?.documentHash,
    );

    if (skuProv.validationStatus === 'rejected') {
      const rej: DownstreamRejectedSkuRecord = {
        rowId: entity.anchorRowId,
        tableId: input.tableId,
        page: input.page,
        sku: rawSku,
        columnIndex: skuColIdx,
        cellId: skuCellId,
        reason: skuProv.rejectionReason ?? 'REJECTED_INVALID_SKU',
        rawText: contributingRows.map((r) => r.rawText).filter(Boolean).join(' ; '),
      };
      rejectedSkuRecords.push(rej);
      rejectedByRowId.set(entity.anchorRowId, rej);
      continue;
    }

    const anchorRow = contributingRows[0]!;
    if (inlineRefEntityKeys.has(`${entity.anchorRowId}::${rawSku}`)) {
      const { name, attributes, evidenceContext } = buildInlineRefAccessoryDetails(
        rawSku,
        anchorRow,
        skuColIdx ?? 0,
        input.rows,
        input.page,
        input.tableId,
      );
      const locator = { page: input.page, sheet: input.tableId, row: anchorRow.rowIndex + 1 };
      const skuDef = ATTRIBUTE_BY_KEY['sku'];
      const nameDef = ATTRIBUTE_BY_KEY['name'];
      const sources: ExtractedField[] = [];
      if (skuDef) {
        sources.push({
          key: 'sku',
          label: skuDef.label,
          group: skuDef.group,
          unit: null,
          dataType: skuDef.dataType,
          value: rawSku,
          rawValue: rawSku,
          sourceContext: evidenceContext,
          confidence: 0.9,
          locator,
          extractionMethod: 'deterministic',
        });
      }
      if (nameDef) {
        sources.push({
          key: 'name',
          label: nameDef.label,
          group: nameDef.group,
          unit: null,
          dataType: nameDef.dataType,
          value: name,
          rawValue: name,
          sourceContext: evidenceContext,
          confidence: 0.85,
          locator,
          extractionMethod: 'deterministic',
        });
      }
      sources.push(...attributes);
      products.push({
        sku: rawSku,
        name,
        description: name,
        brand: null,
        category: null,
        productFamily: null,
        nameResolutionStatus: 'source_name',
        attributes,
        sources,
        confidence: 0.88,
        locator,
        warnings: [],
        extractionMethod: 'deterministic',
        anchorRowId: entity.anchorRowId,
        skuProvenance: skuProv,
      });
      continue;
    }

    const resolvedFamilyAnchorRowId = entity.familyAnchorId
      ? (familyAnchorRowIdByRowAndSku.get(`${entity.anchorRowId}::${rawSku}`) ??
         familyAnchorRowIdByAnchorId.get(entity.familyAnchorId) ??
         (rowById.has(entity.familyAnchorId) ? entity.familyAnchorId : null))
      : null;
    let familyText = resolvedFamilyAnchorRowId ? rowById.get(resolvedFamilyAnchorRowId)?.rawText ?? null : null;
    if (!familyText || isNonDescriptiveNameCandidate(familyText)) {
      // Bounded same-section heading fallback, then preceding table-level banner fallback.
      const sectionHeading =
        [...input.rows]
          .filter(
            (r) =>
              r.sectionId === anchorRow.sectionId &&
              r.rowIndex < anchorRow.rowIndex &&
              (r.role === 'section_heading' || (r.role as string) === 'section_header') &&
              !isNonDescriptiveNameCandidate(r.rawText),
          )
          .sort((a, b) => b.rowIndex - a.rowIndex)[0] ??
        [...input.rows]
          .filter(
            (r) =>
              r.role === 'banner' &&
              r.rowIndex < anchorRow.rowIndex &&
              (r.sectionId === anchorRow.sectionId || r.sectionId === `${input.tableId}-S0`) &&
              !isNonDescriptiveNameCandidate(r.rawText),
          )
          .sort((a, b) => b.rowIndex - a.rowIndex)[0];
      if (sectionHeading) familyText = sectionHeading.rawText.trim();
    }
    const builtProduct = buildEntityExtractedProduct(
      rawSku,
      entity.anchorRowId,
      contributingRows,
      colClassByIdx,
      input.page,
      input.tableId,
      familyText,
      skuProv,
      ownershipPlanByRow.get(entity.anchorRowId) ?? null,
      emittedCellIdsByRow.get(entity.anchorRowId) ?? null,
      emittedSkusByRow.get(entity.anchorRowId) ?? null,
      input.rows,
      entity.breakingCapacity ?? null,
      context?.inheritedConditionContext ?? null,
      legrandFamilySpecs,
      bannerSpecs,
      context?.pageHeaderSeries ?? null,
    );
    let finalProduct = builtProduct;
    if (
      finalProduct.productFamily === null &&
      context?.inheritedContinuationFamily
    ) {
      const inh = context.inheritedContinuationFamily;
      const hasFamilySource = finalProduct.sources.some((s) => s.key === 'product_family');
      const familySource: ExtractedField = {
        key: 'product_family',
        label: 'Product family',
        group: 'identification',
        dataType: 'string',
        value: inh.productFamily,
        rawValue: inh.productFamily,
        unit: null,
        confidence: 0.8,
        locator: finalProduct.locator,
        sourceContext: `${inh.productFamily} [continued from p.${inh.sourcePage} ${inh.sourceTableId}]`.slice(0, 800),
      };
      const isPlaceholder =
        finalProduct.name === `Product ${rawSku}` &&
        finalProduct.nameResolutionStatus === 'placeholder_sku';
      finalProduct = {
        ...finalProduct,
        productFamily: inh.productFamily,
        name: isPlaceholder ? inh.productFamily : finalProduct.name,
        nameResolutionStatus: isPlaceholder ? 'family_fallback' : finalProduct.nameResolutionStatus,
        sources: hasFamilySource ? finalProduct.sources : [...finalProduct.sources, familySource],
      };
    }

    // Only fall back to a qualifying descriptive table_header when no stronger family or row-level name exists.
    if (
      (!familyText || isNonDescriptiveNameCandidate(familyText)) &&
      finalProduct.name === `Product ${rawSku}`
    ) {
      const descriptiveHeader = extractDescriptiveTableHeaderFallback(input.rows, anchorRow, colClassByIdx, input.tableId);
      const isSeriesRatingBanner = descriptiveHeader
        ? /\b\d+(?:\.\d+)?\s*kA\b.*\b\d+(?:\/\d+)?\s*V\b/i.test(descriptiveHeader)
        : false;
      if (descriptiveHeader && !isSeriesRatingBanner) {
        products.push(
          buildEntityExtractedProduct(
            rawSku,
            entity.anchorRowId,
            contributingRows,
            colClassByIdx,
            input.page,
            input.tableId,
            descriptiveHeader,
            skuProv,
            ownershipPlanByRow.get(entity.anchorRowId) ?? null,
            emittedCellIdsByRow.get(entity.anchorRowId) ?? null,
            emittedSkusByRow.get(entity.anchorRowId) ?? null,
            input.rows,
            entity.breakingCapacity ?? null,
            context?.inheritedConditionContext ?? null,
            legrandFamilySpecs,
            bannerSpecs,
          ),
        );
        continue;
      }
    }
    products.push(finalProduct);
  }

  return { products, provisionalRecords, rejectedSkuRecords, rejectedByRowId };
}

export interface PriorHeaderedTableInfo {
  tableId: string;
  top: number;
  bottom: number;
  table: TableRegion;
  classification: TableClassificationResult;
}

export interface InheritedConditionContext {
  text: string;
  page: number;
  sourceTableId?: string;
  row?: number;
}

/**
 * Inherit column classifications from the most recent vertically-aligned headered table tier
 * on the same page when a continuation table has no header rows of its own.
 */
export function inheritSplitTableColumnClassifications(
  table: TableRegion,
  colClass: TableClassificationResult,
  priorHeaderedTables: PriorHeaderedTableInfo[],
): TableClassificationResult {
  if (table.headerRowIndices.length > 0 || priorHeaderedTables.length === 0) return colClass;
  const hasExplicitHeaderedCol = colClass.columns.some(
    (c) => c.headerText.trim().length > 0 && (c.role === 'sku' || c.role === 'specification'),
  );
  if (hasExplicitHeaderedCol) return colClass;

  // Build active headered tier: most recent headered table plus any immediately preceding
  // horizontally-disjoint table on the same vertical band (e.g. side-by-side P18-T0 + P18-T1).
  const latest = priorHeaderedTables[priorHeaderedTables.length - 1]!;
  const activeTier: PriorHeaderedTableInfo[] = [latest];
  for (let i = priorHeaderedTables.length - 2; i >= 0; i--) {
    const prev = priorHeaderedTables[i]!;
    const vOverlap = Math.min(latest.bottom, prev.bottom) - Math.max(latest.top, prev.top);
    if (vOverlap <= 0) break;
    const latestMinX = Math.min(...latest.table.columns.map((c) => c.minX));
    const latestMaxX = Math.max(...latest.table.columns.map((c) => c.maxX));
    const prevMinX = Math.min(...prev.table.columns.map((c) => c.minX));
    const prevMaxX = Math.max(...prev.table.columns.map((c) => c.maxX));
    const hDisjoint = prevMaxX < latestMinX || prevMinX > latestMaxX;
    if (hDisjoint) activeTier.unshift(prev);
    else break;
  }

  // Collect candidate source columns from the active tier.
  const sourceCols: Array<{
    tableId: string;
    minX: number;
    maxX: number;
    col: ColumnClassification;
  }> = [];
  for (const src of activeTier) {
    for (const sc of src.classification.columns) {
      const bound = src.table.columns.find((b) => b.index === sc.columnIndex);
      if (!bound) continue;
      if (sc.role === 'unknown' || sc.role === 'ambiguous') continue;
      sourceCols.push({ tableId: src.tableId, minX: bound.minX, maxX: bound.maxX, col: sc });
    }
  }
  if (sourceCols.length === 0) return colClass;

  const updatedColumns: ColumnClassification[] = [];
  let matchedCount = 0;
  let matchedSku = 0;
  let matchedSpecOrDesc = 0;

  for (const col of colClass.columns) {
    const bound = table.columns.find((b) => b.index === col.columnIndex);
    if (!bound) {
      updatedColumns.push(col);
      continue;
    }

    const candidates = sourceCols.filter((sc) => {
      const overlap = Math.min(bound.maxX, sc.maxX) - Math.max(bound.minX, sc.minX);
      const minW = Math.max(1, Math.min(bound.maxX - bound.minX, sc.maxX - sc.minX));
      if (overlap / minW >= 0.3) return true;
      const contained = bound.minX >= sc.minX - 6 && bound.maxX <= sc.maxX + 6;
      if (contained) return true;
      const cCenter = (bound.minX + bound.maxX) / 2;
      const sCenter = (sc.minX + sc.maxX) / 2;
      return minW <= 20 && Math.abs(cCenter - sCenter) <= 15;
    });

    if (candidates.length === 0) {
      updatedColumns.push(col);
      continue;
    }

    // Reject if overlapping source columns disagree on role or attributeKey.
    const distinctKeys = new Set(candidates.map((c) => `${c.col.role}:${c.col.attributeKey ?? ''}`));
    if (distinctKeys.size > 1) {
      return colClass;
    }

    const chosen = candidates[0]!;
    // Reject if existing cell values conflict with inherited attribute semantics.
    const colValues = table.rows
      .map((r) => r.cells.find((c) => c.columnIndex === col.columnIndex)?.text.trim() ?? '')
      .filter(Boolean);
    if (chosen.col.attributeKey === 'current' && colValues.some((v) => /\b\d+(?:[.,]\d+)?\s*(?:v|kv|ka)\b/i.test(v))) {
      return colClass;
    }
    if (chosen.col.attributeKey === 'breaking_capacity' && colValues.some((v) => /\b\d+(?:[.,]\d+)?\s*(?:a|v)\b/i.test(v) && !/\bka\b/i.test(v))) {
      return colClass;
    }
    if (chosen.col.role === 'sku' && colValues.length > 0 && !colValues.some((v) => isStrongPartNumberToken(v))) {
      return colClass;
    }

    matchedCount++;
    if (chosen.col.role === 'sku') matchedSku++;
    if (chosen.col.role === 'specification' || chosen.col.attributeKey === 'description' || chosen.col.attributeKey === 'name') matchedSpecOrDesc++;

    updatedColumns.push({
      ...col,
      role: chosen.col.role,
      attributeKey: chosen.col.attributeKey,
      headerText: chosen.col.headerText,
      variantModifiers: chosen.col.variantModifiers,
      confidence: Math.min(col.confidence < 0.5 ? chosen.col.confidence : col.confidence, 0.88),
      isAmbiguous: chosen.col.isAmbiguous,
      evidence: [
        ...col.evidence,
        `Inherited ${chosen.col.role}${chosen.col.attributeKey ? ` (${chosen.col.attributeKey})` : ''} header "${chosen.col.headerText}" from ${chosen.tableId} via x-interval alignment`,
      ],
    });
  }

  if (matchedCount < 2 || matchedSku < 1 || matchedSpecOrDesc < 1) {
    return colClass;
  }

  return {
    ...colClass,
    columns: updatedColumns,
  };
}

/**
 * Resolve an immediate preceding family/voltage banner for a table when the banner
 * was absorbed into the bottom of the prior table or left unconsumed right above it.
 */
export function resolvePrecedingTableBannerContext(
  table: TableRegion,
  priorTable: { tableId: string; table: TableRegion } | null,
  pageItems: PdfPageGeometry['items'],
  consumedItemIndices: Set<number>,
  page: number,
): InheritedConditionContext | null {
  if (table.rows.length === 0) return null;
  const topText = table.rows
    .slice(0, 2)
    .flatMap((r) => r.cells.map((c) => c.text.trim()))
    .filter(Boolean)
    .join(' ');
  if (COND_VOLTAGE_RE.test(topText)) return null;

  const firstRowTop = table.rows[0]!.top;

  // 1. Check unconsumed lines within 45pt directly above this table.
  const aboveItems = pageItems.filter(
    (it) => !consumedItemIndices.has(it.index) && it.text.trim().length > 0 && it.top < firstRowTop && firstRowTop - it.top <= 45,
  );
  if (aboveItems.length > 0) {
    const aboveText = aboveItems
      .sort((a, b) => a.top - b.top || a.x - b.x)
      .map((i) => i.text.trim())
      .join(' ');
    if (COND_VOLTAGE_RE.test(aboveText) && !aboveItems.some((i) => isStrongPartNumberToken(i.text.trim()))) {
      return { text: aboveText, page };
    }
  }

  // 2. Check trailing non-SKU banner row(s) of the immediately preceding table on the same page
  // when within 45pt above this table's first row.
  if (priorTable && priorTable.table.rows.length >= 2) {
    const tailRows = priorTable.table.rows.slice(-2);
    const matchingTail = tailRows.filter((r) => {
      if (firstRowTop - r.top > 45 || r.top >= firstRowTop) return false;
      const texts = r.cells.map((c) => c.text.trim()).filter(Boolean);
      if (texts.length === 0) return false;
      if (texts.some((t) => isStrongPartNumberToken(t))) return false;
      const laterRows = priorTable.table.rows.filter((lr) => lr.rowIndex > r.rowIndex);
      if (laterRows.some((lr) => lr.cells.some((c) => isStrongPartNumberToken(c.text.trim())))) return false;
      return texts.some((t) => COND_VOLTAGE_RE.test(t));
    });
    if (matchingTail.length === 1) {
      const r = matchingTail[0]!;
      let txt = r.cells.map((c) => c.text.trim()).filter(Boolean).join(' ');
      // Include any non-SKU banner continuation line (e.g. "With thermal magnetic trip unit")
      // sitting physically between the trailing banner row and the next table's first row.
      const gapItems = pageItems
        .filter(
          (it) =>
            it.text.trim().length > 0 &&
            it.top > r.top + 2 &&
            it.top < firstRowTop - 2 &&
            !isStrongPartNumberToken(it.text.trim()) &&
            !COND_VOLTAGE_RE.test(it.text.trim()),
        )
        .sort((a, b) => a.top - b.top || a.x - b.x);
      if (gapItems.length > 0) {
        txt = `${txt} ${gapItems.map((i) => i.text.trim()).join(' ')}`.trim();
      }
      return {
        text: txt,
        page,
        sourceTableId: priorTable.tableId,
        row: r.rowIndex + 1,
      };
    }
  }

  return null;
}

export async function runPdfEntityAssembly(buffer: Buffer): Promise<PdfEntityAssemblyRunResult> {
  const documentHash = createHash('sha256').update(buffer).digest('hex');
  const pageGeometries: PdfPageGeometry[] = await readPdfGeometry(buffer);
  const products: ExtractedProduct[] = [];
  const rowOutcomes: PersistedRowOutcomeRecord[] = [];
  const provisionalSkuLessRecords: DownstreamProvisionalRecord[] = [];
  const rejectedSkuRecords: DownstreamRejectedSkuRecord[] = [];
  const unconsumedNarrativePages: PdfPage[] = [];
  const pageTexts: { page: number; text: string }[] = [];
  const sheets: string[] = [];
  const sheetRows: Record<string, number> = {};
  const warnings: string[] = [];

  let rowsSeen = 0;
  let tableCount = 0;
  let inputRowCount = 0;
  let totalPrimaryOutcomeCount = 0;
  let acceptedEntitiesCount = 0;
  let acceptedAssociationsCount = 0;
  let provisionalCount = 0;
  let rejectedCount = 0;
  let unresolvedCount = 0;
  let conflictCount = 0;
  const routeRowCounts: Record<string, number> = {
    MODULE_A_LINEAR: 0,
    MODULE_B_MATRIX: 0,
    PASSTHROUGH_ONLY: 0,
    MIXED_FAIL_CLOSED: 0,
  };

  let prevPageTableContext: CrossPageContinuationTableContext | null = null;

  for (const pageGeom of pageGeometries) {
    const fullLines = buildLinesFromItems(pageGeom.items);
    pageTexts.push({ page: pageGeom.page, text: fullLines.join('\n') });
    sheetRows[`page ${pageGeom.page}`] = fullLines.length;

    const tables = reconstructPageTables(pageGeom);
    const pageConsumedIndices = new Set<number>();
    const priorHeaderedTables: PriorHeaderedTableInfo[] = [];
    let priorTable: { tableId: string; table: TableRegion } | null = null;
    let pageLastTableContext: CrossPageContinuationTableContext | null = null;
    let prevProductTableBottom = -Infinity;

    for (const table of tables) {
      tableCount++;
      const rawColClass = classifyTableColumns(table);
      const colClass = inheritSplitTableColumnClassifications(table, rawColClass, priorHeaderedTables);
      const seg = segmentTableRows(table, colClass);
      const { input, consumedItemIndices, rowHashById } = adaptTableRegionToOrchestratorInput(table, colClass, seg);
      for (const idx of consumedItemIndices) pageConsumedIndices.add(idx);

      const inheritedConditionContext = resolvePrecedingTableBannerContext(
        table,
        priorTable,
        pageGeom.items,
        pageConsumedIndices,
        pageGeom.page,
      );

      if (table.headerRowIndices.length > 0 && table.rows.length > 0 && !colClass.isExcludedNonProductTable) {
        priorHeaderedTables.push({
          tableId: input.tableId,
          top: table.rows[0]!.top,
          bottom: table.rows[table.rows.length - 1]!.bottom,
          table,
          classification: colClass,
        });
      }
      priorTable = { tableId: input.tableId, table };

      if (colClass.isExcludedNonProductTable) {
        if (colClass.exclusionReason) {
          warnings.push(`[${input.tableId}] ${colClass.exclusionReason}`);
        }
        prevPageTableContext = null;
        pageLastTableContext = null;
        continue;
      }

      if (
        inheritedConditionContext?.sourceTableId &&
        inheritedConditionContext.row !== undefined &&
        inheritedConditionContext.page === input.page
      ) {
        input.precedingTableBanner = {
          text: inheritedConditionContext.text,
          page: inheritedConditionContext.page,
          sourceTableId: inheritedConditionContext.sourceTableId,
          row: inheritedConditionContext.row,
        };
      }

      const inheritedContinuationFamily = canInheritCrossPageFamily(
        prevPageTableContext,
        table,
        colClass,
        input,
        pageGeom.items,
        pageConsumedIndices,
      )
        ? {
            productFamily: prevPageTableContext!.productFamily,
            sourcePage: prevPageTableContext!.sourcePage,
            sourceTableId: prevPageTableContext!.sourceTableId,
          }
        : null;
      // Only the first table on a page may inherit from the previous page.
      prevPageTableContext = null;

      const out = orchestrateEntityAssembly(input);
      rowsSeen += out.metrics.inputRowCount;
      inputRowCount += out.metrics.inputRowCount;
      totalPrimaryOutcomeCount += out.metrics.totalPrimaryOutcomeCount;
      acceptedEntitiesCount += out.metrics.acceptedEntitiesCount;
      acceptedAssociationsCount += out.metrics.acceptedAssociationsCount;
      provisionalCount += out.metrics.provisionalCount;
      rejectedCount += out.metrics.rejectedCount;
      unresolvedCount += out.metrics.unresolvedCount;
      conflictCount += out.metrics.conflictCount;

      if (out.metrics.inputRowCount > 0) {
        sheets.push(input.tableId);
        sheetRows[input.tableId] = input.rows.length;
      }

      const tablePrecedingSeries = findNearestPrecedingSeriesHeading(
        pageGeom.items.filter((it) => !pageConsumedIndices.has(it.index)),
        table.top,
        prevProductTableBottom,
      );
      const mapped = mapOrchestratorOutputToProducts(out, input, {
        documentHash,
        inheritedConditionContext,
        inheritedContinuationFamily,
        pageHeaderSeries: tablePrecedingSeries,
      });
      if (mapped.products.length > 0) {
        prevProductTableBottom = table.bottom;
      }
      products.push(...mapped.products);

      const distinctFamilies = new Set(
        mapped.products.map((p) => p.productFamily).filter((f): f is string => Boolean(f)),
      );
      if (mapped.products.length > 0 && distinctFamilies.size === 1) {
        pageLastTableContext = {
          productFamily: [...distinctFamilies][0]!,
          sourcePage: pageGeom.page,
          sourceTableId: input.tableId,
          headerSignature: normalizeTableHeaderSignature(table, colClass),
          columnRoles: colClass.columns.map((c) => c.role),
        };
      } else {
        pageLastTableContext = null;
      }
      provisionalSkuLessRecords.push(...mapped.provisionalRecords);
      rejectedSkuRecords.push(...mapped.rejectedSkuRecords);
      const provisionalRowIds = new Set(mapped.provisionalRecords.map((p) => p.rowId));

      for (const outcome of out.rowOutcomes) {
        const route = out.sectionRoutes[outcome.provenance.sectionId]?.route ?? 'PASSTHROUGH_ONLY';
        routeRowCounts[route] = (routeRowCounts[route] ?? 0) + 1;
        let anchorRowId: string | null = null;
        if (outcome.disposition === 'ACCEPTED_LINEAR_CONTINUATION') {
          anchorRowId = outcome.parentAnchorOrFamilyId ?? outcome.rowId;
        } else if (outcome.disposition === 'ACCEPTED_ENTITY_ANCHOR' || outcome.disposition === 'ACCEPTED_MATRIX_VARIANT') {
          anchorRowId = outcome.rowId;
        }
        const rejectedDownstream = anchorRowId ? mapped.rejectedByRowId.get(anchorRowId) : undefined;
        const isProvisionalDownstream = anchorRowId ? provisionalRowIds.has(anchorRowId) : false;
        if (rejectedDownstream || isProvisionalDownstream) {
          anchorRowId = null;
        }
        const provenanceRecord: Record<string, unknown> = {
          ...(outcome.provenance as unknown as Record<string, unknown>),
          ...(rejectedDownstream ? { downstreamStatus: 'REJECTED_INVALID_SKU', downstreamReason: rejectedDownstream.reason } : {}),
          ...(isProvisionalDownstream ? { downstreamStatus: 'PROVISIONAL_SKU_LESS_DOWNSTREAM' } : {}),
        };
        rowOutcomes.push({
          extractorVersion: PDF_EXTRACTOR_VERSION,
          rowContentHash: rowHashById.get(outcome.rowId) ?? '',
          tableId: input.tableId,
          sectionId: outcome.provenance.sectionId,
          rowId: outcome.rowId,
          rowIndex: outcome.provenance.rowIndex,
          page: input.page,
          route,
          disposition: outcome.disposition,
          attribution: outcome.attribution,
          reasonCode: outcome.reasonCode,
          explicitSkus: outcome.explicitSkus,
          rawCells: outcome.rawCells,
          provenance: provenanceRecord,
          anchorRowId,
        });
      }
    }

    const unconsumedItems = pageGeom.items.filter((it) => !pageConsumedIndices.has(it.index));
    const narrativeLines = buildLinesFromItems(unconsumedItems);
    unconsumedNarrativePages.push({ page: pageGeom.page, lines: narrativeLines });
    prevPageTableContext = tables.length > 0 ? pageLastTableContext : null;
  }

  return {
    products,
    rowOutcomes,
    provisionalSkuLessRecords,
    rejectedSkuRecords,
    unconsumedNarrativePages,
    pageTexts,
    sheets,
    sheetRows,
    rowsSeen,
    warnings,
    summary: {
      mode: 'enabled',
      extractorVersion: PDF_EXTRACTOR_VERSION,
      tableCount,
      inputRowCount,
      totalPrimaryOutcomeCount,
      acceptedEntitiesCount,
      acceptedAssociationsCount,
      provisionalCount,
      rejectedCount,
      unresolvedCount,
      conflictCount,
      routeRowCounts,
    },
  };
}

/**
 * Merges narrative datasheet products into same-page assembled table products
 * ONLY when non-conflicting and SKU matches on that exact page. Cross-page and
 * cross-table occurrences remain separate so `persistExtraction` detects conflicts.
 */
export function mergeSamePageNarrativeProducts(
  tableProducts: ExtractedProduct[],
  narrativeProducts: ExtractedProduct[],
): ExtractedProduct[] {
  const merged = [...tableProducts];
  for (const np of narrativeProducts) {
    const npSku = np.sku.trim().toLowerCase();
    const npPage = np.locator.page;
    if (!npSku || npPage == null) {
      merged.push(np);
      continue;
    }

    const samePageMatch = merged.find(
      (tp) => tp.locator.page === npPage && tp.sku.trim().toLowerCase() === npSku,
    );
    if (!samePageMatch) {
      merged.push(np);
      continue;
    }

    // Enrich only missing core/attribute fields without overwriting existing values
    if (!samePageMatch.brand && np.brand) samePageMatch.brand = np.brand;
    if (!samePageMatch.category && np.category) samePageMatch.category = np.category;
    if (!samePageMatch.description && np.description) samePageMatch.description = np.description;

    const existingKeys = new Set(samePageMatch.attributes.map((a) => a.key));
    let hasConflict = false;
    for (const attr of np.attributes) {
      if (!existingKeys.has(attr.key)) {
        samePageMatch.attributes.push(attr);
        samePageMatch.sources.push(attr);
      } else {
        const cur = samePageMatch.attributes.find((a) => a.key === attr.key);
        if (cur && cur.value.trim().toLowerCase() !== attr.value.trim().toLowerCase()) {
          hasConflict = true;
        }
      }
    }
    // If narrative disagrees on an attribute value, keep the separate candidate so
    // persistExtraction raises CONFLICT_SPEC rather than hiding the disagreement.
    if (hasConflict) {
      merged.push(np);
    }
  }
  return merged;
}
