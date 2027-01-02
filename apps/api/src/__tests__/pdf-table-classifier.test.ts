process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

import { describe, expect, it } from 'vitest';
import type { TableRegion } from '../services/extract/pdf-tables-geometry.js';
import {
  classifyTableColumns,
  normalizeCatalogCode,
  isStrongPartNumberToken,
  CATALOG_CODE_PUA_PATTERN,
} from '../services/extract/pdf-table-classifier.js';

function mockTable(params: {
  headerRows: string[][];
  dataRows: string[][];
  headerRowIndices?: number[];
}): TableRegion {
  const allRowsText = [...params.headerRows, ...params.dataRows];
  const colCount = Math.max(...allRowsText.map((r) => r.length));

  const columns = Array.from({ length: colCount }, (_, i) => ({
    index: i,
    minX: 50 + i * 100,
    maxX: 130 + i * 100,
    boundaryLeft: 40 + i * 100,
    boundaryRight: 140 + i * 100,
  }));

  const rows = allRowsText.map((rowText, rIdx) => {
    const isHeader = (params.headerRowIndices ?? [0]).includes(rIdx);
    return {
      rowIndex: rIdx,
      bbox: [50, 500 - rIdx * 20, 50 + colCount * 100, 515 - rIdx * 20] as [number, number, number, number],
      top: 50 + rIdx * 20,
      bottom: 65 + rIdx * 20,
      baselineY: 500 - rIdx * 20,
      isHeaderCandidate: isHeader,
      headerConfidence: isHeader ? 0.8 : 0,
      cells: Array.from({ length: colCount }, (_, cIdx) => ({
        columnIndex: cIdx,
        text: rowText[cIdx] ?? '',
        bbox: [50 + cIdx * 100, 500 - rIdx * 20, 130 + cIdx * 100, 515 - rIdx * 20] as [number, number, number, number],
        top: 50 + rIdx * 20,
        bottom: 65 + rIdx * 20,
        itemIndices: rowText[cIdx] ? [rIdx * 10 + cIdx] : [],
        fontSize: isHeader ? 12 : 10,
        colSpan: 1,
      })),
    };
  });

  return {
    page: 1,
    tableIndex: 0,
    bbox: [50, 500 - allRowsText.length * 20, 50 + colCount * 100, 515],
    top: 50,
    bottom: 50 + allRowsText.length * 20,
    columns,
    rows,
    headerRowIndices: params.headerRowIndices ?? [0],
    sourceItemIndices: [1, 2, 3],
    unassignedItems: [],
    confidence: 0.9,
    warnings: [],
  };
}

describe('Phase 2.3.1: Header & Column Semantic Classifier', () => {
  // 1. Rating | Order Code
  it('1. correctly classifies a standard Rating | Order Code table', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Order Code']],
      dataRows: [
        ['15 A', 'ORD-1015'],
        ['20 A', 'ORD-1020'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns).toHaveLength(2);

    // Col 0: Specification (current)
    expect(result.columns[0]!.role).toBe('specification');
    expect(result.columns[0]!.attributeKey).toBe('current');
    expect(result.columns[0]!.headerText).toBe('Rating');
    expect(result.columns[0]!.confidence).toBeGreaterThanOrEqual(0.85);

    // Col 1: SKU
    expect(result.columns[1]!.role).toBe('sku');
    expect(result.columns[1]!.attributeKey).toBe('sku');
    expect(result.columns[1]!.headerText).toBe('Order Code');
    expect(result.columns[1]!.confidence).toBeGreaterThanOrEqual(0.85);
  });

  // 2. Current | Part Number
  it('2. correctly classifies Current | Part Number table', () => {
    const table = mockTable({
      headerRows: [['Current', 'Part Number']],
      dataRows: [
        ['100 A', 'PN-99100'],
        ['125 A', 'PN-99125'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[0]!.role).toBe('specification');
    expect(result.columns[0]!.attributeKey).toBe('current');
    expect(result.columns[1]!.role).toBe('sku');
    expect(result.columns[1]!.attributeKey).toBe('sku');
  });

  // 3. Rating | 1P 1t | 2P 2t
  it('3. identifies variant columns and extracts pole/trip modifiers for 1P 1t | 2P 2t', () => {
    const table = mockTable({
      headerRows: [['Rating', '1P 1t', '2P 2t']],
      dataRows: [
        ['15 A', 'EZC100H1015', 'EZC100H2015'],
        ['20 A', 'EZC100H1020', 'EZC100H2020'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns).toHaveLength(3);

    // Col 0: Specification (current)
    expect(result.columns[0]!.role).toBe('specification');
    expect(result.columns[0]!.attributeKey).toBe('current');

    // Col 1: SKU with 1P 1t modifiers
    expect(result.columns[1]!.role).toBe('sku');
    expect(result.columns[1]!.attributeKey).toBe('sku');
    expect(result.columns[1]!.variantModifiers).toEqual([
      { key: 'poles', value: '1', rawValue: '1P', modifierType: 'pole_configuration' },
      { key: 'trip_units', value: '1', rawValue: '1t', modifierType: 'trip_unit_configuration' },
    ]);

    // Col 2: SKU with 2P 2t modifiers
    expect(result.columns[2]!.role).toBe('sku');
    expect(result.columns[2]!.attributeKey).toBe('sku');
    expect(result.columns[2]!.variantModifiers).toEqual([
      { key: 'poles', value: '2', rawValue: '2P', modifierType: 'pole_configuration' },
      { key: 'trip_units', value: '2', rawValue: '2t', modifierType: 'trip_unit_configuration' },
    ]);
  });

  // 4. Rating | 3P 3t
  it('4. classifies 3P 3t variant column correctly', () => {
    const table = mockTable({
      headerRows: [['Rating', '3P 3t']],
      dataRows: [
        ['15 A', 'EZC100N3015'],
        ['16 A', 'EZC100N3016'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[1]!.role).toBe('sku');
    expect(result.columns[1]!.variantModifiers).toEqual([
      { key: 'poles', value: '3', rawValue: '3P', modifierType: 'pole_configuration' },
      { key: 'trip_units', value: '3', rawValue: '3t', modifierType: 'trip_unit_configuration' },
    ]);
  });

  // 5. EPS illustration column beside rating column
  it('5. detects illustration columns containing EPS filenames or diagram codes', () => {
    const table = mockTable({
      headerRows: [['', 'Rating', 'Part Number']],
      dataRows: [
        ['DB116440.eps', '15 A', 'EZC100N1015'],
        ['DB116440.eps', '20 A', 'EZC100N1020'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[0]!.role).toBe('illustration');
    expect(result.columns[0]!.attributeKey).toBeNull();
    expect(result.columns[0]!.confidence).toBeGreaterThanOrEqual(0.7);

    expect(result.columns[1]!.role).toBe('specification');
    expect(result.columns[2]!.role).toBe('sku');
  });

  // 6. Unknown headers with SKU-looking values (must not blindly classify as SKU)
  it('6. refuses to blindly classify unknown headers as SKU based solely on alphanumeric data cells', () => {
    const table = mockTable({
      headerRows: [['RandomHeader', 'AnotherHeader']],
      dataRows: [
        ['ABC12345', 'XYZ67890'],
        ['ABC12346', 'XYZ67891'],
      ],
    });

    const result = classifyTableColumns(table);
    // Per requirement: do NOT classify every alphanumeric column as SKU
    expect(result.columns[0]!.role).toBe('unknown');
    expect(result.columns[0]!.isAmbiguous).toBe(true);
    expect(result.columns[0]!.warnings.some((w) => /Cannot deterministically confirm as SKU/i.test(w))).toBe(true);

    expect(result.columns[1]!.role).toBe('unknown');
    expect(result.columns[1]!.isAmbiguous).toBe(true);
  });

  // 7. Missing headers
  it('7. handles missing headers gracefully with low confidence and warnings', () => {
    const table = mockTable({
      headerRows: [],
      headerRowIndices: [],
      dataRows: [
        ['15 A', 'VAL-1'],
        ['20 A', 'VAL-2'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.hasHeaderRow).toBe(false);
    expect(result.headerRowIndices).toHaveLength(0);

    // Col 0 has clear current values: cautious specification inference
    expect(result.columns[0]!.role).toBe('specification');
    expect(result.columns[0]!.confidence).toBeLessThan(0.7);
    expect(result.columns[0]!.warnings.some((w) => /without header confirmation/i.test(w))).toBe(true);

    // Col 1 has alphanumeric tokens with no header: unknown/ambiguous
    expect(result.columns[1]!.role).toBe('unknown');
    expect(result.columns[1]!.isAmbiguous).toBe(true);
  });

  // 8. Ambiguous headers (conflicting signals)
  it('8. flags ambiguous headers containing conflicting signals', () => {
    const table = mockTable({
      headerRows: [['Rating / Order Code', 'Voltage']],
      dataRows: [
        ['15 A', '240 V'],
        ['20 A', '240 V'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[0]!.role).toBe('ambiguous');
    expect(result.columns[0]!.isAmbiguous).toBe(true);
    expect(result.columns[0]!.warnings.some((w) => /conflicting signals/i.test(w))).toBe(true);

    expect(result.columns[1]!.role).toBe('specification');
    expect(result.columns[1]!.attributeKey).toBe('voltage');
  });

  // 9. Multiple header rows
  it('9. combines multiple stacked header rows to classify columns', () => {
    const table = mockTable({
      headerRows: [
        ['Electrical Characteristics', 'Catalogue Details'],
        ['Rated Current (A)', 'Order Code'],
      ],
      headerRowIndices: [0, 1],
      dataRows: [
        ['100 A', 'OC-100'],
        ['125 A', 'OC-125'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.hasHeaderRow).toBe(true);
    expect(result.headerRowIndices).toEqual([0, 1]);

    // Col 0 combined: "Electrical Characteristics Rated Current (A)"
    expect(result.columns[0]!.role).toBe('specification');
    expect(result.columns[0]!.attributeKey).toBe('current');
    expect(result.columns[0]!.headerItemIndices).toContain(0); // from row 0
    expect(result.columns[0]!.headerItemIndices).toContain(10); // from row 1

    // Col 1 combined: "Catalogue Details Order Code"
    expect(result.columns[1]!.role).toBe('sku');
    expect(result.columns[1]!.attributeKey).toBe('sku');
  });

  // 10. Empty and sparse columns
  it('10. handles empty and sparse columns without failing or hallucinating roles', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Notes']],
      dataRows: [
        ['15 A', ''],
        ['20 A', ''],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[0]!.role).toBe('specification');

    // Notes column is empty in all data cells
    expect(result.columns[1]!.role).toBe('unknown');
    expect(result.columns[1]!.dataCellSummary.populatedCells).toBe(0);
  });

  // 11. Deterministic output across repeated runs
  it('11. produces strictly deterministic output across repeated executions', () => {
    const table = mockTable({
      headerRows: [['Rating', '1P 1t', '2P 2t']],
      dataRows: [
        ['15 A', 'EZC100H1015', 'EZC100H2015'],
        ['20 A', 'EZC100H1020', 'EZC100H2020'],
      ],
    });

    const run1 = classifyTableColumns(table);
    const run2 = classifyTableColumns(table);

    expect(run1).toEqual(run2);
    expect(JSON.stringify(run1)).toBe(JSON.stringify(run2));
  });

  // 12. Bare Rating disambiguation: Voltage data cells
  it('12. resolves bare Rating to voltage when data cells contain volt units', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Part Number']],
      dataRows: [
        ['230 V', 'EZC-V230'],
        ['400 V', 'EZC-V400'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[0]!.role).toBe('specification');
    expect(result.columns[0]!.attributeKey).toBe('voltage');
    expect(result.columns[0]!.isAmbiguous).toBe(false);
    expect(result.columns[0]!.evidence.some((e) => /corroborating voltage unit/i.test(e))).toBe(true);
  });

  // 13. Bare Rating disambiguation: Power data cells
  it('13. resolves bare Rating to power when data cells contain watt/kW units', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Part Number']],
      dataRows: [
        ['7.5 kW', 'EZC-P75'],
        ['11 kW', 'EZC-P110'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[0]!.role).toBe('specification');
    expect(result.columns[0]!.attributeKey).toBe('power');
    expect(result.columns[0]!.isAmbiguous).toBe(false);
    expect(result.columns[0]!.evidence.some((e) => /corroborating power unit/i.test(e))).toBe(true);
  });

  // 14. Bare Rating disambiguation: Dimensionless numeric cells
  it('14. keeps attributeKey null and flags warning when bare Rating has dimensionless numbers', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Part Number']],
      dataRows: [
        ['15', 'EZC-15'],
        ['20', 'EZC-20'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[0]!.role).toBe('specification');
    expect(result.columns[0]!.attributeKey).toBeNull();
    expect(result.columns[0]!.isAmbiguous).toBe(true);
    expect(result.columns[0]!.warnings.some((w) => /lacks electrical unit context/i.test(w))).toBe(true);
    expect(result.columns[0]!.evidence.some((e) => /left unassigned to prevent false classification/i.test(e))).toBe(true);
  });

  // 15. SKU column cell validation: Descriptive text anomaly
  it('15. detects descriptive words in SKU columns and issues cell anomaly warning', () => {
    const table = mockTable({
      headerRows: [['Part Number']],
      dataRows: [
        ['Circuit Breaker'],
        ['EZC100N1015'],
      ],
    });

    const result = classifyTableColumns(table);
    // Role is still recognized as SKU from header
    expect(result.columns[0]!.role).toBe('sku');
    expect(result.columns[0]!.attributeKey).toBe('sku');
    // Anomaly warning is attached
    expect(result.columns[0]!.warnings.some((w) => /descriptive text \('Circuit Breaker'\)/i.test(w))).toBe(true);
    expect(result.columns[0]!.evidence.some((e) => /Data anomaly detected/i.test(e))).toBe(true);
  });

  // 16. Compound banner headers combining model and multiple configurations
  it('16. rejects compound banner headers like EZC100N/H 1P/2P from being treated as standalone SKU variants', () => {
    const table = mockTable({
      headerRows: [['Catalogue Numbers', 'EZC100N/H 1P/2P']],
      dataRows: [
        ['', 'Circuit Breaker'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[1]!.role).toBe('ambiguous');
    expect(result.columns[1]!.isAmbiguous).toBe(true);
    expect(result.columns[1]!.variantModifiers).toHaveLength(0); // must NOT partially extract 1P
    expect(result.columns[1]!.warnings.some((w) => /Compound variant configuration/i.test(w))).toBe(true);
  });

  // 17. Sparse genuine illustration file under blank header
  it('17. detects illustration column from a single EPS file even if sparse among empty rows', () => {
    const table = mockTable({
      headerRows: [['', 'Rating', 'Part Number']],
      dataRows: [
        ['', '15 A', 'EZC100N1015'],
        ['', '16 A', 'EZC100N1016'],
        ['DB116440.eps', '20 A', 'EZC100N1020'],
        ['', '25 A', 'EZC100N1025'],
        ['Section Title: 30 kA', '30 A', 'EZC100N1030'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[0]!.role).toBe('illustration');
    expect(result.columns[0]!.attributeKey).toBeNull();
    expect(result.columns[0]!.confidence).toBeGreaterThanOrEqual(0.85);
    expect(result.columns[0]!.evidence.some((e) => /DB116440\.eps/i.test(e))).toBe(true);
  });

  // 18. Negative illustration test: ordinary SKU identifiers
  it('18. does not classify columns with ordinary product identifiers as illustrations', () => {
    const table = mockTable({
      headerRows: [['']],
      dataRows: [
        ['EZC100N1015'],
        ['EZC100N1020'],
        ['EZC100N1025'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[0]!.role).not.toBe('illustration');
  });

  // 19. Compound variant: 1P/2P
  it('19. marks compound 1P/2P configurations as ambiguous without discarding part of configuration', () => {
    const table = mockTable({
      headerRows: [['Rating', '1P/2P']],
      dataRows: [
        ['15 A', 'EZC100-MULTI'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[1]!.role).toBe('ambiguous');
    expect(result.columns[1]!.isAmbiguous).toBe(true);
    expect(result.columns[1]!.variantModifiers).toHaveLength(0); // does not silently discard 2P
    expect(result.columns[1]!.warnings.some((w) => /Compound variant configuration/i.test(w))).toBe(true);
  });

  // 20. Unsupported neutral variant: 3P+N
  it('20. marks 3P+N configurations as ambiguous rather than discarding neutral component', () => {
    const table = mockTable({
      headerRows: [['Rating', '3P+N']],
      dataRows: [
        ['15 A', 'EZC100N3015N'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[1]!.role).toBe('ambiguous');
    expect(result.columns[1]!.isAmbiguous).toBe(true);
    expect(result.columns[1]!.warnings.some((w) => /neutral pole '\+N'/i.test(w))).toBe(true);
  });

  // 21. Asymmetric trip unit: 4P 3t valid IEC vs 3P 4t impossible
  it('21. classifies valid IEC asymmetric 4P 3t as sku and rejects impossible 3P 4t as ambiguous', () => {
    const validTable = mockTable({
      headerRows: [['Rating', '4P 3t']],
      dataRows: [
        ['15 A', 'EZC100N4015-3T'],
      ],
    });

    const validResult = classifyTableColumns(validTable);
    expect(validResult.columns[1]!.role).toBe('sku');
    expect(validResult.columns[1]!.isAmbiguous).toBe(false);

    const impossibleTable = mockTable({
      headerRows: [['Rating', '3P 4t']],
      dataRows: [
        ['15 A', 'ABC1003015'],
      ],
    });

    const impossibleResult = classifyTableColumns(impossibleTable);
    expect(impossibleResult.columns[1]!.role).toBe('ambiguous');
    expect(impossibleResult.columns[1]!.isAmbiguous).toBe(true);
    expect(impossibleResult.columns[1]!.warnings.some((w) => /is invalid and cannot be safely represented/i.test(w))).toBe(true);
  });

  // 22. Bare Rating with kA data cells: must NOT map to current
  it('22. does NOT map bare Rating with kA values to current; marks as ambiguous with breaking capacity warning', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Part Number']],
      dataRows: [
        ['25 kA', 'EZC-25'],
        ['36 kA', 'EZC-36'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[0]!.role).toBe('specification');
    expect(result.columns[0]!.attributeKey).toBeNull();
    expect(result.columns[0]!.attributeKey).not.toBe('current');
    expect(result.columns[0]!.isAmbiguous).toBe(true);
    expect(result.columns[0]!.warnings.some((w) => /could represent breaking capacity rather than rated current/i.test(w))).toBe(true);
    expect(result.columns[0]!.evidence.some((e) => /kiloampere \(kA\) unit signals/i.test(e))).toBe(true);
  });

  // 23. Explicit breaking-capacity header with kA data cells
  it('23. resolves explicit breaking-capacity headers with kA values through standard dictionary semantics', () => {
    const table = mockTable({
      headerRows: [['Breaking capacity', 'Order Code']],
      dataRows: [
        ['25 kA', 'OC-25KA'],
        ['36 kA', 'OC-36KA'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[0]!.role).toBe('specification');
    expect(result.columns[0]!.attributeKey).toBe('breaking_capacity');
    expect(result.columns[0]!.isAmbiguous).toBe(false);
    expect(result.columns[0]!.confidence).toBeGreaterThanOrEqual(0.85);

    expect(result.columns[1]!.role).toBe('sku');
  });

  // 24. Mixed A and kA values under bare Rating
  it('24. handles mixed A and kA values under bare Rating conservatively as ambiguous without assigning current', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Order Code']],
      dataRows: [
        ['15 A', 'OC-15'],
        ['25 kA', 'OC-25'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[0]!.role).toBe('specification');
    expect(result.columns[0]!.attributeKey).toBeNull();
    expect(result.columns[0]!.attributeKey).not.toBe('current');
    expect(result.columns[0]!.isAmbiguous).toBe(true);
    expect(result.columns[0]!.warnings.some((w) => /mixed current \(A\) and breaking capacity \(kA\)/i.test(w))).toBe(true);
  });

  // 25. International catalog header keywords (Cat.Nos, Article No, Catalogue Number)
  it('25. recognizes international catalog header keywords as SKU role', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Cat.Nos', 'Article No.', 'Ordering Code']],
      dataRows: [
        ['100 A', '421 000', 'ART-100', '1SDA066999R1'],
        ['125 A', '421 001', 'ART-125', '1SDA067000R1'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[1]!.role).toBe('sku');
    expect(result.columns[2]!.role).toBe('sku');
    expect(result.columns[3]!.role).toBe('sku');
  });

  // 26. Symbol-tolerant candidate catalog code normalization (ABB BuyLog PUA glyphs)
  it('26. normalizes candidate catalog codes with embedded PUA glyphs (ABB BuyLog \\uF06E, \\uF074)', () => {
    // ABB 3-pole / 4-pole bullet square (\uF06E) and version bullet triangle (\uF074)
    expect(normalizeCatalogCode('XT1N\uF06E\uF074015AFF000XXX')).toBe('XT1N015AFF000XXX');
    expect(normalizeCatalogCode('XT1S\uF06E\uF074020AFF000XXX')).toBe('XT1S020AFF000XXX');
    expect(normalizeCatalogCode('XT1H\uF06E\uF074050AFF000XXX')).toBe('XT1H050AFF000XXX');
    expect(normalizeCatalogCode('XT1NU\uF074110AFF000XXX')).toBe('XT1NU110AFF000XXX');
    expect(normalizeCatalogCode('XT1HU\uF074125AFF000XXX')).toBe('XT1HU125AFF000XXX');

    // Standard codes without PUA characters must remain identical
    expect(normalizeCatalogCode('3VA5195-5ED31-0AA0')).toBe('3VA5195-5ED31-0AA0');
    expect(normalizeCatalogCode('140G-K-NVM12B')).toBe('140G-K-NVM12B');
    expect(normalizeCatalogCode('EZC100F3015')).toBe('EZC100F3015');
    expect(normalizeCatalogCode('SNT012CPK')).toBe('SNT012CPK');
  });

  // 27. Preserves prose, sentences, footnotes, and ordinary symbols without stripping
  it('27. preserves prose, sentences, footnotes, and ordinary symbols without stripping', () => {
    // Footnote prose with PUA bullet must not be stripped
    const footnote1 = '\uF06E U for UL 80% rated or Q for 100% rated';
    expect(normalizeCatalogCode(footnote1)).toBe(footnote1);

    const footnote2 = '\uF074 3 for 3-pole or 4 for 4-pole';
    expect(normalizeCatalogCode(footnote2)).toBe(footnote2);

    // Prose with spaces and English words
    const sentence = 'See note \uF06E on page 4 for selection details';
    expect(normalizeCatalogCode(sentence)).toBe(sentence);

    // Non-PUA standard symbols (trademarks, copyright, degrees)
    expect(normalizeCatalogCode('PowerDefense™')).toBe('PowerDefense™');
    expect(normalizeCatalogCode('DPX³')).toBe('DPX³');
    expect(normalizeCatalogCode('50 °C')).toBe('50 °C');
  });

  // 28. isStrongPartNumberToken recognizes symbol-normalized catalog codes
  it('28. isStrongPartNumberToken recognizes symbol-normalized catalog codes', () => {
    // ABB codes with PUA glyphs
    expect(isStrongPartNumberToken('XT1N\uF06E\uF074015AFF000XXX')).toBe(true);
    expect(isStrongPartNumberToken('XT1S\uF06E\uF074030AFF000XXX')).toBe(true);
    expect(isStrongPartNumberToken('XT1H\uF06E\uF074100AFF000XXX')).toBe(true);
    expect(isStrongPartNumberToken('XT1NU\uF074125AFF000XXX')).toBe(true);

    // Standard cross-manufacturer codes
    expect(isStrongPartNumberToken('3VA5195-5ED31-0AA0')).toBe(true);
    expect(isStrongPartNumberToken('140G-H-NVM21R')).toBe(true);
    expect(isStrongPartNumberToken('EZC100F3015')).toBe(true);
    expect(isStrongPartNumberToken('SNT012CPK')).toBe(true);
    expect(isStrongPartNumberToken('PDG1XDIN234P')).toBe(true);
    expect(isStrongPartNumberToken('4 210 58')).toBe(true);
  });

  // 29. Rejects malformed codes, isolated PUA symbols, and prose in isStrongPartNumberToken
  it('29. rejects malformed codes, isolated PUA symbols, and prose in isStrongPartNumberToken', () => {
    // Isolated PUA characters
    expect(isStrongPartNumberToken('\uF06E')).toBe(false);
    expect(isStrongPartNumberToken('\uF074')).toBe(false);
    expect(isStrongPartNumberToken('\uE001')).toBe(false);

    // Prose and descriptive phrases
    expect(isStrongPartNumberToken('Thermal Magnetic-Fixed Protection')).toBe(false);
    expect(isStrongPartNumberToken('Molded Case Circuit Breakers')).toBe(false);
    expect(isStrongPartNumberToken('Circuit breaker with trip unit')).toBe(false);

    // Ratings and dimensions
    expect(isStrongPartNumberToken('15 A')).toBe(false);
    expect(isStrongPartNumberToken('600 V')).toBe(false);
    expect(isStrongPartNumberToken('65 kA')).toBe(false);

    // Configuration codes
    expect(isStrongPartNumberToken('3P 3t')).toBe(false);
    expect(isStrongPartNumberToken('4P')).toBe(false);
  });

  // 30. Resolves 'Amps' / 'Amp' as rated current specification
  it('30. resolves Amps and Amp headers as rated current specification', () => {
    const table = mockTable({
      headerRows: [['Amps', 'U.S. Ordering Code']],
      dataRows: [
        ['15', 'XT1N015AFF000XXX'],
        ['20', 'XT1N020AFF000XXX'],
      ],
    });

    const result = classifyTableColumns(table);
    expect(result.columns[0]!.role).toBe('specification');
    expect(result.columns[0]!.attributeKey).toBe('current');
    expect(result.columns[0]!.confidence).toBeGreaterThanOrEqual(0.85);

    expect(result.columns[1]!.role).toBe('sku');
    expect(result.columns[1]!.attributeKey).toBe('sku');
  });

  // 31. Recognizes tiered headers where table title banners precede Amps and Ordering Code
  it('31. recognizes tiered headers where table title banners precede Amps and Ordering Code (ABB layout)', () => {
    const table = mockTable({
      headerRows: [
        ['Ordering codes for Tmax XT1', 'Ordering codes for Tmax XT1'],
        ['Distribution circuit breakers', 'Distribution circuit breakers'],
        ['Amps', 'U.S. Ordering Code'],
      ],
      headerRowIndices: [0, 1], // Initial geometry only flagged rows 0 and 1
      dataRows: [
        ['15', 'XT1N\uF06E\uF074015AFF000XXX'],
        ['20', 'XT1N\uF06E\uF074020AFF000XXX'],
        ['25', 'XT1N\uF06E\uF074025AFF000XXX'],
      ],
    });

    const result = classifyTableColumns(table);
    // Row 2 (Amps | U.S. Ordering Code) should be included via tiered header scan
    expect(result.headerRowIndices).toContain(2);
    expect(result.columns[0]!.role).toBe('specification');
    expect(result.columns[0]!.attributeKey).toBe('current');
    expect(result.columns[1]!.role).toBe('sku');
    expect(result.columns[1]!.attributeKey).toBe('sku');
  });

  // 32. Preserves original cell text on cell.originalText while normalizing cell.text
  it('32. preserves original cell text on cell.originalText when normalizing PUA characters', () => {
    const table = mockTable({
      headerRows: [['Amps', 'U.S. Ordering Code']],
      dataRows: [
        ['15', 'XT1N\uF06E\uF074015AFF000XXX'],
      ],
    });

    const rawInputText = table.rows[1]!.cells[1]!.text;
    expect(rawInputText).toContain('\uF06E');

    classifyTableColumns(table);

    // cell.text is normalized for downstream matching
    expect(table.rows[1]!.cells[1]!.text).toBe('XT1N015AFF000XXX');
    // Original extracted text is preserved for audit trail
    expect((table.rows[1]!.cells[1] as any).originalText).toBe('XT1N\uF06E\uF074015AFF000XXX');
  });

  // =========================================================================
  // Phase 2.10.0: Rockwell Catalogue-Code Recognition & SKU Header Tests
  // =========================================================================
  describe('Phase 2.10.0: SKU Header Recognition & Catalogue Code Tests', () => {
    it('33. recognizes singular and plural Cat.No. variants as SKU columns', () => {
      const headerVariants = [
        'Cat.No.',
        'Cat. No.',
        'Cat.No',
        'Cat. No',
        'Cat.Nos.',
        'Cat. Nos.',
        'Catalog No.',
        'Catalogue No.',
        'Catalog Number',
        'Catalogue Number',
        'Catalog Numbers',
        'Catalogue Numbers',
        'Cat #',
        'Cat. #',
        'Catalog #',
        'CAT.NO.',
        'cat.no.',
        '  Cat. No.  ',
      ];

      for (const h of headerVariants) {
        const table = mockTable({
          headerRows: [['Description', h]],
          dataRows: [['Auxiliary switch', '140G-K-NVM12B']],
        });

        const result = classifyTableColumns(table);
        expect(result.columns[1]!.role, `Failed on header variant '${h}'`).toBe('sku');
        expect(result.columns[1]!.attributeKey).toBe('sku');
      }
    });

    it('34. rejects negative header examples that should NOT be classified as SKU columns', () => {
      const negativeHeaders = [
        'Category',
        'Catalog Description',
        'Description',
        'Product Category',
        'Number of Poles',
        'Number of Units',
        'No. of Contacts',
        'Nominal Voltage',
        'Part Description',
        'Item Description',
      ];

      for (const nh of negativeHeaders) {
        const table = mockTable({
          headerRows: [[nh, 'Price']],
          dataRows: [['Molded Case Breaker', '$150.00']],
        });

        const result = classifyTableColumns(table);
        expect(result.columns[0]!.role, `Should NOT classify '${nh}' as sku`).not.toBe('sku');
      }
    });

    it('35. recognizes Rockwell single-character-segment codes via isStrongPartNumberToken', () => {
      const rockwellCodes = [
        '140G-G-RMX',
        '140G-H-NVM21B',
        '140G-K-NVM12B',
        '140G-M-RMX',
        '140G-N-RMX',
        '140G-G-OSB',
        '140U-PB',
        '140U-HM4E',
        '194R-S1',
        '194R-R7',
      ];

      for (const code of rockwellCodes) {
        expect(isStrongPartNumberToken(code), `Rockwell code '${code}' should be recognized`).toBe(true);
      }
    });

    it('36. preserves strong recognition for existing multi-manufacturer codes', () => {
      const standardCodes = [
        '3VA5120-4ED31-0AA0',
        '3VA5135-4ED31-0AA0',
        '3VA9113-0RL10',
        'EZC100N3015',
        'EZC250F3100',
        '1SDA066911R1',
        'XT1B160',
        'NZMN1-A50',
        'NZM1-XTVD',
        '8703C80G11',
      ];

      for (const code of standardCodes) {
        expect(isStrongPartNumberToken(code), `Standard code '${code}' should be recognized`).toBe(true);
      }
    });

    it('37. rejects hyphenated descriptive text and negative tokens in isStrongPartNumberToken', () => {
      const negativeTokens = [
        'low-voltage-switchgear',
        'variable-depth-operator',
        'section-140G',
        'installation-guide',
        'catalog-product-description',
        'product-family-accessories',
        '1P',
        '3P',
        '1P+N',
        '10-20V',
        '220-240V',
        '10-20 A',
        '10-20',
        '100 mm',
      ];

      for (const token of negativeTokens) {
        expect(isStrongPartNumberToken(token), `Token '${token}' should be rejected`).toBe(false);
      }
    });

    // =========================================================================
    // Phase 2.11.1: Spanning Column Header Cell Recognition Tests
    // =========================================================================
    it('38. inherits sku role for columns covered by a spanning Cat.No. header cell', () => {
      const table = mockTable({
        headerRows: [
          ['Description', 'Frame', 'Cat.No.'],
        ],
        dataRows: [
          ['Rotary mechanism', 'G', '140G-G-RMX'],
          ['Rotary mechanism', 'H', '140G-H-RMX'],
        ],
      });
      // Simulate colSpan=3 on Cat.No. header cell covering columns 2, 3, 4
      table.rows[0]!.cells[2]!.colSpan = 3;
      // Add extra columns 3 and 4 to the table
      table.columns.push(
        { index: 3, minX: 350, maxX: 430, boundaryLeft: 340, boundaryRight: 440 },
        { index: 4, minX: 450, maxX: 530, boundaryLeft: 440, boundaryRight: 540 },
      );
      table.rows[0]!.cells.push(
        { columnIndex: 3, text: '', bbox: [350, 500, 430, 515], top: 50, bottom: 65, itemIndices: [], fontSize: 12, colSpan: 1 },
        { columnIndex: 4, text: '', bbox: [450, 500, 530, 515], top: 50, bottom: 65, itemIndices: [], fontSize: 12, colSpan: 1 },
      );
      table.rows[1]!.cells.push(
        { columnIndex: 3, text: '', bbox: [350, 480, 430, 495], top: 70, bottom: 85, itemIndices: [], fontSize: 10, colSpan: 1 },
        { columnIndex: 4, text: '140G-G-RMX', bbox: [450, 480, 530, 495], top: 70, bottom: 85, itemIndices: [14], fontSize: 10, colSpan: 1 },
      );

      const result = classifyTableColumns(table);
      // Both column 2 (direct Cat.No.) and column 4 (covered by span) should have sku role
      expect(result.columns[2]!.role).toBe('sku');
      expect(result.columns[4]!.role).toBe('sku');
      expect(result.columns[4]!.headerText).toBe('Cat.No.');
    });

    it('Phase 2.16.2-R2-D: recognizes stacked multi-row SKU headers across manufacturers and rejects Catalog Description / Nominal Rating', () => {
      const mkTable = (hdrRows: string[][], dataRow: string[]): TableRegion => ({
        tableIndex: 0,
        page: 1,
        top: 82,
        bottom: 142,
        sourceItemIndices: [],
        unassignedItems: [],
        confidence: 0.9,
        warnings: [],
        headerRowIndices: [0],
        columns: dataRow.map((_, idx) => ({
          index: idx,
          minX: 50 + idx * 90,
          maxX: 130 + idx * 90,
          boundaryLeft: 45 + idx * 90,
          boundaryRight: 135 + idx * 90,
        })),
        rows: [
          ...hdrRows.map((cells, rIdx) => ({
            rowIndex: rIdx,
            bbox: [50, 700 - rIdx * 12, 400, 710 - rIdx * 12] as [number, number, number, number],
            top: 82 + rIdx * 12,
            bottom: 92 + rIdx * 12,
            baselineY: 702 - rIdx * 12,
            isHeaderCandidate: true,
            headerConfidence: 0.9,
            cells: cells.map((txt, cIdx) => ({
              columnIndex: cIdx,
              text: txt,
              bbox: [50 + cIdx * 90, 700 - rIdx * 12, 130 + cIdx * 90, 710 - rIdx * 12] as [number, number, number, number],
              top: 82 + rIdx * 12,
              bottom: 92 + rIdx * 12,
              itemIndices: [rIdx * 10 + cIdx],
              fontSize: 8,
              colSpan: 1,
            })),
          })),
          {
            rowIndex: hdrRows.length,
            bbox: [50, 650, 400, 660] as [number, number, number, number],
            top: 132,
            bottom: 142,
            baselineY: 652,
            isHeaderCandidate: false,
            headerConfidence: 0,
            cells: dataRow.map((txt, cIdx) => ({
              columnIndex: cIdx,
              text: txt,
              bbox: [50 + cIdx * 90, 650, 130 + cIdx * 90, 660] as [number, number, number, number],
              top: 132,
              bottom: 142,
              itemIndices: [90 + cIdx],
              fontSize: 8,
              colSpan: 1,
            })),
          },
        ],
        bbox: [50, 650, 400, 710],
      });

      const eat = classifyTableColumns(
        mkTable(
          [
            ['Ampere', 'Fixed Rating Plug', 'Info', 'Aux'],
            ['Rating', 'Catalog', 'Catalog', 'Nominal'],
            ['at 40 °C', 'Number', 'Description', 'Rating'],
          ],
          ['400', 'ORPL60A400', 'Standard plug', '400 A'],
        ),
      );
      expect(eat.columns[1]!.role).toBe('sku');
      expect(eat.columns[2]!.role).not.toBe('sku');
      expect(eat.columns[3]!.role).not.toBe('sku');

      for (const pair of [
        ['Ordering', 'Code'],
        ['Reference', 'No.'],
        ['Order', 'No.'],
        ['Cat.', 'No.'],
        ['Cat.', 'Nos'],
      ]) {
        const res = classifyTableColumns(mkTable([['Rating', pair[0]!], ['Amps', pair[1]!]], ['100', 'SKU-1234']));
        expect(res.columns[1]!.role).toBe('sku');
      }
    });

    it('excludes "Article No. index incl. export markings" tables with Article No., Page, ECCN, and AL headers', () => {
      const mkSimple = (headerRows: string[][], dataRow: string[]): TableRegion => {
        const allRows = [...headerRows, dataRow];
        return {
          tableIndex: 0,
          page: 146,
          bbox: [0, 0, 500, 200],
          top: 0,
          bottom: 200,
          sourceItemIndices: [],
          unassignedItems: [],
          confidence: 0.9,
          columns: dataRow.map((_, idx) => ({
            index: idx,
            minX: idx * 50,
            maxX: idx * 50 + 45,
            boundaryLeft: idx * 50,
            boundaryRight: idx * 50 + 48,
          })),
          headerRowIndices: headerRows.map((_, i) => i),
          warnings: [],
          rows: allRows.map((cells, rIdx) => ({
            rowIndex: rIdx,
            bbox: [0, rIdx * 20, 500, rIdx * 20 + 15] as [number, number, number, number],
            top: rIdx * 20,
            bottom: rIdx * 20 + 15,
            baselineY: rIdx * 20 + 12,
            isHeaderCandidate: rIdx < headerRows.length,
            headerConfidence: rIdx < headerRows.length ? 0.9 : 0,
            cells: cells.map((text, cIdx) => ({
              columnIndex: cIdx,
              text,
              bbox: [cIdx * 50, rIdx * 20, cIdx * 50 + 45, rIdx * 20 + 15] as [number, number, number, number],
              top: rIdx * 20,
              bottom: rIdx * 20 + 15,
              itemIndices: [rIdx * 10 + cIdx],
              fontSize: 8,
              colSpan: 1,
            })),
          })),
        };
      };
      const idxTable = mkSimple(
        [
          ['Article No. index incl. export markings', '', '', '', '', '', '', ''],
          ['Article No.', 'Page', 'Export markings', '', 'Article No.', 'Page', 'Export markings', ''],
          ['', '', 'ECCN', 'AL', '', '', 'ECCN', 'AL'],
        ],
        ['3VA5190-5ED11-0AA0', '2/3', 'EAR99', 'N', '3VA5215-1BB31-0AA0', '2/9', 'EAR99', 'N'],
      );
      const res = classifyTableColumns(idxTable);
      expect(res.isExcludedNonProductTable).toBe(true);
      expect(res.exclusionReason).toContain('NON_PRODUCT_APPENDIX_EXPORT_INDEX');
      expect(res.warnings.some((w) => w.includes('NON_PRODUCT_APPENDIX_EXPORT_INDEX'))).toBe(true);

      const prodTable = mkSimple(
        [['Rated current', 'Breaking capacity', 'Article No.', 'ECCN']],
        ['100 A', '65 kA', '3VA6110-6KP31-0AA0', 'EAR99'],
      );
      const prodRes = classifyTableColumns(prodTable);
      expect(prodRes.isExcludedNonProductTable).toBeUndefined();
      expect(prodRes.columns[2]!.role).toBe('sku');
    });

    it('Phase 2.90: resolves explicit aliases (Length, Frame w/ codes, stacked Thermal/Instant. Trip, stacked Interr. Rating @400V) and rejects generic Frame', () => {
      const rockwellTable = mockTable({
        headerRows: [
          ['Length', 'Frame', 'Thermal', 'Instant. Trip', 'Interr.', 'Catalog Number'],
          ['', '', 'trip (A)', '(A)', 'Rating', ''],
          ['', '', '', '', '@400V', ''],
        ],
        dataRows: [
          ['304,8mm', 'G, I', '112…160', '1600', '36kA', '140G-G-RVM12B'],
          ['533,4mm', 'H, J', '100', '1000', '70kA', '140G-H-RVM21R'],
        ],
        headerRowIndices: [0, 1, 2],
      });
      const res = classifyTableColumns(rockwellTable);
      expect(res.columns[0]!.attributeKey).toBe('length');
      expect(res.columns[1]!.attributeKey).toBe('frame_compatibility');
      expect(res.columns[2]!.attributeKey).toBe('thermal_trip');
      expect(res.columns[3]!.attributeKey).toBe('instantaneous_trip');
      expect(res.columns[4]!.attributeKey).toBe('breaking_capacity');
      expect(res.columns[5]!.role).toBe('sku');

      const genericFrameTable = mockTable({
        headerRows: [['Frame', 'Catalog Number']],
        dataRows: [['Steel enclosure mounting frame', '140G-ENC-1']],
      });
      const genericRes = classifyTableColumns(genericFrameTable);
      expect(genericRes.columns[0]!.attributeKey).toBeNull();
      expect(genericRes.columns[0]!.role).toBe('unknown');
    });

    it('Phase 3.06: excludes P04-T0 marketing comparison charts while preserving genuine catalog tables and P68-T0 motor tables', () => {
      const p4Chart = mockTable({
        headerRows: [
          ['So easy,', 'so simple', '', '', ''],
          ['Easy to Choose', '', 'Icu kA at 400/415 V AC', '', ''],
        ],
        dataRows: [
          ['> From 15 A to 630 A', '50', '', 'EZC400H', 'EZC630H'],
          ['> Up to 50 kA at 415 V', '', 'EZC250H', 'EZCV250H', 'EZC400N'],
          ['> In only three frame sizes', '25', 'EZC250N', 'EZCV250N', ''],
          ['barrier, terminal cover', '7.5', 'EZC100125F', '', ''],
          ['', '', '15 A 60 A 125 A', '250 A 400 A', '630 A'],
        ],
        headerRowIndices: [0, 1],
      });
      const p4Res = classifyTableColumns(p4Chart);
      expect(p4Res.isExcludedNonProductTable).toBe(true);
      expect(p4Res.exclusionReason).toContain('NON_PRODUCT_MARKETING_COMPARISON_CHART');

      // Genuine catalog table with SKU column -> NOT excluded
      const catalogTable = mockTable({
        headerRows: [['Rating', '3P 3t']],
        dataRows: [
          ['15 A', 'EZC100B3015'],
          ['20 A', 'EZC100B3020'],
        ],
      });
      expect(classifyTableColumns(catalogTable).isExcludedNonProductTable).toBeUndefined();

      // Table with marketing bullets + genuine 11-char commercial SKUs -> NOT excluded
      const mixedCommercial = mockTable({
        headerRows: [['Features', 'Icu kA at 400/415 V AC', 'Order Code']],
        dataRows: [
          ['> From 15 A to 630 A', '15', 'EZC100B3015'],
          ['> Up to 50 kA at 415 V', '20', 'EZC100B3020'],
        ],
      });
      expect(classifyTableColumns(mixedCommercial).isExcludedNonProductTable).toBeUndefined();

      // P68-T0 motor-coordination table -> NOT excluded
      const p68Table = mockTable({
        headerRows: [['Motors', '220/230 V', 'Circuit breakers Type', 'Rating In (A)']],
        dataRows: [
          ['0.37', '2', 'EZC100', '20'],
          ['22', '75', 'EZC250', '125'],
        ],
      });
      expect(classifyTableColumns(p68Table).isExcludedNonProductTable).toBeUndefined();
    });

    it('Phase 3.62: maps Short-Circuit Rating variants to breaking_capacity without misclassifying unrelated ratings', () => {
      for (const header of [
        'Short-Circuit Rating',
        'Short circuit rating',
        'Short-circuit breaking capacity',
        'Rated short-circuit capacity',
      ]) {
        const res = classifyTableColumns(
          mockTable({
            headerRows: [['Cat. No.', header]],
            dataRows: [
              ['GG-250-3P', '36 kA'],
              ['GG-400-3P', '50 kA'],
            ],
          }),
        );
        expect(res.columns[1]!.role).toBe('specification');
        expect(res.columns[1]!.attributeKey).toBe('breaking_capacity');
      }

      // Unrelated electrical ratings must NOT map to breaking_capacity
      const unrelated = classifyTableColumns(
        mockTable({
          headerRows: [['Cat. No.', 'Nominal Current', 'Rated voltage', 'Rating']],
          dataRows: [
            ['GG-250-3P', '250 A', '400 V', '36 kA'],
            ['GG-400-3P', '400 A', '400 V', '50 kA'],
          ],
        }),
      );
      expect(unrelated.columns[1]!.attributeKey).toBe('current');
      expect(unrelated.columns[2]!.attributeKey).toBe('voltage');
      expect(unrelated.columns[3]!.attributeKey).toBeNull();
    });
  });
});
