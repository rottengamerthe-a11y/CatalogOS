import type { TableCell, TableRegion, TableRow } from './pdf-tables-geometry.js';
import {
  classifyTableColumns,
  normalizeCatalogCode,
  type ColumnClassification,
  type TableClassificationResult,
} from './pdf-table-classifier.js';

/**
 * Semantic role / category of a reconstructed table row.
 */
export type TableRowType =
  | 'data'             // Genuine product or specification data row
  | 'section_heading'  // Product-family or section heading
  | 'table_header'     // Primary or repeated table header row
  | 'footnote'         // Explanatory note, disclaimer, or footnote
  | 'banner'           // Contextual product-family or category banner spanning columns
  | 'unknown';         // Insufficient or conflicting evidence

/**
 * A classified table row preserving complete geometric provenance.
 */
export interface ClassifiedRow {
  /** 0-based index of this row within the original TableRegion. */
  rowIndex: number;
  /** Classified row category. */
  rowType: TableRowType;
  /** Diagnostic confidence in this row classification [0, 1]. */
  confidence: number;
  /** Whether the classification is ambiguous or borderline. */
  isAmbiguous: boolean;
  /** Human-readable explanation of signals used. */
  evidence: string[];
  /** Warnings about anomalies or classification uncertainty. */
  warnings: string[];
  /** Lossless reference to the original TableRow. */
  rawRow: TableRow;
  /** All source item indices contributing to this row. */
  itemIndices: number[];
}

/**
 * A segmented section within a reconstructed table.
 */
export interface TableSection {
  /** 0-based section index within the table. */
  sectionIndex: number;
  /** Heading or contextual title text for this section, if present. */
  headingText: string | null;
  /** Source item indices for the heading text, if present. */
  headingItemIndices: number[];
  /** Row indices that belong to this section in original table order. */
  rowIndices: number[];
  /** All classified rows belonging to this section. */
  rows: ClassifiedRow[];
  /** Subset of rows classified as genuine data rows (`rowType === 'data'`). */
  dataRows: ClassifiedRow[];
  /** Non-data rows in this section (headings, repeated headers, footnotes, banners, unknowns). */
  nonDataRows: ClassifiedRow[];
  /** Boundary detection rationale. */
  boundaryEvidence: string[];
  /** Heuristic confidence in section boundary detection [0, 1]. */
  confidence: number;
  /** Warnings about boundary ambiguity or potential mis-segmentation. */
  warnings: string[];
}

/**
 * Complete segmentation result for a table region.
 */
export interface TableSegmentationResult {
  /** 1-based page number. */
  page: number;
  /** 0-based table index on the page. */
  tableIndex: number;
  /** Total rows analyzed. */
  totalRows: number;
  /** All classified rows in original table order. */
  classifiedRows: ClassifiedRow[];
  /** Segmented sections of the table. */
  sections: TableSection[];
  /** Overall warnings for this table's segmentation. */
  warnings: string[];
}

/**
 * Standard footnote indicators.
 */
const FOOTNOTE_PREFIX_PATTERN =
  /^(?:[*†‡#]|(?:\(\s*(?:\*|\d+|[a-z])\s*\))|\[\s*(?:\*|\d+|[a-z])\s*\]|\d+\s*[\):]|\b(?:note|notes|nb|important|see\s+page)\b)/i;

/**
 * Product family, series, or section title keywords.
 */
const SECTION_HEADING_KEYWORDS =
  /\b(?:series|range|family|type|model|models|catalogue|catalog|section|specifications|ratings|accessories|auxiliary|dimensions|connection|characteristics|installation)\b/i;

/**
 * Model designation prefix pattern (e.g. "EZC100H: ...", "NSX100 - ...", "QO20: ...").
 */
const MODEL_DESIGNATION_PREFIX = /^[A-Z0-9/_-]{3,20}\s*[:\-–]\s*/i;

/**
 * Generic structural pattern matching compound model banners that combine
 * pole configurations with breaking capacity and/or operating voltages.
 * e.g. "EZC100/125F 3P 10 kA 400/415 V", "NSX100 3P 36 kA 415 V", "1P 25 kA - 2P 50 kA 220/240 V"
 */
const MODEL_POLE_RATING_BANNER_PATTERN =
  /\b[1-4]P(?:\s*[1-4]T|\+N)?\b.*\b(?:\d+(?:[.,]\d+)?\s*kA|\d{2,4}(?:\s*\/\s*\d{2,4})?\s*V(?:\s*(?:AC|DC))?)\b/i;

/**
 * Patterns matching standard part numbers / order codes in data cells (3 to 30 characters).
 */
const SKU_TOKEN_PATTERN = /^[A-Z0-9_-]{3,30}$/i;

/**
 * Structural part-number patterns for header-independent recognition:
 * 1. Delimited alphanumeric code (e.g. 3VA5120-4ED31-0AA0, 140G-H-NVM21R, 8703C80G11, EG-BUS-T)
 */
const DELIMITED_CODE_PATTERN = /^[A-Z0-9]{1,10}(?:-[A-Z0-9]{1,10}){1,4}$/i;

/**
 * 2. Compact alphanumeric code with mixed letters and digits (e.g. SNT012CPK, UVR024DPK, EZC250F3100, XT1B160, EHMCCBI, AUX1EBFSEG, MOPEG240C, PAD3E)
 */
const COMPACT_CODE_PATTERN = /^[A-Z]{2,6}\d{2,6}[A-Z0-9]{0,8}$/i;
const COMPACT_CODE_PATTERN_ALT = /^[A-Z0-9]{1,4}\d{2,5}[A-Z0-9]{2,6}$/i;

/**
 * 3. Spaced European catalog numbers (e.g. 4 210 58)
 */
const SPACED_CATALOG_PATTERN = /^\d(?:\s*\d){5,7}$/;

/**
 * 4. Distinct compact accessory tokens (e.g. BMHE, EFSBI, GCWTK, PAD3E, PAD4E, PIILEG)
 */
const ACCESSORY_TOKEN_PATTERN = /^(?:BMHE|EFSBI|GCWTK|PAD[34]E|PIILEG)$/i;

/**
 * Short tokens and configuration labels that match alphanumeric patterns
 * but represent poles, contacts, or generic abbreviations rather than SKUs.
 */
const EXCLUDED_SKU_TOKENS = new Set([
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

function isExcludedSkuToken(token: string): boolean {
  const upper = token.trim().toUpperCase();
  if (EXCLUDED_SKU_TOKENS.has(upper)) return true;
  // Also check pole configurations like 1P 1t, 2P 2t, 3P 3t, 4P 4t, 1-pole, 2-pole, 3-pole, 4-pole
  if (/^[1-4](?:P(?:\s*[1-4]T|\+N)?|(?:-|\s*)POLES?)$/i.test(upper)) return true;
  return false;
}

/**
 * Checks whether a cell string matches strong intrinsic part-number or order-code syntax.
 */
function isStrongPartNumberToken(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 4 || trimmed.length > 35) return false;
  const normalized = normalizeCatalogCode(trimmed);
  const upper = normalized.toUpperCase();
  if (isExcludedSkuToken(trimmed) || isExcludedSkuToken(normalized)) return false;
  if (/^[1-4](?:P(?:\s*[1-4]T|\+N)?|(?:-|\s*)POLES?)$/i.test(upper)) return false;
  if (/\b(?:diagram|figure|drawing|image|photo|section|guide|manual|catalog|product|description)\b/i.test(normalized)) return false;
  if (/^I\d{3}_\d{4,5}$/i.test(normalized)) return false;
  if (/\.(?:eps|png|jpg|tif|svg)$/i.test(normalized)) return false;
  if (/^\d+(?:[.,]\d+)?(?:\s*(?:A|V|kA|Hz|W|kW|mm|kg))?$/i.test(normalized)) return false;
  if (/^\d+(?:[.,]\d+)?\s*-\s*\d+(?:[.,]\d+)?(?:\s*(?:A|V|kA|Hz|W|kW|mm|kg|°C))?$/i.test(normalized)) return false;

  // Delimited alphanumeric
  if (DELIMITED_CODE_PATTERN.test(normalized) && /\d/.test(normalized) && /[A-Z]/i.test(normalized)) {
    return true;
  }

  // Compact alphanumeric with at least 2 digits and at least 2 letters
  if (COMPACT_CODE_PATTERN.test(trimmed) || COMPACT_CODE_PATTERN_ALT.test(trimmed)) {
    const digitCount = (trimmed.match(/\d/g) || []).length;
    const letterCount = (trimmed.match(/[A-Z]/gi) || []).length;
    if (digitCount >= 2 && letterCount >= 2) {
      return true;
    }
  }

  // Spaced European catalog number
  if (SPACED_CATALOG_PATTERN.test(trimmed)) {
    return true;
  }

  // Known compact accessory codes
  if (ACCESSORY_TOKEN_PATTERN.test(trimmed)) {
    return true;
  }

  return false;
}

/**
 * Checks whether a cell string contains a corroborating technical specification or rating value.
 */
function isCorroboratingSpecValue(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/^\d+(?:[.,]\d+)?$/.test(trimmed)) return true;
  if (/\b\d+(?:[.,]\d+)?\s*(?:A|V|kA|Hz|W|kW|ft|in|mm|kg)\b/i.test(trimmed)) return true;
  if (/\d+\s*\.{2,3}\s*\d+/.test(trimmed)) return true;
  if (/\b(?:[1-4]-pole|[1-4]P)\b/i.test(trimmed)) return true;
  return false;
}

/**
 * Checks whether a cell string contains a corroborating product or accessory description.
 */
function isCorroboratingDescriptionValue(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length < 5) return false;
  return /\b(?:trip|release|shunt|undervoltage|auxiliary|switch|interlock|handle|rotary|mechanism|bracket|invertor|adapter|mounting|screws|kit|connector|terminal)\b/i.test(
    trimmed,
  );
}

/**
 * Validates that a string is a clean, compact specification rating
 * (e.g. "15 A", "60 A", "230 V", "10 kA", "50 Hz", "100") rather than a
 * multi-word banner, sentence, or complex product description.
 */
function isCompactRatingValue(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 20) return false;
  // Must not contain pole markers
  if (/\b[1-4]P(?:\s*[1-4]T|\+N)?\b/i.test(trimmed)) return false;
  // Must not contain multiple units (e.g. "kA" AND "V")
  const unitMatches = trimmed.match(
    /\b(?:a|amp|amps|amperes?|ma|v|volt|volts|kv|w|watt|watts|kw|hz|khz|mm|cm|m|kg|g|°c|mm²|mm2|ka)\b/gi,
  );
  if (unitMatches && unitMatches.length > 1) return false;
  // Must match simple numeric rating or number with standard unit
  return /^\d+(?:[.,]\d+)?(?:\s*(?:a|amp|amps|amperes?|ma|v|volt|volts|kv|w|watt|watts|kw|hz|khz|mm|cm|m|kg|g|°c|mm²|mm2|ka))?$/i.test(
    trimmed,
  );
}

/**
 * Patterns matching technical attribute values (numbers with units).
 */
const VALUE_WITH_UNIT_PATTERN =
  /\b\d+(?:[.,]\d+)?\s*(?:a|amp|amps|amperes?|ma|v|volt|volts|kv|w|watt|watts|kw|hz|khz|mm|cm|m|kg|g|°c|mm²|mm2)\b/i;

/**
 * Classifies all rows in a reconstructed table and partitions them into logical sections.
 *
 * @param table - Reconstructed TableRegion from pdf-tables-geometry.ts
 * @param columnClassification - Optional pre-computed column classifications from pdf-table-classifier.ts
 */
export function segmentTableRows(
  table: TableRegion,
  columnClassification?: TableClassificationResult,
): TableSegmentationResult {
  // Obtain column classification context if not supplied
  const colClass = columnClassification ?? classifyTableColumns(table);
  const primaryHeaderIndices = new Set(
    colClass.headerRowIndices.length > 0 ? colClass.headerRowIndices : table.headerRowIndices,
  );

  // 1. Classify every row independently
  const classifiedRows: ClassifiedRow[] = table.rows.map((row) =>
    classifySingleRow(row, table, colClass, primaryHeaderIndices),
  );

  // 2. Partition classified rows into logical sections
  const sections = partitionSections(table, classifiedRows, primaryHeaderIndices);

  const warnings: string[] = [];
  if (sections.length > 1) {
    warnings.push(`Table partitioned into ${sections.length} distinct sections.`);
  }

  return {
    page: table.page,
    tableIndex: table.tableIndex,
    totalRows: table.rows.length,
    classifiedRows,
    sections,
    warnings,
  };
}

/**
 * Classifies a single row within a table using multi-signal evidence.
 */
function classifySingleRow(
  row: TableRow,
  table: TableRegion,
  colClass: TableClassificationResult,
  primaryHeaderIndices: Set<number>,
): ClassifiedRow {
  const evidence: string[] = [];
  const warnings: string[] = [];
  const itemIndices: number[] = [];

  for (const cell of row.cells) {
    itemIndices.push(...cell.itemIndices);
  }

  // A. Primary header row detected by geometric table reconstructor
  if (primaryHeaderIndices.has(row.rowIndex)) {
    const hasStrongCode = row.cells.some((c) => isStrongPartNumberToken(c.text.trim()));
    const hasHdrWords = row.cells.some((c) =>
      /\b(?:type|rating|ratings|current|voltage|description|pack|price|cat(?:\.?\s*nos?\.?|#)|catalog(?!\s+desc)(?:\s*(?:no\.?|numbers?|#))?|order(?:ing)?(?!\s+desc)(?:\s*(?:no\.?|code|#))?|part(?!\s+desc)(?:\s*(?:no\.?|numbers?|#))?)\b/i.test(
        c.text.trim(),
      ),
    );
    if (!hasStrongCode || hasHdrWords) {
      return {
        rowIndex: row.rowIndex,
        rowType: 'table_header',
        confidence: 0.95,
        isAmbiguous: false,
        evidence: ['Identified as primary table header row by geometric reconstructor'],
        warnings,
        rawRow: row,
        itemIndices,
      };
    }
  }

  const populatedCells = row.cells.filter((c) => c.text.trim().length > 0);
  const populatedCount = populatedCells.length;
  const totalCols = table.columns.length;
  const fullRowText = populatedCells.map((c) => c.text.trim()).join(' ');

  // B. Repeated table header inside the table body
  if (isRepeatedHeaderRow(row, table, colClass)) {
    return {
      rowIndex: row.rowIndex,
      rowType: 'table_header',
      confidence: 0.85,
      isAmbiguous: false,
      evidence: ['Row text matches primary column header labels or standard header keywords across columns'],
      warnings,
      rawRow: row,
      itemIndices,
    };
  }

  // C. Footnote detection
  if (isFootnoteRow(row, populatedCells, fullRowText)) {
    return {
      rowIndex: row.rowIndex,
      rowType: 'footnote',
      confidence: 0.85,
      isAmbiguous: false,
      evidence: [`Row matches footnote/note pattern: '${fullRowText.slice(0, 50)}...'`],
      warnings,
      rawRow: row,
      itemIndices,
    };
  }

  // D. Multi-column Banner or Category Title
  if (isBannerRow(row, populatedCells, fullRowText, totalCols)) {
    return {
      rowIndex: row.rowIndex,
      rowType: 'banner',
      confidence: 0.8,
      isAmbiguous: false,
      evidence: [`Row text spans multiple columns or represents general category banner: '${fullRowText}'`],
      warnings,
      rawRow: row,
      itemIndices,
    };
  }

  // E. Section Heading / Product Family Title
  if (isSectionHeadingRow(row, populatedCells, fullRowText, totalCols, colClass)) {
    return {
      rowIndex: row.rowIndex,
      rowType: 'section_heading',
      confidence: 0.85,
      isAmbiguous: false,
      evidence: [`Row matches product family or section heading: '${fullRowText}'`],
      warnings,
      rawRow: row,
      itemIndices,
    };
  }

  // F. Data row evaluation
  const dataSignals = evaluateDataRowSignals(row, populatedCells, colClass);
  if (dataSignals.isData) {
    return {
      rowIndex: row.rowIndex,
      rowType: 'data',
      confidence: dataSignals.confidence,
      isAmbiguous: dataSignals.isAmbiguous,
      evidence: dataSignals.evidence,
      warnings: dataSignals.warnings,
      rawRow: row,
      itemIndices,
    };
  }

  // G. Indeterminate / Ambiguous -> unknown
  return {
    rowIndex: row.rowIndex,
    rowType: 'unknown',
    confidence: 0.3,
    isAmbiguous: true,
    evidence: [`Row could not be conclusively classified as data or heading (text: '${fullRowText}')`],
    warnings: ['Row classification indeterminate; left as unknown to prevent forced misclassification'],
    rawRow: row,
    itemIndices,
  };
}

/**
 * Evaluates whether a row is a repeated table header row.
 */
function isRepeatedHeaderRow(
  row: TableRow,
  table: TableRegion,
  colClass: TableClassificationResult,
): boolean {
  // Check if multiple cells in the row match standard column header keywords
  const populatedCells = row.cells.filter((c) => c.text.trim().length > 0);
  if (populatedCells.length >= 2) {
    const headerKeywordHits = populatedCells.filter((c) => {
      const t = c.text.trim();
      return /\b(?:type|rating|ratings|current|voltage|description|pack|price|cat(?:\.?\s*nos?\.?|#)|catalog(?!\s+desc)(?:\s*(?:no\.?|numbers?|#))?|order(?:ing)?(?!\s+desc)(?:\s*(?:no\.?|code|#))?|part(?!\s+desc)(?:\s*(?:no\.?|numbers?|#))?)\b/i.test(
        t,
      );
    }).length;
    if (headerKeywordHits >= 2 && headerKeywordHits >= populatedCells.length * 0.4) {
      return true;
    }
  }

  const effectiveHeaderIndices =
    colClass.headerRowIndices.length > 0 ? colClass.headerRowIndices : table.headerRowIndices;
  if (effectiveHeaderIndices.length === 0) return false;

  const headerRow = table.rows.find((r) => r.rowIndex === effectiveHeaderIndices[0]);
  if (!headerRow) return false;

  let matchCount = 0;
  let populatedHeaderCols = 0;

  for (let cIdx = 0; cIdx < table.columns.length; cIdx++) {
    const hText = headerRow.cells[cIdx]?.text.trim().toLowerCase() ?? '';
    const rText = row.cells[cIdx]?.text.trim().toLowerCase() ?? '';

    if (hText.length > 0) {
      populatedHeaderCols++;
      if (rText.length > 0 && (rText === hText || hText.includes(rText) || rText.includes(hText))) {
        matchCount++;
      }
    }
  }

  if (populatedHeaderCols > 0 && matchCount >= Math.min(2, populatedHeaderCols)) {
    return matchCount / populatedHeaderCols >= 0.6;
  }

  // Alternatively check if row cells match column classification headers
  let colMatchCount = 0;
  for (const col of colClass.columns) {
    const rText = row.cells[col.columnIndex]?.text.trim().toLowerCase() ?? '';
    const hText = col.headerText.trim().toLowerCase();
    if (rText.length > 0 && hText.length > 0 && (rText === hText || hText.includes(rText))) {
      colMatchCount++;
    }
  }

  return colMatchCount >= 2 && colMatchCount >= colClass.columns.length * 0.5;
}

/**
 * Evaluates whether a row is an explanatory note or footnote.
 */
function isFootnoteRow(
  row: TableRow,
  populatedCells: TableCell[],
  fullRowText: string,
): boolean {
  if (!fullRowText) return false;

  // Bullet points or instructional assembly prose inside table region
  if (
    fullRowText.startsWith('•') ||
    /^(?:Components required for complete operator|• Supplied with|• Rated)/i.test(fullRowText)
  ) {
    // If the row contains an independently verified strong part number token in one of its cells
    // and has multiple populated cells (tabular data row), bullet formatting must NOT override strong catalogue code.
    const hasStrongCode = row.cells.some((c) => isStrongPartNumberToken(c.text.trim()));
    if (hasStrongCode && populatedCells.length >= 2) {
      return false;
    }
    return true;
  }

  if (populatedCells.length > 2) return false;

  // Must match standard footnote markers or note keywords
  if (FOOTNOTE_PREFIX_PATTERN.test(fullRowText)) {
    return true;
  }

  // Sentences with periods or explanatory phrases
  if (
    populatedCells.length === 1 &&
    populatedCells[0]!.columnIndex === 0 &&
    (fullRowText.endsWith('.') || /\b(?:please\s+refer|available\s+on\s+request|standard\s+delivery)\b/i.test(fullRowText)) &&
    fullRowText.length > 15
  ) {
    return true;
  }

  return false;
}

/**
 * Evaluates whether a row represents a broad category banner.
 */
function isBannerRow(
  row: TableRow,
  populatedCells: TableCell[],
  fullRowText: string,
  totalCols: number,
): boolean {
  if (populatedCells.length !== 1) return false;
  const singleCell = populatedCells[0]!;

  // Must span multiple columns or visually extend across the table
  const spansMultiple = singleCell.colSpan > 1 || (singleCell.bbox[2] - singleCell.bbox[0] > 180 && totalCols >= 3);

  // Common banner phrases
  const isBannerPhrase =
    /\b(?:general\s+characteristics|technical\s+data|specifications|standard\s+accessories|optional\s+accessories)\b/i.test(
      fullRowText,
    );

  return spansMultiple && isBannerPhrase;
}

/**
 * Evaluates whether a row represents a product family or section heading.
 */
function isSectionHeadingRow(
  row: TableRow,
  populatedCells: TableCell[],
  fullRowText: string,
  totalCols: number,
  colClass: TableClassificationResult,
): boolean {
  if (populatedCells.length > 2) return false;
  if (populatedCells.length === 0) return false;

  const firstCell = populatedCells[0]!;

  // Section headings are almost always placed in the first column
  if (firstCell.columnIndex > 1) return false;

  // Confirm NO SKU column is populated with a real product part number
  const skuCols = colClass.columns.filter((c) => c.role === 'sku');
  for (const skuCol of skuCols) {
    const cellInSkuCol = row.cells[skuCol.columnIndex];
    if (cellInSkuCol && cellInSkuCol.text.trim()) {
      const candidate = cellInSkuCol.text.trim();
      if (SKU_TOKEN_PATTERN.test(candidate) && !isExcludedSkuToken(candidate)) {
        return false; // Real SKU exists in a SKU column, not a pure heading!
      }
    }
  }

  // If row contains an independently verified strong part number token in any cell,
  // it is a product row, not a pure section heading
  if (row.cells.some((c) => isStrongPartNumberToken(c.text.trim()))) {
    return false;
  }

  // If the row has multiple populated columns and contains valid data cell values (like units or specifications), it should not be treated as a heading
  const specCols = colClass.columns.filter((c) => c.role === 'specification');
  if (
    populatedCells.length >= 2 &&
    specCols.some((sc) => {
      const c = row.cells[sc.columnIndex];
      return c && isCompactRatingValue(c.text.trim());
    })
  ) {
    return false;
  }

  // Check for model colon or model designation prefix pattern: e.g. "EZC100H: 30 kA at 240 V AC", "NSX100 - Distribution"
  const hasModelColon = MODEL_DESIGNATION_PREFIX.test(fullRowText) || /[A-Z0-9_-]+\s*:\s*\d+/i.test(fullRowText);

  // Check for generic structural model banner: combines pole configuration (1P..4P) with breaking capacity (kA) or voltage (V)
  const hasPole = /\b[1-4]P(?:\s*[1-4]T|\+N)?\b/i.test(fullRowText);
  const hasBreakingOrVoltage =
    /\b(?:\d+(?:[.,]\d+)?\s*kA|\d{2,4}(?:\s*\/\s*\d{2,4})?\s*V(?:\s*(?:AC|DC))?)\b/i.test(fullRowText);
  const hasModelPoleRatingBanner = hasPole && hasBreakingOrVoltage && fullRowText.length > 15;

  // Check for product family keyword: e.g. "Series 100", "Range specifications"
  const hasFamilyKeyword = SECTION_HEADING_KEYWORDS.test(fullRowText);

  // Check for trip unit or characteristic subtitle: e.g. "With thermal-magnetic trip unit"
  const isCharacteristicSubtitle =
    /^(?:with\s+thermal|with\s+electronic|thermal-magnetic|magnetic\s+only|distribution\s+block)\b/i.test(
      fullRowText,
    );

  if (hasModelColon || hasModelPoleRatingBanner || isCharacteristicSubtitle) {
    return true;
  }

  if (hasFamilyKeyword && fullRowText.length > 12) {
    // If only 1 cell populated and text is long title, it's a heading
    if (populatedCells.length === 1) {
      return true;
    }
  }

  return false;
}

/**
 * Evaluates signals to determine if a row is genuine product data.
 */
function evaluateDataRowSignals(
  row: TableRow,
  populatedCells: TableCell[],
  colClass: TableClassificationResult,
): { isData: boolean; confidence: number; isAmbiguous: boolean; evidence: string[]; warnings: string[] } {
  const evidence: string[] = [];
  const warnings: string[] = [];
  let score = 0;

  if (populatedCells.length === 0) {
    return { isData: false, confidence: 0, isAmbiguous: false, evidence, warnings };
  }

  // 1. Check SKU column alignment
  const skuCols = colClass.columns.filter((c) => c.role === 'sku');
  let hasSkuMatch = false;

  for (const sc of skuCols) {
    const cell = row.cells[sc.columnIndex];
    if (cell && cell.text.trim()) {
      const text = cell.text.trim();
      if (
        SKU_TOKEN_PATTERN.test(text) &&
        !isExcludedSkuToken(text) &&
        !/\b(breaker|switch|with|the|when)\b/i.test(text)
      ) {
        hasSkuMatch = true;
        score += 2;
        evidence.push(`Cell in SKU column ${sc.columnIndex} contains valid identifier token ('${text}')`);
      }
    }
  }

  // 2. Check Specification column alignment
  const specCols = colClass.columns.filter((c) => c.role === 'specification');
  let hasSpecMatch = false;

  for (const spc of specCols) {
    const cell = row.cells[spc.columnIndex];
    if (cell && cell.text.trim()) {
      const text = cell.text.trim();
      // Numeric or value with unit or standard rating pattern
      if (VALUE_WITH_UNIT_PATTERN.test(text) || /^\d+(?:[.,]\d+)?$/.test(text)) {
        hasSpecMatch = true;
        score += 2;
        evidence.push(`Cell in specification column ${spc.columnIndex} contains numeric/unit value ('${text}')`);
      }
    }
  }

  // 3. Multi-column occupancy
  if (populatedCells.length >= 2) {
    score += 1;
    evidence.push(`${populatedCells.length} columns populated simultaneously`);
  }

  // If both SKU and Spec match, high confidence data row
  if (hasSkuMatch && hasSpecMatch) {
    return {
      isData: true,
      confidence: 0.9,
      isAmbiguous: false,
      evidence,
      warnings,
    };
  }

  // If only SKU matches or only Spec matches with multiple columns
  if (hasSkuMatch || (hasSpecMatch && populatedCells.length >= 2)) {
    return {
      isData: true,
      confidence: 0.8,
      isAmbiguous: false,
      evidence,
      warnings,
    };
  }

  // Sparse data row (e.g. valid spec value in spec column, but some variant cells blank)
  if (hasSpecMatch && populatedCells.length === 1) {
    // If text looks like a clean, compact rating (e.g. "15 A", "60 A", "230 V")
    const valText = populatedCells[0]!.text.trim();
    if (isCompactRatingValue(valText)) {
      evidence.push(`Sparse row with valid specification rating ('${valText}')`);
      warnings.push('Sparse data row with only one populated column');
      return {
        isData: true,
        confidence: 0.65,
        isAmbiguous: false,
        evidence,
        warnings,
      };
    }
  }

  // Path B: Intrinsic Header-Independent Data Row Evaluation
  // Evaluated when column semantic roles are missing, separated, or unassigned
  if (populatedCells.length >= 2) {
    let strongSkuCount = 0;
    let specCount = 0;
    let descCount = 0;

    for (const c of populatedCells) {
      if (isStrongPartNumberToken(c.text)) strongSkuCount++;
      if (isCorroboratingSpecValue(c.text)) specCount++;
      if (isCorroboratingDescriptionValue(c.text)) descCount++;
    }

    // Conservative combination: must have at least one strong part-number candidate
    // AND either corroborating specification ratings, or descriptive text in a multi-cell row
    if (strongSkuCount >= 1 && (specCount >= 1 || (descCount >= 1 && populatedCells.length >= 3))) {
      evidence.push(
        `Intrinsic part-number pattern detected (${strongSkuCount} candidate(s)) with corroborating evidence (${specCount} spec(s), ${descCount} description(s), ${populatedCells.length} populated cell(s))`,
      );
      return {
        isData: true,
        confidence: 0.82,
        isAmbiguous: false,
        evidence,
        warnings,
      };
    }
  }

  return { isData: false, confidence: 0, isAmbiguous: false, evidence, warnings };
}

/**
 * Partitions classified rows into cohesive TableSections.
 */
function partitionSections(
  table: TableRegion,
  classifiedRows: ClassifiedRow[],
  primaryHeaderIndices: Set<number>,
): TableSection[] {
  const sections: TableSection[] = [];
  let currentSectionIndex = 0;

  let currentHeadingTexts: string[] = [];
  let currentHeadingItemIndices: number[] = [];
  let currentRows: ClassifiedRow[] = [];
  let currentBoundaryEvidence: string[] = [];
  let currentWarnings: string[] = [];

  const finalizeSection = () => {
    if (currentRows.length === 0) return;

    const dataRows = currentRows.filter((r) => r.rowType === 'data');
    const nonDataRows = currentRows.filter((r) => r.rowType !== 'data');

    const headingText = currentHeadingTexts.length > 0 ? currentHeadingTexts.join(' ') : null;

    sections.push({
      sectionIndex: currentSectionIndex++,
      headingText,
      headingItemIndices: [...currentHeadingItemIndices],
      rowIndices: currentRows.map((r) => r.rowIndex),
      rows: [...currentRows],
      dataRows,
      nonDataRows,
      boundaryEvidence: [...currentBoundaryEvidence],
      confidence: currentBoundaryEvidence.length > 0 ? 0.85 : 0.95,
      warnings: [...currentWarnings],
    });

    currentHeadingTexts = [];
    currentHeadingItemIndices = [];
    currentRows = [];
    currentBoundaryEvidence = [];
    currentWarnings = [];
  };

  for (let i = 0; i < classifiedRows.length; i++) {
    const row = classifiedRows[i]!;

    // Case 1: Primary header rows (all stacked primary headers retained without boundary evidence)
    if (primaryHeaderIndices.has(row.rowIndex)) {
      currentRows.push(row);
      continue;
    }

    // Case 2: Section Heading or Banner
    if (row.rowType === 'section_heading' || row.rowType === 'banner') {
      // If we already have accumulated data rows in the current section,
      // this heading marks the START of a new section!
      if (currentRows.some((r) => r.rowType === 'data')) {
        finalizeSection();
      }

      const headingLineText = row.rawRow.cells.map((c) => c.text.trim()).filter(Boolean).join(' ');
      currentHeadingTexts.push(headingLineText);
      currentHeadingItemIndices.push(...row.itemIndices);

      if (currentHeadingTexts.length === 1) {
        currentBoundaryEvidence.push(
          `Section boundary initiated by ${row.rowType} at row index ${row.rowIndex}: '${headingLineText}'`,
        );
      } else {
        currentBoundaryEvidence.push(
          `Adjacent heading component at row index ${row.rowIndex}: '${headingLineText}' associated with section heading`,
        );
      }

      currentRows.push(row);
      continue;
    }

    // Case 3: Repeated Table Header (not part of the primary header set)
    if (row.rowType === 'table_header' && !primaryHeaderIndices.has(row.rowIndex)) {
      if (currentRows.some((r) => r.rowType === 'data')) {
        finalizeSection();
      }
      currentBoundaryEvidence.push(`Section boundary initiated by repeated table header at row index ${row.rowIndex}`);
      currentRows.push(row);
      continue;
    }

    // Case 4: Data rows, footnotes, or unknowns
    currentRows.push(row);
  }

  // Finalize the last remaining section
  finalizeSection();

  return sections;
}
