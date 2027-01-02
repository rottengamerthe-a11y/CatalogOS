import { ATTRIBUTE_ALIAS_INDEX, ATTRIBUTE_BY_KEY, normaliseHeader } from '@catalogos/shared';
import type { TableRegion } from './pdf-tables-geometry.js';
import { resolveHeader } from './value.js';

/**
 * Semantic role of a table column.
 */
export type ColumnSemanticRole =
  | 'sku'             // Direct SKU / part number column (e.g. "Order Code", "Part No", or variant column)
  | 'specification'   // Technical attribute (e.g. "Rating", "Current", "Voltage", "Dimensions")
  | 'illustration'    // Diagram / drawing reference (e.g. "DB116440.eps", "DB16442", diagram callouts)
  | 'unknown'         // Header or data cannot be classified with sufficient confidence
  | 'ambiguous';      // Competing or conflicting interpretations

export interface VariantModifier {
  key: string;               // e.g. 'poles', 'trip_units'
  value: string;             // e.g. '1', '2', '3'
  rawValue: string;          // e.g. '1P', '2P', '3P'
  modifierType: string;      // e.g. 'pole_configuration' | 'trip_unit_configuration'
}

export interface ColumnClassification {
  tableIndex: number;
  columnIndex: number;
  headerText: string;
  headerItemIndices: number[];
  role: ColumnSemanticRole;
  attributeKey: string | null;
  variantModifiers: VariantModifier[];
  confidence: number;
  isAmbiguous: boolean;
  evidence: string[];
  warnings: string[];
  dataCellSummary: {
    totalCells: number;
    populatedCells: number;
    sampleValues: string[];
    dominantPattern?: string;
  };
}

export interface TableClassificationResult {
  tableIndex: number;
  page: number;
  hasHeaderRow: boolean;
  headerRowIndices: number[];
  columns: ColumnClassification[];
  warnings: string[];
  isExcludedNonProductTable?: boolean;
  exclusionReason?: string;
}

/**
 * Standard SKU/Part Number header keywords.
 * Must match whole words, not arbitrary substrings.
 * Covers international catalog conventions: Cat.Nos, Ordering Code, Article No, etc.
 */
const SKU_HEADER_PATTERN =
  /\b(?:part(?!\s+desc)(?:\s*(?:no\.?|numbers?|#))?|order(?:ing)?(?!\s+desc)(?:\s*(?:no\.?|code|numbers?|#))?|catalogue(?!\s+desc)(?:\s*(?:no\.?|nos\.?|numbers?|code|#))?|catalog(?!\s+desc)(?:\s*(?:no\.?|nos\.?|numbers?|code|#))?|cat(?:\.?\s*(?:nos?\.?|numbers?|#))|article(?:\s*(?:no\.?|numbers?|#))?|sku|mpn|item(?!\s+desc)(?:\s*(?:no\.?|code|numbers?|#))?|type\s+reference|reference)(?:\b|(?<=#))/i;

/**
 * Clean standalone pole and trip unit variant configurations:
 * e.g. "1P 1t", "2P 2t", "3P 3t", "4P 4t", "1P", "2P", "3P", "4P", "1 pole", "2 poles", etc.
 */
const STANDALONE_VARIANT_PATTERN =
  /^\s*\(?\s*(\d+)\s*(?:p|pole|poles)(?:\s+(\d+)\s*(?:t|trip|d|elements?))?\s*\)?\s*$/i;

/**
 * Compound / multiple variant configurations separated by slashes or commas:
 * e.g. "1P/2P", "1P / 2P", "1P, 2P", "1P/2P 1t/2t"
 */
const COMPOUND_VARIANT_PATTERN =
  /\b\d+\s*p(?:\s*\d+\s*t)?\s*[\/,]\s*\d+\s*p(?:\s*\d+\s*t)?\b/i;

/**
 * Neutral pole variants commonly found in industrial breaker catalogues:
 * e.g. "3P+N", "1P+N", "4P (3P+N)"
 */
const NEUTRAL_VARIANT_PATTERN =
  /\b\d+\s*p\s*(?:\+\s*n|\/\s*n)\b/i;

/**
 * Asymmetric pole / trip unit configurations:
 * e.g. "4P 3t", "4P 3d"
 */
const ASYMMETRIC_TRIP_PATTERN =
  /\b(\d+)\s*(?:p|pole|poles)\b\s*(\d+)\s*(?:t|trip|d|elements?)\b/i;

/**
 * General pole pattern to detect presence of pole expressions.
 */
const POLE_VARIANT_PATTERN =
  /\b(\d+)\s*(?:p|pole|poles)\b(?:\s*(\d+)\s*(?:t|trip|d|elements?))?/i;

/**
 * Technical specification keywords for detecting compound or ambiguous headers.
 */
const SPEC_KEYWORD_PATTERN =
  /\b(?:rating|current|rated\s+current|voltage|rated\s+voltage|breaking\s+capacity|interr\.?\s*rating|interrupting\s+rating|thermal\s+trip|instant\.?\s*trip|poles?|frequency|dimensions?|length|power|weight|impedance|operating\s+temperature)\b/i;

/**
 * Graphic / image / diagram file references commonly embedded in product tables.
 */
const IMAGE_FILE_PATTERN = /\.(?:eps|svg|png|jpe?g|bmp|tiff)\b/i;
const DIAGRAM_CODE_PATTERN = /^(?:db|fig|diag|img|dwg)[-_]?\d+$/i;

/**
 * Unit patterns for disambiguating bare "Rating" headers via data cell values.
 * Note: kA is intentionally excluded from CURRENT_UNIT_PATTERN because in circuit breaker
 * catalogues, kA typically denotes short-circuit breaking capacity (Icu/Ics), not rated current.
 */
const CURRENT_UNIT_PATTERN = /\b\d+(?:[.,]\d+)?\s*(?:a|amp|amps|amperes?|ma)\b/i;
const VOLTAGE_UNIT_PATTERN = /\b\d+(?:[.,]\d+)?\s*(?:v|volt|volts|kv|mv)\b/i;
const POWER_UNIT_PATTERN = /\b\d+(?:[.,]\d+)?\s*(?:w|watt|watts|kw|mw)\b/i;
const KA_UNIT_PATTERN = /\b\d+(?:[.,]\d+)?\s*ka\b/i;

/**
 * Unit patterns in header context for bare "Rating".
 */
const HEADER_CURRENT_UNIT_PATTERN = /\b(?:\(a\)|\(ma\)|\[a\]|,\s*a|in\s+a)\b/i;
const HEADER_VOLTAGE_UNIT_PATTERN = /\b(?:\(v\)|\(kv\)|\(mv\)|\[v\]|\[kv\]|,\s*v|in\s+v)\b/i;
const HEADER_POWER_UNIT_PATTERN = /\b(?:\(w\)|\(kw\)|\(mw\)|\[w\]|\[kw\]|,\s*w|in\s+w)\b/i;
const HEADER_KA_UNIT_PATTERN = /\b(?:\(ka\)|\[ka\]|,\s*ka|in\s+ka)\b/i;

/**
 * Descriptive text tokens that indicate non-SKU narrative cells (data anomaly in SKU columns).
 */
const DESCRIPTIVE_TEXT_PATTERN =
  /\b(?:circuit\s+breaker|breaker|contactor|relay|switch|enclosure|accessory|module|distribution\s+block)\b/i;

/**
 * Verified private-use glyphs observed in PDF extraction of industrial catalogue codes.
 * In ABB BuyLog (and similar symbol-font encodings):
 * - \uF06E (decimal 61550): Bullet square / symbol font placeholder (e.g. pole count)
 * - \uF074 (decimal 61556): Bullet triangle / symbol font placeholder (e.g. version)
 *
 * This pattern specifically matches private-use Unicode characters (U+E000 to U+F8FF)
 * that occur within alphanumeric token candidates.
 */
export const CATALOG_CODE_PUA_PATTERN = /[\uE000-\uF8FF]/g;

/**
 * Structural part-number patterns for catalog-code recognition.
 */
const DELIMITED_CODE_PATTERN = /^[A-Z0-9]{1,10}(?:-[A-Z0-9]{1,10}){1,4}$/i;
const COMPACT_CODE_PATTERN = /^[A-Z]{2,6}\d{1,6}[A-Z0-9]{0,12}$/i;
const COMPACT_CODE_PATTERN_ALT = /^[A-Z0-9]{1,6}\d{1,6}[A-Z0-9]{2,12}$/i;
const SPACED_CATALOG_PATTERN = /^\d(?:\s*\d){5,7}$/;
const ACCESSORY_TOKEN_PATTERN = /^(?:BMHE|EFSBI|GCWTK|PAD[34]E|PIILEG)$/i;
const NON_SKU_FRAME_RANGE_PATTERN = /^((?:\d[A-Z]{1,3}|[A-Z]{2,4}))\d+[A-Z]?\s*[-–…]\s*\1\d+[A-Z]?$/i;
const NON_SKU_STANDARDS_TOKEN_PATTERN = /^(?:NFPA\d*(?:-?[a-z]+)?|UL\d*(?:-\d+)*|CSA|IEC\d*(?:-\d+)*|ANSI|DIN\d*|EN\d{4,}(?:-\d+)*)$/i;
const NON_SKU_ILLUSTRATION_TOKEN_PATTERN = /^(?:C?DB|CPB|PB)\d+[a-z0-9.]*$/i;
const NON_SKU_ORDINAL_OR_PROSE_PATTERN = /^(?:\d+(?:st|nd|rd|th)|\d+-(?:digit|digits|inch|inches|pole|poles|pin|pins|wire|wires|foot|feet|ft|mm|cm|in|amp|amps|volt|volts|watt|watts|way|pack)|[A-Z]-\d{1,3})$/i;

export const EXCLUDED_SKU_TOKENS = new Set([
  '1P', '2P', '3P', '4P',
  '1P+N', '3P+N',
  'NO', 'NC',
  'AC', 'DC',
  'NA', 'N/A',
  'TYP', 'REF',
  'FRAME', 'POLES', 'AMPS', 'CURRENT', 'VOLTAGE', 'RATING', 'RATINGS',
  'DESCRIPTION', 'PACK', 'ORDER', 'CODE', 'PRICE', 'UNIT', 'CAT', 'CATALOG', 'CATALOGUE', 'TYPE',
  'STANDARD', 'OPTIONAL',
]);

/**
 * Narrowly scoped normalization for catalogue-code candidate matching.
 * Handles verified ABB private-use Unicode glyph patterns (\uF06E, \uF074)
 * that represent symbol-font placeholders (squares/triangles) embedded in part numbers.
 *
 * Requirements:
 * 1. Preserves original string in evidence and data structures.
 * 2. Only normalizes candidate catalogue-code tokens (4-40 chars, no spaces, not prose).
 * 3. Does not globally strip Unicode symbols from descriptions or non-code text.
 * 4. Manufacturer-agnostic: matches any PUA character embedded within alphanumeric code candidates.
 */
export function normalizeCatalogCode(token: string): string {
  if (typeof token !== 'string') return '';
  const trimmed = token.trim();
  if (trimmed.length < 4 || trimmed.length > 40) return trimmed;
  // If it contains whitespace or lowercase common words, do not normalize (protect prose)
  if (/\s/.test(trimmed) || /\b(?:the|with|for|note|see|page|and|or|from|into|over|under)\b/i.test(trimmed)) {
    return trimmed;
  }
  // Strip private-use area characters (U+E000 to U+F8FF) when embedded in alphanumeric tokens
  if (/[\uE000-\uF8FF]/.test(trimmed)) {
    const cleaned = trimmed.replace(CATALOG_CODE_PUA_PATTERN, '');
    if (cleaned.length >= 3 && /[A-Z0-9]/i.test(cleaned)) {
      return cleaned;
    }
  }
  return trimmed;
}

/**
 * Checks whether a candidate string matches strong intrinsic part-number or order-code syntax,
 * applying symbol-tolerant normalization for embedded private-use font placeholders.
 */
export function isStrongPartNumberToken(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 4 || trimmed.length > 35) return false;
  const normalized = normalizeCatalogCode(trimmed);
  const upper = normalized.toUpperCase();
  if (EXCLUDED_SKU_TOKENS.has(upper)) return false;
  if (/^[1-4](?:P(?:\s*[1-4]T|\+N)?|(?:-|\s*)POLES?)$/i.test(upper)) return false;
  if (/\b(?:diagram|figure|drawing|image|photo|section|guide|manual|catalog|product|description)\b/i.test(normalized)) return false;
  if (/^I\d{3}_\d{4,5}$/i.test(normalized)) return false;
  if (/\.(?:eps|png|jpg|tif|svg)$/i.test(normalized)) return false;
  if (/^\d+(?:[.,]\d+)?(?:\s*(?:A|V|kA|Hz|W|kW|mm|kg))?$/i.test(normalized)) return false;
  if (/^\d+(?:[.,]\d+)?\s*-\s*\d+(?:[.,]\d+)?(?:\s*(?:A|V|kA|Hz|W|kW|mm|kg|°C))?$/i.test(normalized)) return false;
  if (NON_SKU_FRAME_RANGE_PATTERN.test(normalized)) return false;
  if (NON_SKU_STANDARDS_TOKEN_PATTERN.test(normalized)) return false;
  if (NON_SKU_ILLUSTRATION_TOKEN_PATTERN.test(normalized)) return false;
  if (NON_SKU_ORDINAL_OR_PROSE_PATTERN.test(normalized)) return false;

  // Delimited alphanumeric
  if (DELIMITED_CODE_PATTERN.test(normalized) && /\d/.test(normalized) && /[A-Z]/i.test(normalized)) {
    return true;
  }

  // Compact alphanumeric with at least 2 digits and at least 2 letters
  if (COMPACT_CODE_PATTERN.test(normalized) || COMPACT_CODE_PATTERN_ALT.test(normalized)) {
    const digitCount = (normalized.match(/\d/g) || []).length;
    const letterCount = (normalized.match(/[A-Z]/gi) || []).length;
    if (digitCount >= 2 && letterCount >= 2) {
      return true;
    }
  }

  // Spaced European catalog number
  if (SPACED_CATALOG_PATTERN.test(normalized)) {
    return true;
  }

  // Known compact accessory codes
  if (ACCESSORY_TOKEN_PATTERN.test(normalized)) {
    return true;
  }

  return false;
}

/**
 * Classifies columns of reconstructed tables into semantic roles.
 */
export function classifyTableColumns(
  table: TableRegion,
): TableClassificationResult {
  // Pre-process candidate catalogue code cells in table rows to normalize PUA glyphs
  // while preserving the original extracted text on cell.originalText
  for (const r of table.rows) {
    for (const cell of r.cells) {
      const norm = normalizeCatalogCode(cell.text);
      if (norm !== cell.text) {
        (cell as any).originalText = cell.text;
        cell.text = norm;
      }
    }
  }

  const headerRowSet = new Set(table.headerRowIndices);
  let headerRowIndices = [...table.headerRowIndices];

  // Tiered header scan:
  // If the table already has an initial header row (e.g. title banner in rows 0..2)
  // and subsequent rows before data rows contain column header keywords (e.g. Amps, U.S. Ordering Code)
  // that were omitted from headerRowIndices due to font styling/hierarchy:
  if (table.headerRowIndices.length > 0) {
    for (let rIdx = 0; rIdx < Math.min(8, table.rows.length); rIdx++) {
      if (headerRowSet.has(rIdx)) continue;
      const row = table.rows[rIdx];
      if (!row) continue;
      const rowTexts = row.cells.map((c) => c.text.trim()).filter(Boolean);
      if (rowTexts.length === 0) continue;
      if (rowTexts.some((t) => t.startsWith('•'))) continue;
      if (row.cells.length === 1 && (row.cells[0]!.colSpan ?? 1) >= 3) break;

      let hasSkuHdr = rowTexts.some((txt) => SKU_HEADER_PATTERN.test(txt));
      let hasSpecHdr = rowTexts.some((txt) => SPEC_KEYWORD_PATTERN.test(txt) || /^amps?$/i.test(txt));
      const hasDataRating = rowTexts.some((txt) => /^\d+(?:[.,]\d+)?\s*(?:A|V|kA|Hz|W|kW|mm|kg)?$/i.test(txt));
      const hasDataCode = rowTexts.some((txt) => isStrongPartNumberToken(txt));

      // Stacked multi-row column headers (e.g. "Catalog" on rIdx-1 + "Number" on rIdx)
      let stackedWithPrev = false;
      if (!hasDataRating && !hasDataCode && rIdx > 0) {
        const prevRow = table.rows[rIdx - 1];
        const prevTexts = prevRow ? prevRow.cells.map((c) => c.text.trim()).filter(Boolean) : [];
        const prevHasData =
          prevTexts.some((txt) => /^\d+(?:[.,]\d+)?\s*(?:A|V|kA|Hz|W|kW|mm|kg)?$/i.test(txt)) ||
          prevTexts.some((txt) => isStrongPartNumberToken(txt)) ||
          prevTexts.some((t) => t.startsWith('•'));
        if (prevRow && prevTexts.length > 0 && !prevHasData) {
          for (const cell of row.cells) {
            const currTxt = cell.text.trim();
            if (!currTxt) continue;
            const prevCell = prevRow.cells.find((p) => p.columnIndex === cell.columnIndex);
            const prevTxt = prevCell?.text.trim() ?? '';
            if (!prevTxt) continue;
            const combined = `${prevTxt} ${currTxt}`;
            if (!SKU_HEADER_PATTERN.test(prevTxt) && !SKU_HEADER_PATTERN.test(currTxt) && SKU_HEADER_PATTERN.test(combined)) {
              hasSkuHdr = true;
              stackedWithPrev = true;
            }
            if (!SPEC_KEYWORD_PATTERN.test(prevTxt) && !SPEC_KEYWORD_PATTERN.test(currTxt) && SPEC_KEYWORD_PATTERN.test(combined)) {
              hasSpecHdr = true;
              stackedWithPrev = true;
            }
            if (
              /^(?:interr\.?|interrupting|thermal|instant\.?\s*trip)$/i.test(prevTxt) &&
              /^(?:rating|trip\s*\(a\)|\(a\))$/i.test(currTxt)
            ) {
              hasSpecHdr = true;
              stackedWithPrev = true;
            }
          }
        }
      }
      if (!hasDataRating && !hasDataCode && rowTexts.every((t) => /^@\s*\d+(?:\s*\/\s*\d+)?\s*v$/i.test(t))) {
        hasSpecHdr = true;
      }

      if ((hasSkuHdr || hasSpecHdr) && !hasDataRating && !hasDataCode) {
        if (stackedWithPrev && !headerRowSet.has(rIdx - 1)) {
          headerRowIndices.push(rIdx - 1);
          headerRowSet.add(rIdx - 1);
        }
        headerRowIndices.push(rIdx);
        headerRowSet.add(rIdx);
        // If a subsequent row is verified as a column header, purge any preceding candidate header
        // that contains an independently verified part-number token and no header keywords
        if (hasSkuHdr) {
          headerRowIndices = headerRowIndices.filter((hIdx) => {
            if (hIdx >= rIdx) return true;
            const hRow = table.rows.find((r) => r.rowIndex === hIdx);
            const hasCode = hRow && hRow.cells.some((c) => isStrongPartNumberToken(c.text.trim()));
            const hasHdrWords = hRow && hRow.cells.some((c) => SKU_HEADER_PATTERN.test(c.text.trim()));
            return !(hasCode && !hasHdrWords);
          });
          headerRowSet.clear();
          headerRowIndices.forEach((h) => headerRowSet.add(h));
        }
      } else if (hasDataRating || hasDataCode) {
        // Stop scanning when real product data rows start
        break;
      }
    }
  }
  headerRowIndices.sort((a, b) => a - b);

  const topHeaderScanText = table.rows
    .slice(0, 8)
    .flatMap((r) => r.cells.map((c) => c.text.trim()))
    .filter(Boolean)
    .join(' | ');
  const hasIndexTitleOrContext = /\b(?:article\s*no\.?\s*index|export\s*markings?)\b/i.test(topHeaderScanText);
  const hasArticleNoCol = /\barticle\s*no\.?\b/i.test(topHeaderScanText);
  const hasPageCol = /\bpage\b/i.test(topHeaderScanText);
  const hasEccnCol = /\beccn\b/i.test(topHeaderScanText);
  const hasAlCol = /(?:^|\|\s*|\b)AL(?:\s*\||$|\b)/.test(topHeaderScanText);
  const isAppendixExportIndex =
    hasEccnCol && hasAlCol && hasPageCol && (hasArticleNoCol || hasIndexTitleOrContext);
  const exclusionReason = isAppendixExportIndex
    ? 'NON_PRODUCT_APPENDIX_EXPORT_INDEX: Excluded appendix index table ("Article No. index incl. export markings" with Article No., Page, ECCN, and AL headers).'
    : undefined;

  const result: TableClassificationResult = {
    tableIndex: table.tableIndex,
    page: table.page,
    hasHeaderRow: headerRowIndices.length > 0,
    headerRowIndices,
    columns: [],
    warnings: exclusionReason ? [exclusionReason] : [],
    ...(isAppendixExportIndex ? { isExcludedNonProductTable: true, exclusionReason } : {}),
  };

  const dataRows = table.rows.filter((r) => !headerRowSet.has(r.rowIndex));

  for (const col of table.columns) {
    const colIdx = col.index;

    // 1. Extract header text per header row level and source item indices
    const headerRowTexts: string[] = [];
    const headerItemIndices: number[] = [];

    for (const hIdx of headerRowIndices) {
      const hRow = table.rows.find((r) => r.rowIndex === hIdx);
      if (hRow) {
        let cell = hRow.cells.find((c) => c && (c.columnIndex === colIdx || (c as any).col === colIdx));
        if (!cell || !cell.text.trim()) {
          // Check if any spanning cell in hRow covers colIdx
          const spanning = hRow.cells.find((c) => {
            if (!c || !c.text.trim()) return false;
            const cCol = c.columnIndex ?? (c as any).col ?? 0;
            const cSpan = c.colSpan ?? 1;
            return cCol <= colIdx && colIdx < cCol + cSpan;
          });
          if (spanning) {
            cell = spanning;
          }
        }
        if (cell && cell.text.trim()) {
          headerRowTexts.push(cell.text.trim());
          headerItemIndices.push(...cell.itemIndices);
        }
      }
    }

    const joinedHeaderText = headerRowTexts.join(' ').trim();

    // 2. Profile data cells in this column
    const colDataCells = dataRows
      .map((r) => r.cells[colIdx])
      .filter((c): c is NonNullable<typeof c> => c !== undefined);

    const populatedValues = colDataCells
      .map((c) => c.text.trim())
      .filter((t) => t.length > 0);

    const dataCellSummary = {
      totalCells: colDataCells.length,
      populatedCells: populatedValues.length,
      sampleValues: populatedValues.slice(0, 5),
    };

    // 3. Classify column using both individual header row texts and joined text
    const classification = classifySingleColumn(
      table.tableIndex,
      colIdx,
      joinedHeaderText,
      headerRowTexts,
      headerItemIndices,
      populatedValues,
      dataCellSummary,
    );

    result.columns.push(classification);
  }

  // Cross-column sanity check: if all columns are unknown, report warning
  if (
    result.columns.length > 0 &&
    result.columns.every((c) => c.role === 'unknown' || c.role === 'ambiguous')
  ) {
    result.warnings.push(
      `Table ${table.tableIndex + 1} (Page ${table.page}) has no columns recognized with high confidence.`,
    );
  }

  // Structural marketing overview chart gate (e.g. Schneider P4-T0 "Easy to Choose" comparison matrix):
  // Exclude only when ALL hold:
  // 1. Zero explicit SKU columns and no SKU header hints in the table.
  // 2. Multiple marketing-bullet prose rows (>= 2 rows starting with "> ").
  // 3. Explicit multi-rating summary row (e.g. "15 A 60 A 125 A") or marketing slogan.
  // 4. Zero commercial-length (>= 11 char) or spaced/hyphenated catalog SKUs in data rows.
  if (!result.isExcludedNonProductTable && result.columns.every((c) => c.role !== 'sku')) {
    const hasAnySkuHeaderHint = table.rows.slice(0, 4).some((r) =>
      r.cells.some((c) =>
        /\b(?:cat(?:\.?\s*nos?\.?)?|catalog(?:ue)?\s*(?:no\.?|number|code)?|order(?:ing)?\s*(?:no\.?|code)|part\s*(?:no\.?|number)|[1-4]P\s+[1-4][td])\b/i.test(
          c.text.trim(),
        ),
      ),
    );
    if (!hasAnySkuHeaderHint) {
      const allRowTexts = table.rows.map((r) => r.cells.map((c) => c.text.trim()).filter(Boolean));
      const bulletRowCount = allRowTexts.filter((cells) => cells.some((t) => /^>\s+[A-Za-z]/.test(t))).length;
      const hasMultiRatingSummaryOrSlogan = allRowTexts.some((cells) =>
        cells.some(
          (t) =>
            /(?:\d+\s*A\s+){2,}\d+\s*A/i.test(t) ||
            /\b(?:so\s+easy|easy\s+to\s+choose|brings\s+you\s+easy\s+solutions)\b/i.test(t),
        ),
      );
      const hasLongOrSpacedCommercialSku = dataRows.some((r) =>
        r.cells.some((c) => {
          const t = c.text.trim();
          if (!t || /\s/.test(t)) {
            return /^(?:\d{3}\s\d{2,3}|\d\s\d{3}\s\d{2})$/.test(t);
          }
          return t.length >= 11 && isStrongPartNumberToken(t);
        }),
      );
      if (bulletRowCount >= 2 && hasMultiRatingSummaryOrSlogan && !hasLongOrSpacedCommercialSku) {
        const msg =
          'NON_PRODUCT_MARKETING_COMPARISON_CHART: Excluded marketing overview/comparison chart with feature bullets, zero SKU columns, and no commercial ordering SKUs.';
        result.isExcludedNonProductTable = true;
        result.exclusionReason = msg;
        result.warnings.push(msg);
      }
    }
  }

  return result;
}

function resolveSpecHeader(text: string): { key: string; confidence: number; label: string } | null {
  if (!text) return null;
  const norm = normaliseHeader(text);
  if (norm === 'amps' || norm === 'amp') {
    return { key: 'current', confidence: 0.9, label: 'Rated current' };
  }
  const direct = resolveHeader(text);
  if (direct && direct.key !== 'sku') {
    const def = ATTRIBUTE_BY_KEY[direct.key];
    return { key: direct.key, confidence: direct.confidence, label: def?.label ?? direct.key };
  }

  return null;
}

function classifySingleColumn(
  tableIndex: number,
  columnIndex: number,
  joinedHeaderText: string,
  headerRowTexts: string[],
  headerItemIndices: number[],
  dataValues: string[],
  dataCellSummary: ColumnClassification['dataCellSummary'],
): ColumnClassification {
  const evidence: string[] = [];
  const warnings: string[] = [];
  let role: ColumnSemanticRole = 'unknown';
  let attributeKey: string | null = null;
  const variantModifiers: VariantModifier[] = [];
  let confidence = 0.0;
  let isAmbiguous = false;

  const hasHeader = joinedHeaderText.length > 0;

  // A. Check for Illustration / Diagram columns first
  const hasImageFileInData = dataValues.some((v) => IMAGE_FILE_PATTERN.test(v));
  const imageCountInData = dataValues.filter(
    (v) => IMAGE_FILE_PATTERN.test(v) || DIAGRAM_CODE_PATTERN.test(v),
  ).length;
  const isImageHeader =
    /\b(?:diagram|figure|drawing|illustration|image|photo)\b/i.test(joinedHeaderText) ||
    IMAGE_FILE_PATTERN.test(joinedHeaderText) ||
    DIAGRAM_CODE_PATTERN.test(joinedHeaderText);

  if (
    isImageHeader ||
    hasImageFileInData ||
    (dataValues.length > 0 && imageCountInData / dataValues.length >= 0.5)
  ) {
    role = 'illustration';
    confidence = isImageHeader ? 0.9 : hasImageFileInData ? 0.85 : 0.75;
    evidence.push(
      isImageHeader
        ? `Header '${joinedHeaderText}' matches diagram/illustration naming`
        : hasImageFileInData
        ? `Data cells contain image file reference (e.g. '${dataValues.find((v) => IMAGE_FILE_PATTERN.test(v))}')`
        : `${imageCountInData}/${dataValues.length} data cells contain diagram references`,
    );
    return {
      tableIndex,
      columnIndex,
      headerText: joinedHeaderText,
      headerItemIndices,
      role,
      attributeKey: null,
      variantModifiers,
      confidence,
      isAmbiguous: false,
      evidence,
      warnings,
      dataCellSummary,
    };
  }

  // B. Ambiguity check: header contains contradictory signals (e.g. "Rating / Order Code" or "Part No / Voltage")
  const lowestHeaderText = headerRowTexts.length > 0 ? headerRowTexts[headerRowTexts.length - 1]! : joinedHeaderText;
  const stackedBottomHeader = headerRowTexts.length >= 2 ? headerRowTexts.slice(-2).join(' ') : lowestHeaderText;
  const lowestHasSku =
    SKU_HEADER_PATTERN.test(lowestHeaderText) ||
    (headerRowTexts.length >= 2 && SKU_HEADER_PATTERN.test(stackedBottomHeader) && !SPEC_KEYWORD_PATTERN.test(stackedBottomHeader));
  const lowestSpec =
    resolveSpecHeader(lowestHeaderText) ??
    (headerRowTexts.length >= 2 && !lowestHasSku ? resolveSpecHeader(stackedBottomHeader) : null);
  const lowestHasSpec = SPEC_KEYWORD_PATTERN.test(lowestHeaderText);

  const hasSkuKeyword = SKU_HEADER_PATTERN.test(joinedHeaderText);
  const hasSpecKeyword = SPEC_KEYWORD_PATTERN.test(joinedHeaderText);

  // If the lowest header specifically resolves to an attribute (e.g. "Amps")
  // or specifically to an SKU (e.g. "U.S. Ordering Code"),
  // stacked headers like "3-pole / U.S. Ordering Code" or "Ordering codes / Amps"
  // do not create a conflicting ambiguity on this column.
  const isHierarchicalDisambiguated =
    headerRowTexts.length > 1 &&
    ((lowestSpec && !lowestHasSku) || (lowestHasSku && !lowestHasSpec));

  if ((lowestHasSku && lowestHasSpec) || (hasSkuKeyword && hasSpecKeyword && !isHierarchicalDisambiguated)) {
    isAmbiguous = true;
    role = 'ambiguous';
    confidence = 0.4;
    warnings.push(
      `Header '${joinedHeaderText}' contains conflicting signals: matches both SKU and specification keywords`,
    );
    evidence.push(`Conflicting header matches: contains SKU keyword and specification keyword`);
    return {
      tableIndex,
      columnIndex,
      headerText: joinedHeaderText,
      headerItemIndices,
      role,
      attributeKey: null,
      variantModifiers,
      confidence,
      isAmbiguous,
      evidence,
      warnings,
      dataCellSummary,
    };
  }

  // C. Variant-defining headers and compound variant checks
  const candidateTextsToScan = [
    ...headerRowTexts.slice().reverse(),
    joinedHeaderText,
  ];

  for (const text of candidateTextsToScan) {
    if (!text.trim()) continue;

    // C.1. Compound configurations (e.g. "1P/2P", "1P / 2P", "1P, 2P")
    if (COMPOUND_VARIANT_PATTERN.test(text)) {
      isAmbiguous = true;
      role = 'ambiguous';
      confidence = 0.4;
      warnings.push(
        `Compound variant configuration in header '${text}' (multiple configurations) cannot be safely represented without semantic loss`,
      );
      evidence.push(
        `Header '${text}' contains compound variant configurations; marked ambiguous to prevent partial data loss`,
      );
      return {
        tableIndex,
        columnIndex,
        headerText: joinedHeaderText,
        headerItemIndices,
        role,
        attributeKey: null,
        variantModifiers,
        confidence,
        isAmbiguous,
        evidence,
        warnings,
        dataCellSummary,
      };
    }

    // C.2. Neutral pole configurations (e.g. "3P+N", "1P+N")
    if (NEUTRAL_VARIANT_PATTERN.test(text)) {
      isAmbiguous = true;
      role = 'ambiguous';
      confidence = 0.4;
      warnings.push(
        `Unsupported variant configuration in header '${text}' (neutral pole '+N') cannot be safely represented without semantic loss`,
      );
      evidence.push(
        `Header '${text}' contains neutral pole configuration; marked ambiguous rather than discarding neutral component`,
      );
      return {
        tableIndex,
        columnIndex,
        headerText: joinedHeaderText,
        headerItemIndices,
        role,
        attributeKey: null,
        variantModifiers,
        confidence,
        isAmbiguous,
        evidence,
        warnings,
        dataCellSummary,
      };
    }

    // C.3. Pole + trip-unit configurations (e.g. "4P 3t", "4P 3d"):
    // Valid IEC configurations have 1 <= tripUnits <= poles (poles in 1..4).
    // Reject only impossible/malformed combinations (e.g. 3P 4t, 0P 1t).
    const asymMatch = text.match(ASYMMETRIC_TRIP_PATTERN);
    if (asymMatch && asymMatch[1] && asymMatch[2]) {
      const poleNum = Number(asymMatch[1]);
      const tripNum = Number(asymMatch[2]);
      const isImpossibleAsym =
        !Number.isFinite(poleNum) ||
        !Number.isFinite(tripNum) ||
        poleNum < 1 ||
        poleNum > 4 ||
        tripNum < 1 ||
        tripNum > poleNum;
      if (isImpossibleAsym) {
        isAmbiguous = true;
        role = 'ambiguous';
        confidence = 0.4;
        warnings.push(
          `Asymmetric variant configuration in header '${text}' (poles=${asymMatch[1]}, trip_units=${asymMatch[2]}) is invalid and cannot be safely represented`,
        );
        evidence.push(
          `Header '${text}' contains invalid pole/trip configuration; marked ambiguous`,
        );
        return {
          tableIndex,
          columnIndex,
          headerText: joinedHeaderText,
          headerItemIndices,
          role,
          attributeKey: null,
          variantModifiers,
          confidence,
          isAmbiguous,
          evidence,
          warnings,
          dataCellSummary,
        };
      }
    }

    // C.4. Compound banner header combining model/banner text with variant expressions
    // e.g. "EZC100N/H 1P/2P" or "EZC100/125B/F/N/H 3P" or "EZC100 1P"
    // Do NOT trigger when the header stack also contains a specification keyword (e.g. "Rating").
    const hasSpecInHeaderStack =
      SPEC_KEYWORD_PATTERN.test(joinedHeaderText) ||
      candidateTextsToScan.some((t) => SPEC_KEYWORD_PATTERN.test(t) || /^ratings?$/i.test(t.trim()));
    if (
      POLE_VARIANT_PATTERN.test(text) &&
      !STANDALONE_VARIANT_PATTERN.test(text) &&
      !SKU_HEADER_PATTERN.test(text) &&
      !SPEC_KEYWORD_PATTERN.test(text) &&
      !hasSpecInHeaderStack
    ) {
      isAmbiguous = true;
      role = 'unknown';
      confidence = 0.3;
      warnings.push(
        `Header '${joinedHeaderText}' combines model/banner text and variant configurations; cannot be classified as a standalone variant column`,
      );
      evidence.push(
        `Header '${text}' contains model/banner text alongside variant expression; preserved raw without partial variant extraction`,
      );
      return {
        tableIndex,
        columnIndex,
        headerText: joinedHeaderText,
        headerItemIndices,
        role,
        attributeKey: null,
        variantModifiers,
        confidence,
        isAmbiguous,
        evidence,
        warnings,
        dataCellSummary,
      };
    }

    // C.5. Clean standalone variant configuration (e.g. "1P", "2P", "3P", "1P 1t", "2P 2t", "3P 3t", "4P 4t")
    const cleanMatch = text.match(STANDALONE_VARIANT_PATTERN);
    if (cleanMatch) {
      const poleCount = cleanMatch[1]!;
      const tripCount = cleanMatch[2];

      variantModifiers.push({
        key: 'poles',
        value: poleCount,
        rawValue: `${poleCount}P`,
        modifierType: 'pole_configuration',
      });

      if (tripCount) {
        variantModifiers.push({
          key: 'trip_units',
          value: tripCount,
          rawValue: `${tripCount}t`,
          modifierType: 'trip_unit_configuration',
        });
      }

      role = 'sku';
      attributeKey = 'sku';
      confidence = 0.85;
      evidence.push(
        `Header '${text}' matches variant configuration: poles=${poleCount}${tripCount ? `, trip_units=${tripCount}` : ''}`,
      );

      // Profile data cells for descriptive text anomaly
      for (const val of dataValues) {
        if (DESCRIPTIVE_TEXT_PATTERN.test(val)) {
          warnings.push(
            `Data cell contains descriptive text ('${val}') rather than a product SKU / part number`,
          );
          evidence.push(`Data anomaly detected: data cell contains descriptive text ('${val}')`);
          break;
        }
      }

      if (dataValues.length > 0) {
        const sample = dataValues[0]!;
        const normSample = normalizeCatalogCode(sample);
        if (normSample.length > 0 && normSample.length < 30 && !DESCRIPTIVE_TEXT_PATTERN.test(normSample) && !/\b(when|where|is|are|the|with)\b/i.test(normSample)) {
          evidence.push(`Data cells contain compact alphanumeric identifiers (sample: '${sample}')`);
        }
      }

      return {
        tableIndex,
        columnIndex,
        headerText: joinedHeaderText,
        headerItemIndices,
        role,
        attributeKey,
        variantModifiers,
        confidence,
        isAmbiguous: false,
        evidence,
        warnings,
        dataCellSummary,
      };
    }
  }

  // D. Standard SKU / Part Number header
  if ((hasSkuKeyword && !lowestSpec) || lowestHasSku) {
    role = 'sku';
    attributeKey = 'sku';
    confidence = 0.9;
    evidence.push(`Header '${joinedHeaderText}' matches standard part number/order code keywords`);

    for (const val of dataValues) {
      if (DESCRIPTIVE_TEXT_PATTERN.test(val)) {
        warnings.push(
          `Data cell contains descriptive text ('${val}') rather than a product SKU / part number`,
        );
        evidence.push(`Data anomaly detected: data cell contains descriptive text ('${val}')`);
        break;
      }
    }

    return {
      tableIndex,
      columnIndex,
      headerText: joinedHeaderText,
      headerItemIndices,
      role,
      attributeKey,
      variantModifiers,
      confidence,
      isAmbiguous: false,
      evidence,
      warnings,
      dataCellSummary,
    };
  }

  // E. Technical specification header (via dictionary and resolveSpecHeader)
  for (const text of candidateTextsToScan) {
    const resolvedSpec = resolveSpecHeader(text);
    if (resolvedSpec) {
      role = 'specification';
      attributeKey = resolvedSpec.key;
      confidence = resolvedSpec.confidence;
      evidence.push(
        `Header '${text}' resolved to attribute '${resolvedSpec.key}' (${resolvedSpec.label}) with ${(resolvedSpec.confidence * 100).toFixed(0)}% dictionary confidence`,
      );

      // Use data cell profiling as supporting evidence
      const def = ATTRIBUTE_BY_KEY[resolvedSpec.key];
      if (def?.dataType === 'number' && dataValues.length > 0) {
        const numericHits = dataValues.filter((v) => /\d/.test(v)).length;
        const numRatio = numericHits / dataValues.length;
        if (numRatio >= 0.7) {
          evidence.push(
            `Data profiling confirms numeric values in ${numericHits}/${dataValues.length} cells`,
          );
          confidence = Math.min(0.95, confidence + 0.05);
        } else if (numRatio < 0.3) {
          warnings.push(
            `Header indicates numeric attribute '${def.key}', but only ${numericHits}/${dataValues.length} data cells contain digits`,
          );
          confidence = Math.max(0.3, confidence - 0.2);
          isAmbiguous = true;
        }
      }

      return {
        tableIndex,
        columnIndex,
        headerText: joinedHeaderText,
        headerItemIndices,
        role,
        attributeKey,
        variantModifiers,
        confidence,
        isAmbiguous,
        evidence,
        warnings,
        dataCellSummary,
      };
    }
  }

  // E.3. Contextual Frame -> frame_compatibility only when cell values are explicit frame codes
  const isBareFrameHeader = candidateTextsToScan.some((t) => normaliseHeader(t) === 'frame');
  if (isBareFrameHeader && dataValues.length > 0) {
    const frameHits = dataValues.filter((v) => /^[A-Z]{1,3}(?:\s*,\s*[A-Z]{1,3})*$/i.test(v)).length;
    if (frameHits / dataValues.length >= 0.6) {
      return {
        tableIndex,
        columnIndex,
        headerText: joinedHeaderText,
        headerItemIndices,
        role: 'specification',
        attributeKey: 'frame_compatibility',
        variantModifiers,
        confidence: 0.85,
        isAmbiguous: false,
        evidence: [
          `Header 'Frame' confirmed as frame_compatibility by ${frameHits}/${dataValues.length} frame-code cells`,
        ],
        warnings,
        dataCellSummary,
      };
    }
  }

  // E.2. Bare Rating / Ratings header (or merged banner ending with standalone "Rating")
  const isRatingHeader =
    candidateTextsToScan.some((t) => {
      const norm = normaliseHeader(t);
      return norm === 'rating' || norm === 'ratings' || /^ratings?(?:\s*\(.*?\))?$/i.test(t.trim());
    }) || /\bratings?$/i.test(joinedHeaderText.trim());

  if (isRatingHeader) {
    const currentCount = dataValues.filter((v) => CURRENT_UNIT_PATTERN.test(v)).length;
    const voltageCount = dataValues.filter((v) => VOLTAGE_UNIT_PATTERN.test(v)).length;
    const powerCount = dataValues.filter((v) => POWER_UNIT_PATTERN.test(v)).length;
    const kaCount = dataValues.filter((v) => KA_UNIT_PATTERN.test(v)).length;
    const ampRatio = dataValues.length > 0 ? currentCount / dataValues.length : 0;

    const hasHeaderCurrent = HEADER_CURRENT_UNIT_PATTERN.test(joinedHeaderText);
    const hasHeaderVoltage = HEADER_VOLTAGE_UNIT_PATTERN.test(joinedHeaderText);
    const hasHeaderPower = HEADER_POWER_UNIT_PATTERN.test(joinedHeaderText);
    const hasHeaderKa =
      HEADER_KA_UNIT_PATTERN.test(joinedHeaderText) &&
      !/\bratings?$/i.test(joinedHeaderText.trim());

    // Only treat kA as breaking-capacity ambiguity when it is NOT overwhelmed by >= 70% pure Ampere cells
    // (which occurs when a single trailing next-table banner row is absorbed into col 0).
    const hasKaEvidence = (hasHeaderKa || kaCount > 0) && !(ampRatio >= 0.7 && kaCount <= 1);

    // Conservative handling for kA under bare Rating:
    // In circuit-breaker catalogues, kA can represent short-circuit breaking capacity (Icu/Ics).
    // It must NOT automatically resolve to current.
    if (hasKaEvidence) {
      role = 'specification';
      attributeKey = null;
      isAmbiguous = true;

      if (currentCount > 0) {
        // Mixed A and kA values
        confidence = 0.45;
        warnings.push(
          "Header 'Rating' contains mixed current (A) and breaking capacity (kA) data cell units; cannot safely assign attribute key.",
        );
        evidence.push(
          `Data cells contain both ampere (${currentCount}) and kiloampere (${kaCount}) values under bare 'Rating' header; attribute key left unassigned due to conflicting unit signals`,
        );
      } else {
        // Pure kA values or kA in header
        confidence = 0.5;
        warnings.push(
          "Header 'Rating' with kA values could represent breaking capacity rather than rated current; attribute key unassigned to prevent misclassification.",
        );
        evidence.push(
          "Header 'Rating' has kiloampere (kA) unit signals; kA in circuit breaker catalogues may indicate short-circuit breaking capacity rather than rated current; attribute key left unassigned",
        );
      }

      return {
        tableIndex,
        columnIndex,
        headerText: joinedHeaderText,
        headerItemIndices,
        role,
        attributeKey,
        variantModifiers,
        confidence,
        isAmbiguous,
        evidence,
        warnings,
        dataCellSummary,
      };
    }

    const isCurrent = hasHeaderCurrent || (currentCount > 0 && currentCount / dataValues.length >= 0.5);
    const isVoltage = hasHeaderVoltage || (voltageCount > 0 && voltageCount / dataValues.length >= 0.5);
    const isPower = hasHeaderPower || (powerCount > 0 && powerCount / dataValues.length >= 0.5);

    if (isCurrent && !isVoltage && !isPower) {
      role = 'specification';
      attributeKey = 'current';
      confidence = 0.85;
      evidence.push(
        `Header 'Rating' resolved to attribute 'current' based on corroborating current unit evidence in ${
          currentCount > 0
            ? `data cells (e.g. '${dataValues.find((v) => CURRENT_UNIT_PATTERN.test(v))}')`
            : 'header context'
        }`,
      );
      return {
        tableIndex,
        columnIndex,
        headerText: joinedHeaderText,
        headerItemIndices,
        role,
        attributeKey,
        variantModifiers,
        confidence,
        isAmbiguous: false,
        evidence,
        warnings,
        dataCellSummary,
      };
    } else if (isVoltage && !isCurrent && !isPower) {
      role = 'specification';
      attributeKey = 'voltage';
      confidence = 0.85;
      evidence.push(
        `Header 'Rating' resolved to attribute 'voltage' based on corroborating voltage unit evidence in ${
          voltageCount > 0
            ? `data cells (e.g. '${dataValues.find((v) => VOLTAGE_UNIT_PATTERN.test(v))}')`
            : 'header context'
        }`,
      );
      return {
        tableIndex,
        columnIndex,
        headerText: joinedHeaderText,
        headerItemIndices,
        role,
        attributeKey,
        variantModifiers,
        confidence,
        isAmbiguous: false,
        evidence,
        warnings,
        dataCellSummary,
      };
    } else if (isPower && !isCurrent && !isVoltage) {
      role = 'specification';
      attributeKey = 'power';
      confidence = 0.85;
      evidence.push(
        `Header 'Rating' resolved to attribute 'power' based on corroborating power unit evidence in ${
          powerCount > 0
            ? `data cells (e.g. '${dataValues.find((v) => POWER_UNIT_PATTERN.test(v))}')`
            : 'header context'
        }`,
      );
      return {
        tableIndex,
        columnIndex,
        headerText: joinedHeaderText,
        headerItemIndices,
        role,
        attributeKey,
        variantModifiers,
        confidence,
        isAmbiguous: false,
        evidence,
        warnings,
        dataCellSummary,
      };
    } else {
      // Dimensionless numbers or no corroborating unit evidence!
      role = 'specification';
      attributeKey = null;
      confidence = 0.5;
      isAmbiguous = true;
      warnings.push("Header 'Rating' lacks electrical unit context; attribute key unassigned.");
      evidence.push(
        "Header 'Rating' recognized as specification, but data cells lack explicit electrical units (e.g. A, V, W); attribute key left unassigned to prevent false classification",
      );
      return {
        tableIndex,
        columnIndex,
        headerText: joinedHeaderText,
        headerItemIndices,
        role,
        attributeKey,
        variantModifiers,
        confidence,
        isAmbiguous,
        evidence,
        warnings,
        dataCellSummary,
      };
    }
  }

  // F. Missing Header or Unrecognized Header
  if (!hasHeader) {
    warnings.push('Column has no header text in detected header rows');
    // If column has data cells, profile them cautiously
    if (dataValues.length > 0) {
      // Check if all data values are clearly numeric ratings (e.g. "15 A", "20 A")
      const currentHits = dataValues.filter((v) => CURRENT_UNIT_PATTERN.test(v)).length;
      if (currentHits / dataValues.length >= 0.8) {
        role = 'specification';
        attributeKey = 'current';
        confidence = 0.55;
        evidence.push(
          `Header missing; ${currentHits}/${dataValues.length} data cells match current rating format (e.g. '15 A')`,
        );
        warnings.push('Specification inferred from data cell values without header confirmation');
        return {
          tableIndex,
          columnIndex,
          headerText: joinedHeaderText,
          headerItemIndices,
          role,
          attributeKey,
          variantModifiers,
          confidence,
          isAmbiguous: false,
          evidence,
          warnings,
          dataCellSummary,
        };
      }

      // Check if data values look like alphanumeric codes without a header
      const codeHits = dataValues.filter((v) => /^[A-Z0-9_-]{4,20}$/i.test(normalizeCatalogCode(v))).length;
      if (codeHits / dataValues.length >= 0.7) {
        // PER USER REQUIREMENT: Do NOT classify every alphanumeric column as SKU.
        // Mark as unknown/ambiguous rather than blindly assuming SKU.
        role = 'unknown';
        confidence = 0.3;
        warnings.push(
          `Header missing; data cells contain alphanumeric tokens, but SKU role cannot be asserted without header evidence`,
        );
        evidence.push(
          `${codeHits}/${dataValues.length} data cells contain alphanumeric codes, but header is absent`,
        );
        return {
          tableIndex,
          columnIndex,
          headerText: joinedHeaderText,
          headerItemIndices,
          role,
          attributeKey: null,
          variantModifiers,
          confidence,
          isAmbiguous: true,
          evidence,
          warnings,
          dataCellSummary,
        };
      }
    }

    role = 'unknown';
    confidence = 0.1;
    evidence.push('Header missing and data cells do not match any recognized specific pattern');
    return {
      tableIndex,
      columnIndex,
      headerText: joinedHeaderText,
      headerItemIndices,
      role,
      attributeKey: null,
      variantModifiers,
      confidence,
      isAmbiguous: false,
      evidence,
      warnings,
      dataCellSummary,
    };
  }

  // Header exists but is unrecognized
  // Check if data values look like alphanumeric codes
  const codeHits = dataValues.filter((v) => /^[A-Z0-9_-]{4,20}$/i.test(normalizeCatalogCode(v))).length;
  if (dataValues.length > 0 && codeHits / dataValues.length >= 0.7) {
    // Unrecognized header with alphanumeric values: MUST NOT blindly classify as SKU
    role = 'unknown';
    confidence = 0.35;
    isAmbiguous = true;
    warnings.push(
      `Unrecognized header '${joinedHeaderText}' with alphanumeric data cells. Cannot deterministically confirm as SKU without supporting keywords.`,
    );
    evidence.push(
      `Header '${joinedHeaderText}' is not in attribute dictionary, though ${codeHits}/${dataValues.length} data cells contain alphanumeric codes`,
    );
    return {
      tableIndex,
      columnIndex,
      headerText: joinedHeaderText,
      headerItemIndices,
      role,
      attributeKey: null,
      variantModifiers,
      confidence,
      isAmbiguous: true,
      evidence,
      warnings,
      dataCellSummary,
    };
  }

  role = 'unknown';
  confidence = 0.2;
  warnings.push(`Unrecognized column header: '${joinedHeaderText}'`);
  evidence.push(`Header '${joinedHeaderText}' could not be matched to dictionary attributes, SKUs, or configurations`);

  return {
    tableIndex,
    columnIndex,
    headerText: joinedHeaderText,
    headerItemIndices,
    role,
    attributeKey: null,
    variantModifiers,
    confidence,
    isAmbiguous: false,
    evidence,
    warnings,
    dataCellSummary,
  };
}
