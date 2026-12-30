process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

import { describe, expect, it } from 'vitest';
import type { TableRegion } from '../services/extract/pdf-tables-geometry.js';
import { segmentTableRows } from '../services/extract/pdf-table-sections.js';

function mockTable(params: {
  headerRows: string[][];
  dataRows: string[][];
  headerRowIndices?: number[];
  colSpans?: Record<number, number[]>; // rowIndex -> [colSpan per col]
}): TableRegion {
  const allRowsText = [...params.headerRows, ...params.dataRows];
  const colCount = allRowsText.length > 0 ? Math.max(...allRowsText.map((r) => r.length)) : 0;

  const columns = Array.from({ length: colCount }, (_, i) => ({
    index: i,
    minX: 50 + i * 100,
    maxX: 130 + i * 100,
    boundaryLeft: 40 + i * 100,
    boundaryRight: 140 + i * 100,
  }));

  const defaultHeaderIndices = params.headerRows.length > 0 ? [0] : [];
  const headerRowIndices = params.headerRowIndices ?? defaultHeaderIndices;

  const rows = allRowsText.map((rowText, rIdx) => {
    const isHeader = headerRowIndices.includes(rIdx);
    const spans = params.colSpans?.[rIdx] ?? Array(colCount).fill(1);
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
        itemIndices: rowText[cIdx] ? [rIdx * 10 + cIdx, rIdx * 10 + cIdx + 100] : [],
        fontSize: isHeader ? 12 : 10,
        colSpan: spans[cIdx] ?? 1,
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
    headerRowIndices,
    sourceItemIndices: [1, 2, 3],
    unassignedItems: [],
    confidence: 0.9,
    warnings: [],
  };
}

describe('Phase 2.3.2: Row Alignment & Section Splitter', () => {
  // 1. Normal table of valid product rows
  it('1. correctly classifies and segments a normal table of valid product rows', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Order Code']],
      dataRows: [
        ['15 A', 'ORD-1015'],
        ['20 A', 'ORD-1020'],
        ['30 A', 'ORD-1030'],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.totalRows).toBe(4);
    expect(result.classifiedRows[0]!.rowType).toBe('table_header');
    expect(result.classifiedRows[1]!.rowType).toBe('data');
    expect(result.classifiedRows[2]!.rowType).toBe('data');
    expect(result.classifiedRows[3]!.rowType).toBe('data');

    expect(result.sections).toHaveLength(1);
    expect(result.sections[0]!.dataRows).toHaveLength(3);
    expect(result.sections[0]!.dataRows.map((r) => r.rowIndex)).toEqual([1, 2, 3]);
  });

  // 2. Section heading followed by product rows
  it('2. detects a leading section heading and groups subsequent product rows under it', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Part Number']],
      dataRows: [
        ['EasyPact EZC100N Series: 18 kA at 240 V', ''],
        ['15 A', 'EZC100N1015'],
        ['20 A', 'EZC100N1020'],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[1]!.rowType).toBe('section_heading');
    expect(result.classifiedRows[2]!.rowType).toBe('data');
    expect(result.classifiedRows[3]!.rowType).toBe('data');

    expect(result.sections).toHaveLength(1);
    expect(result.sections[0]!.headingText).toContain('EasyPact EZC100N Series');
    expect(result.sections[0]!.dataRows).toHaveLength(2);
  });

  // 3. Trailing section heading after valid data
  it('3. separates trailing section heading into a distinct section without contaminating data rows', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Part Number']],
      dataRows: [
        ['15 A', 'EZC100N1015'],
        ['20 A', 'EZC100N1020'],
        ['EasyPact EZC100H: 30 kA at 240 V AC', ''],
        ['With thermal-magnetic trip unit', ''],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[1]!.rowType).toBe('data');
    expect(result.classifiedRows[2]!.rowType).toBe('data');
    expect(result.classifiedRows[3]!.rowType).toBe('section_heading');
    expect(result.classifiedRows[4]!.rowType).toBe('section_heading');

    expect(result.sections).toHaveLength(2);
    // Section 0: genuine data rows
    expect(result.sections[0]!.dataRows).toHaveLength(2);
    expect(result.sections[0]!.dataRows.map((r) => r.rowIndex)).toEqual([1, 2]);

    // Section 1: trailing section heading
    expect(result.sections[1]!.dataRows).toHaveLength(0);
    expect(result.sections[1]!.headingText).toContain('EasyPact EZC100H: 30 kA');
    expect(result.sections[1]!.headingText).toContain('With thermal-magnetic trip unit');
  });

  // 4. Multiple sections in a single table
  it('4. partitions multiple distinct product family sections within a single table', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Part Number']],
      dataRows: [
        ['EasyPact EZC100B: 10 kA', ''],
        ['15 A', 'EZC100B1015'],
        ['20 A', 'EZC100B1020'],
        ['EasyPact EZC100F: 18 kA', ''],
        ['15 A', 'EZC100F1015'],
        ['20 A', 'EZC100F1020'],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.sections).toHaveLength(2);

    expect(result.sections[0]!.headingText).toContain('EZC100B');
    expect(result.sections[0]!.dataRows).toHaveLength(2);
    expect(result.sections[0]!.dataRows.map((r) => r.rowIndex)).toEqual([2, 3]);

    expect(result.sections[1]!.headingText).toContain('EZC100F');
    expect(result.sections[1]!.dataRows).toHaveLength(2);
    expect(result.sections[1]!.dataRows.map((r) => r.rowIndex)).toEqual([5, 6]);
  });

  // 5. Repeated table header inside a region
  it('5. identifies repeated table headers midway through a table and splits sections', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Part Number']],
      dataRows: [
        ['15 A', 'EZC-01'],
        ['20 A', 'EZC-02'],
        ['Rating', 'Part Number'], // repeated header row
        ['30 A', 'EZC-03'],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[3]!.rowType).toBe('table_header');
    expect(result.sections).toHaveLength(2);
    expect(result.sections[0]!.dataRows).toHaveLength(2);
    expect(result.sections[1]!.dataRows).toHaveLength(1);
    expect(result.sections[1]!.dataRows[0]!.rowIndex).toBe(4);
  });

  // 6. Footnote row
  it('6. classifies footnotes correctly without treating them as product data', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Part Number']],
      dataRows: [
        ['15 A', 'EZC-1015'],
        ['20 A', 'EZC-1020'],
        ['* 1P only available up to 50 A.', ''],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[3]!.rowType).toBe('footnote');
    expect(result.sections[0]!.dataRows).toHaveLength(2);
    expect(result.sections[0]!.nonDataRows.some((r) => r.rowType === 'footnote')).toBe(true);
  });

  // 7. Sparse but valid product rows
  it('7. retains sparse product rows as valid data rows when aligned with column roles', () => {
    const table = mockTable({
      headerRows: [['Rating', '1P 1t', '2P 2t']],
      dataRows: [
        ['15 A', 'EZC100N1015', 'EZC100N2015'],
        ['60 A', '', 'EZC100N2060'], // sparse: only 2P variant offered
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[1]!.rowType).toBe('data');
    expect(result.classifiedRows[2]!.rowType).toBe('data'); // retained as data!
    expect(result.sections[0]!.dataRows).toHaveLength(2);
  });

  // 8. Banner spanning multiple columns
  it('8. classifies spanning banner rows as banner and not as data', () => {
    const table = mockTable({
      headerRows: [['Rating', '1P 1t', '2P 2t']],
      dataRows: [
        ['Technical Data & General Characteristics', '', ''],
        ['15 A', 'EZC-1015', 'EZC-2015'],
      ],
      colSpans: {
        1: [3, 1, 1], // Row 1 spans 3 columns
      },
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[1]!.rowType).toBe('banner');
    expect(result.classifiedRows[2]!.rowType).toBe('data');
    expect(result.sections[0]!.dataRows).toHaveLength(1);
  });

  // 9. Ambiguous row that remains unknown
  it('9. assigns unknown to ambiguous rows without forcing them into data or heading', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Order Code']],
      dataRows: [
        ['15 A', 'ORD-1015'],
        ['Misc 99', ''], // arbitrary non-standard token, no unit, no SKU
        ['20 A', 'ORD-1020'],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[2]!.rowType).toBe('unknown');
    expect(result.classifiedRows[2]!.isAmbiguous).toBe(true);
    expect(result.classifiedRows[2]!.warnings.some((w) => /indeterminate/i.test(w))).toBe(true);
  });

  // 10. Heading text containing electrical values, including kA
  it('10. classifies product family headings containing kA as section headings while keeping kA data rows as data', () => {
    const table = mockTable({
      headerRows: [['Breaking capacity', 'Order Code']],
      dataRows: [
        ['EasyPact EZC100H: 30 kA at 240 V AC', ''], // heading with kA
        ['30 kA', 'EZC100H3030'], // genuine data row with kA breaking capacity
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[1]!.rowType).toBe('section_heading');
    expect(result.classifiedRows[2]!.rowType).toBe('data');
  });

  // 11. Rows with multiple source item indices
  it('11. preserves all source item indices accurately in classified rows', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Order Code']],
      dataRows: [
        ['15 A', 'ORD-1015'],
      ],
    });

    const result = segmentTableRows(table);
    const dataRow = result.classifiedRows[1]!;
    // From mockTable, row 1 cell 0 has items [10, 110], cell 1 has [11, 111]
    expect(dataRow.itemIndices).toContain(10);
    expect(dataRow.itemIndices).toContain(110);
    expect(dataRow.itemIndices).toContain(11);
    expect(dataRow.itemIndices).toContain(111);
  });

  // 12. Original ordering preserved after segmentation
  it('12. preserves strict original row ordering across all segmented sections', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Order Code']],
      dataRows: [
        ['15 A', 'ORD-1015'],
        ['EasyPact EZC100F: 18 kA', ''],
        ['20 A', 'ORD-1020'],
        ['* Note 1', ''],
      ],
    });

    const result = segmentTableRows(table);
    const flattenedRowIndices = result.sections.flatMap((s) => s.rows.map((r) => r.rowIndex));
    expect(flattenedRowIndices).toEqual([0, 1, 2, 3, 4]);
  });

  // 13. Input table remains unchanged
  it('13. does not mutate the input TableRegion', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Order Code']],
      dataRows: [
        ['15 A', 'ORD-1015'],
        ['EasyPact EZC100H: 30 kA', ''],
      ],
    });

    const tableSnapshotBefore = JSON.stringify(table);
    segmentTableRows(table);
    const tableSnapshotAfter = JSON.stringify(table);

    expect(tableSnapshotAfter).toBe(tableSnapshotBefore);
  });

  // 14. No rows are lost or duplicated
  it('14. guarantees that every row from the input table is present exactly once', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Part Number']],
      dataRows: [
        ['15 A', 'P-1'],
        ['20 A', 'P-2'],
        ['EasyPact Series: 10 kA', ''],
        ['30 A', 'P-3'],
        ['* Note', ''],
      ],
    });

    const result = segmentTableRows(table);
    const allSectionRows = result.sections.flatMap((s) => s.rows);

    expect(allSectionRows).toHaveLength(table.rows.length);
    const uniqueRowIndices = new Set(allSectionRows.map((r) => r.rowIndex));
    expect(uniqueRowIndices.size).toBe(table.rows.length);
  });

  // 15. Deterministic output on repeated calls
  it('15. produces strictly deterministic output on repeated executions', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Part Number']],
      dataRows: [
        ['EasyPact EZC100B: 10 kA', ''],
        ['15 A', 'EZC100B1015'],
        ['* Footnote', ''],
      ],
    });

    const run1 = segmentTableRows(table);
    const run2 = segmentTableRows(table);

    expect(run1).toEqual(run2);
    expect(JSON.stringify(run1)).toBe(JSON.stringify(run2));
  });

  // 16. Multi-row primary header handling
  it('16. retains multi-row primary headers in initial section without generating repeated-header boundary evidence or confidence penalty', () => {
    const table = mockTable({
      headerRows: [
        ['Rating', 'Part Numbers'],
        ['(A)', '1P 1t'],
      ],
      dataRows: [
        ['15 A', 'ORD-1015'],
        ['20 A', 'ORD-1020'],
      ],
      headerRowIndices: [0, 1],
    });

    const result = segmentTableRows(table);
    expect(result.totalRows).toBe(4);
    // Both header rows classified as table_header
    expect(result.classifiedRows[0]!.rowType).toBe('table_header');
    expect(result.classifiedRows[1]!.rowType).toBe('table_header');
    expect(result.classifiedRows[2]!.rowType).toBe('data');
    expect(result.classifiedRows[3]!.rowType).toBe('data');

    // Both retained in initial section
    expect(result.sections).toHaveLength(1);
    expect(result.sections[0]!.rows).toHaveLength(4);
    expect(result.sections[0]!.rows.map((r) => r.rowIndex)).toEqual([0, 1, 2, 3]);
    expect(result.sections[0]!.dataRows).toHaveLength(2);

    // No repeated-header boundary evidence generated
    expect(result.sections[0]!.boundaryEvidence).toEqual([]);
    // Confidence is not penalized
    expect(result.sections[0]!.confidence).toBe(0.95);
  });

  // 17. Heading-only table with no product data
  it('17. processes heading-only tables without crashing, retaining all rows and generating no false data rows', () => {
    const table = mockTable({
      headerRows: [],
      dataRows: [
        ['Series 100: Miniature Circuit Breakers', ''],
        ['Technical Specifications and Ratings', ''],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.totalRows).toBe(2);
    expect(result.classifiedRows[0]!.rowType).toBe('section_heading');
    expect(result.classifiedRows[1]!.rowType).toBe('section_heading');

    expect(result.sections).toHaveLength(1);
    expect(result.sections[0]!.dataRows).toHaveLength(0);
    expect(result.sections[0]!.rows).toHaveLength(2);
    expect(result.sections[0]!.rows.map((r) => r.rowIndex)).toEqual([0, 1]);
    expect(result.sections[0]!.headingText).toContain('Series 100');
  });

  // 18. Empty table with zero rows
  it('18. handles empty tables gracefully without throwing exceptions', () => {
    const table = mockTable({
      headerRows: [],
      dataRows: [],
      headerRowIndices: [],
    });

    const result = segmentTableRows(table);
    expect(result.totalRows).toBe(0);
    expect(result.classifiedRows).toEqual([]);
    expect(result.sections).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  // 19. Unknown row adjacent to section boundary
  it('19. preserves unknown rows adjacent to section boundaries without disrupting section indexing or data classification', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Order Code']],
      dataRows: [
        ['15 A', 'ORD-1015'],
        ['Unclassified text line prior to boundary marker', ''],
        ['Series 200: Heavy Duty Range', ''],
        ['Unclassified text line following boundary marker', ''],
        ['20 A', 'ORD-2020'],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.totalRows).toBe(6);
    expect(result.classifiedRows[2]!.rowType).toBe('unknown');
    expect(result.classifiedRows[4]!.rowType).toBe('unknown');

    expect(result.sections).toHaveLength(2);
    // Section 0 has rows [0, 1, 2]
    expect(result.sections[0]!.rows.map((r) => r.rowIndex)).toEqual([0, 1, 2]);
    expect(result.sections[0]!.dataRows).toHaveLength(1);
    expect(result.sections[0]!.nonDataRows.some((r) => r.rowIndex === 2 && r.rowType === 'unknown')).toBe(true);

    // Section 1 has rows [3, 4, 5]
    expect(result.sections[1]!.rows.map((r) => r.rowIndex)).toEqual([3, 4, 5]);
    expect(result.sections[1]!.dataRows).toHaveLength(1);
    expect(result.sections[1]!.nonDataRows.some((r) => r.rowIndex === 4 && r.rowType === 'unknown')).toBe(true);

    // Flat map reconciliation: all rows preserved exactly once in order
    expect(result.sections.flatMap((s) => s.rows.map((r) => r.rowIndex))).toEqual([0, 1, 2, 3, 4, 5]);
  });

  // 20. Short SKU identifiers in valid column structure vs ambiguous table
  it('20. classifies short SKU identifiers as data in structured tables, but preserves unknown in ambiguous tables', () => {
    // Part A: Short SKUs (QO20, C60N, 1015) in valid column structure
    const structuredTable = mockTable({
      headerRows: [['Rating', 'Part Number']],
      dataRows: [
        ['20 A', 'QO20'],
        ['30 A', 'C60N'],
        ['15 A', '1015'],
      ],
    });

    const structuredResult = segmentTableRows(structuredTable);
    expect(structuredResult.classifiedRows[1]!.rowType).toBe('data');
    expect(structuredResult.classifiedRows[2]!.rowType).toBe('data');
    expect(structuredResult.classifiedRows[3]!.rowType).toBe('data');
    expect(structuredResult.sections[0]!.dataRows).toHaveLength(3);

    // Part B: Negative test - short identifier alone in ambiguous table without valid column structure
    const ambiguousTable = mockTable({
      headerRows: [['General Information']], // single non-data / non-SKU column
      dataRows: [
        ['QO20'], // short token alone in ambiguous column structure
      ],
    });

    const ambiguousResult = segmentTableRows(ambiguousTable);
    // Row 1 should NOT be classified as data
    expect(ambiguousResult.classifiedRows[1]!.rowType).toBe('unknown');
    expect(ambiguousResult.classifiedRows[1]!.isAmbiguous).toBe(true);
    expect(ambiguousResult.sections[0]!.dataRows).toHaveLength(0);
  });

  // 21. Model banner with embedded kA and voltage is not classified as product data
  it('21. prevents trailing model banners with embedded kA and voltage from being misclassified as product data', () => {
    const table = mockTable({
      headerRows: [['Rating', '3P 3t']],
      dataRows: [
        ['15 A', 'ORD-3015'],
        ['20 A', 'ORD-3020'],
        ['Industrial Series X100 3P 10 kA 400/415 V', ''], // banner with kA and V, no SKU
      ],
    });

    const result = segmentTableRows(table);
    expect(result.totalRows).toBe(4);
    expect(result.classifiedRows[1]!.rowType).toBe('data');
    expect(result.classifiedRows[2]!.rowType).toBe('data');
    // Row 3 must be section_heading, NOT data
    expect(result.classifiedRows[3]!.rowType).toBe('section_heading');

    expect(result.sections).toHaveLength(2);
    // Section 0 has exactly the 2 genuine product rows
    expect(result.sections[0]!.dataRows).toHaveLength(2);
    expect(result.sections[0]!.dataRows.map((r) => r.rowIndex)).toEqual([1, 2]);

    // Section 1 isolates the trailing model banner
    expect(result.sections[1]!.dataRows).toHaveLength(0);
    expect(result.sections[1]!.headingText).toContain('Industrial Series X100');
  });

  // 22. Model banner containing pole configuration and rating is correctly recognized structurally
  it('22. structurally recognizes model banners combining pole configurations with multiple breaking capacities and voltages', () => {
    const table = mockTable({
      headerRows: [['Rating', '1P 1t', '2P 2t']],
      dataRows: [
        ['BreakerModel H 1P 25 kA - 2P 50 kA 220/240 V', '', ''],
        ['15 A', 'BM-1015', 'BM-2015'],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[1]!.rowType).toBe('section_heading');
    expect(result.classifiedRows[2]!.rowType).toBe('data');

    expect(result.sections).toHaveLength(1);
    expect(result.sections[0]!.headingText).toContain('BreakerModel H 1P 25 kA - 2P 50 kA 220/240 V');
    expect(result.sections[0]!.dataRows).toHaveLength(1);
  });

  // 23. Genuine SKU-bearing product rows remain data
  it('23. guarantees genuine product rows and clean compact sparse ratings remain data rows', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Order Code']],
      dataRows: [
        ['15 A', 'SKU-001'], // multi-column data with SKU
        ['60 A', ''],        // clean compact sparse rating (1 column populated)
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[1]!.rowType).toBe('data');
    expect(result.classifiedRows[1]!.confidence).toBe(0.9);

    expect(result.classifiedRows[2]!.rowType).toBe('data');
    expect(result.classifiedRows[2]!.confidence).toBe(0.65);
    expect(result.sections[0]!.dataRows).toHaveLength(2);
  });

  // 24. Banner + adjacent subtitle association works
  it('24. associates adjacent model banner and characteristic subtitle into a unified section heading', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Order Code']],
      dataRows: [
        ['15 A', 'SKU-100'],
        ['Series Omega 3P 36 kA 415 V', ''],            // Model banner line 1
        ['With thermal-magnetic trip unit', ''],         // Subtitle line 2
        ['20 A', 'SKU-200'],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.totalRows).toBe(5);
    expect(result.classifiedRows[2]!.rowType).toBe('section_heading');
    expect(result.classifiedRows[3]!.rowType).toBe('section_heading');

    expect(result.sections).toHaveLength(2);
    // Section 0
    expect(result.sections[0]!.dataRows).toHaveLength(1);
    expect(result.sections[0]!.dataRows[0]!.rowIndex).toBe(1);

    // Section 1: unified heading from adjacent components
    expect(result.sections[1]!.headingText).toBe('Series Omega 3P 36 kA 415 V With thermal-magnetic trip unit');
    expect(result.sections[1]!.rows.map((r) => r.rowIndex)).toEqual([2, 3, 4]);
    expect(result.sections[1]!.dataRows).toHaveLength(1);
    expect(result.sections[1]!.dataRows[0]!.rowIndex).toBe(4);

    // Boundary evidence reflects initial boundary and adjacent association
    expect(result.sections[1]!.boundaryEvidence[0]).toContain('Section boundary initiated by section_heading at row index 2');
    expect(result.sections[1]!.boundaryEvidence[1]).toContain('Adjacent heading component at row index 3');
  });

  // 25. Uncertain model-like rows remain unknown/ambiguous rather than being guessed
  it('25. leaves ambiguous or unsupported model-like rows as unknown without guessing', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Order Code']],
      dataRows: [
        ['15 A', 'SKU-100'],
        ['AlphaBeta Gamma Delta', ''], // no pole, no electrical unit, no colon, no family keyword
        ['20 A', 'SKU-200'],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[2]!.rowType).toBe('unknown');
    expect(result.classifiedRows[2]!.isAmbiguous).toBe(true);
    // Section 0 contains the unknown row without creating a false section or false data
    expect(result.sections[0]!.nonDataRows.some((r) => r.rowIndex === 2 && r.rowType === 'unknown')).toBe(true);
  });

  // 26. No manufacturer/model-specific hardcoding
  it('26. generically recognizes non-Schneider manufacturer structures (e.g. ABB/Siemens style banners)', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Part Number']],
      dataRows: [
        ['Tmax XT2N 3P 36 kA 415 V AC', ''],
        ['100 A', '1SDA066999R1'],
        ['125 A', '1SDA067000R1'],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[1]!.rowType).toBe('section_heading');
    expect(result.classifiedRows[2]!.rowType).toBe('data');
    expect(result.classifiedRows[3]!.rowType).toBe('data');
    expect(result.sections[0]!.headingText).toContain('Tmax XT2N 3P 36 kA 415 V AC');
    expect(result.sections[0]!.dataRows).toHaveLength(2);
  });

  // 27. Product rows with recognized SKU columns
  it('27. classifies rows with recognized SKU columns as data rows', () => {
    const table = mockTable({
      headerRows: [['Current', 'Catalog Number']],
      dataRows: [
        ['15 A', 'PDG1XHMDS'],
        ['20 A', 'PDG1XDIN234P'],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[1]!.rowType).toBe('data');
    expect(result.classifiedRows[2]!.rowType).toBe('data');
  });

  // 28. Product rows with NO recognized semantic headers (Path B)
  it('28. recognizes product rows intrinsically when headers are missing or unassigned', () => {
    const table = mockTable({
      headerRows: [],
      dataRows: [
        ['20', '300', '3VA5120-4ED31-0AA0'],
        ['25', '300', '3VA5125-4ED31-0AA0'],
      ],
      headerRowIndices: [],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[0]!.rowType).toBe('data');
    expect(result.classifiedRows[1]!.rowType).toBe('data');
    expect(result.classifiedRows[0]!.evidence.some((e) => e.includes('Intrinsic part-number'))).toBe(true);
  });

  // 29. Product rows with unfamiliar international headers ('Cat.Nos', 'Ordering Code', 'Article No')
  it('29. classifies data rows under international catalog headers (Cat.Nos, Ordering Code)', () => {
    const table = mockTable({
      headerRows: [['Pack', 'Cat.Nos', 'Description']],
      dataRows: [
        ['1', '421 000', 'Standard handle for thermal magnetic DPX'],
        ['1', '421 001', 'Standard handle for electronic DPX'],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[1]!.rowType).toBe('data');
    expect(result.classifiedRows[2]!.rowType).toBe('data');
  });

  // 30. Product rows containing alphanumeric codes + description
  it('30. classifies accessory rows containing alphanumeric code and description without SKU header', () => {
    const table = mockTable({
      headerRows: [],
      dataRows: [
        ['1', '421 049', 'Padlock for locking in "open" position'],
        ['1', '421 060', 'Side motor operator'],
      ],
      headerRowIndices: [],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[0]!.rowType).toBe('data');
    expect(result.classifiedRows[1]!.rowType).toBe('data');
  });

  // 31. Product rows containing alphanumeric codes + specifications
  it('31. classifies rows containing part codes and ratings without SKU header', () => {
    const table = mockTable({
      headerRows: [],
      dataRows: [
        ['15 A', '1SDA066999R1', '415 V'],
        ['20 A', '1SDA067000R1', '415 V'],
      ],
      headerRowIndices: [],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[0]!.rowType).toBe('data');
    expect(result.classifiedRows[1]!.rowType).toBe('data');
  });

  // 32. Product rows with sparse cells (e.g. only code and rating populated)
  it('32. handles sparse data rows with code and rating without SKU header', () => {
    const table = mockTable({
      headerRows: [],
      dataRows: [
        ['15 A', '', 'EZC100F3015', ''],
        ['20 A', '', 'EZC100F3020', ''],
      ],
      headerRowIndices: [],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[0]!.rowType).toBe('data');
    expect(result.classifiedRows[1]!.rowType).toBe('data');
  });

  // 33. Accessory rows with SKU-like codes
  it('33. classifies accessory part codes with descriptions as data rows', () => {
    const table = mockTable({
      headerRows: [['Qty', 'Part Number', 'Item']],
      dataRows: [
        ['1', '140U-PB', 'P-style handle for G, H, I, and J'],
        ['1', '140U-HM4', 'Rated 3/3R/4/4X/12'],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[1]!.rowType).toBe('data');
    expect(result.classifiedRows[2]!.rowType).toBe('data');
  });

  // 34. Narrative containing numbers/units that should NOT be classified as products
  it('34. does not classify narrative sentences containing numbers/units as data rows', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Catalog Number']],
      dataRows: [
        ['Note: Tested at 415 V with 50 Hz supply according to standard.', ''],
        ['100 A', 'PDG1X100'],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[1]!.rowType).toBe('footnote');
    expect(result.classifiedRows[2]!.rowType).toBe('data');
  });

  // 35. Section headings containing model-family prefixes that should NOT be classified as products
  it('35. does not classify model-family section headings as data rows', () => {
    const table = mockTable({
      headerRows: [['Rating', 'Catalog Number']],
      dataRows: [
        ['Power Defense Frame 1 (PDG1) - 15 to 125 A', ''],
        ['15 A', 'PDG1X15'],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[1]!.rowType).not.toBe('data');
    expect(result.classifiedRows[2]!.rowType).toBe('data');
  });

  // 36. Ambiguous rows remain unknown rather than being forced to data
  it('36. leaves ambiguous rows without part numbers or specs as unknown', () => {
    const table = mockTable({
      headerRows: [],
      dataRows: [
        ['General Information', 'Consult factory for lead time'],
        ['Standard delivery', 'Special packaging'],
      ],
      headerRowIndices: [],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[0]!.rowType).not.toBe('data');
    expect(result.classifiedRows[1]!.rowType).not.toBe('data');
  });

  // 37. Repeated header row detection with Catalog Number
  it('37. detects repeated header row with Catalog Number and Description', () => {
    const table = mockTable({
      headerRows: [['Description', 'Catalog Number', 'Price']],
      dataRows: [
        ['Handle lock', 'PDG1XHMDS', '$25.00'],
        ['Description', 'Catalog Number', 'Price'],
        ['DIN rail adapter', 'PDG1XDIN234P', '$15.00'],
      ],
    });

    const result = segmentTableRows(table);
    expect(result.classifiedRows[2]!.rowType).toBe('table_header');
    expect(result.classifiedRows[1]!.rowType).toBe('data');
    expect(result.classifiedRows[3]!.rowType).toBe('data');
  });

  // =========================================================================
  // Phase 2.10.0: Single-Character Delimited Code Segments & Repeated Header Tests
  // =========================================================================
  describe('Phase 2.10.0: Rockwell Single-Character Segments & Repeated Header Tests', () => {
    it('38. classifies table row with Cat.No. header and Rockwell single-character code as data', () => {
      const table = mockTable({
        headerRows: [['Description', 'Frame Size', 'Cat.No.']],
        dataRows: [
          ['Rotary Operating Mechanism', 'G, I', '140G-G-RMX'],
          ['Variable Depth Operator Kit', 'K', '140G-K-NVM12B'],
        ],
      });

      const result = segmentTableRows(table);
      expect(result.classifiedRows[0]!.rowType).toBe('table_header');
      expect(result.classifiedRows[1]!.rowType).toBe('data');
      expect(result.classifiedRows[2]!.rowType).toBe('data');
    });

    it('39. classifies Rockwell single-character code in headerless table via Path B', () => {
      const table = mockTable({
        headerRows: [],
        dataRows: [
          ['Rotary Operating Mechanism', 'G, I', '140G-G-RMX'],
          ['Support Bracket', 'K', '140G-K-OSB'],
        ],
        headerRowIndices: [],
      });

      const result = segmentTableRows(table);
      expect(result.classifiedRows[0]!.rowType).toBe('data');
      expect(result.classifiedRows[1]!.rowType).toBe('data');
    });

    it('40. detects repeated header with Cat.No. and Cat. No. inside table body', () => {
      const table = mockTable({
        headerRows: [['Description', 'Shaft Length', 'Cat.No.']],
        dataRows: [
          ['Extension Shaft', '12 in. (305 mm)', '194R-S1'],
          ['Description', 'Shaft Length', 'Cat.No.'],
          ['NFPA 79 internal operating handle', '21 in. (533 mm)', '140G-N2'],
          ['Description', 'Shaft Length', 'Cat. No.'],
          ['Standard internal handle', '12 in. (305 mm)', '140G-N1'],
        ],
      });

      const result = segmentTableRows(table);
      expect(result.classifiedRows[0]!.rowType).toBe('table_header');
      expect(result.classifiedRows[1]!.rowType).toBe('data');
      expect(result.classifiedRows[2]!.rowType).toBe('table_header');
      expect(result.classifiedRows[3]!.rowType).toBe('data');
      expect(result.classifiedRows[4]!.rowType).toBe('table_header');
      expect(result.classifiedRows[5]!.rowType).toBe('data');
    });

    it('41. does not promote narrative rows with hyphenated text to data rows', () => {
      const table = mockTable({
        headerRows: [['Features', 'Notes']],
        dataRows: [
          ['variable-depth-operator mechanism with NFPA-79 handle', 'low-voltage-switchgear standard'],
          ['installation-guide available on manufacturer website', 'catalog-product-description section-140G'],
        ],
      });

      const result = segmentTableRows(table);
      expect(result.classifiedRows[1]!.rowType).not.toBe('data');
      expect(result.classifiedRows[2]!.rowType).not.toBe('data');
    });

    // =========================================================================
    // Phase 2.11.1: Rockwell Code Recognition Precedence Remediation Tests
    // =========================================================================
    describe('Phase 2.11.1: Code Recognition Precedence Tests', () => {
      it('42. classifies bullet-prefixed rows containing strong catalogue codes as data rows', () => {
        const table = mockTable({
          headerRows: [['Description', 'Color', 'Cat.No.']],
          dataRows: [
            ['• 140G-K-NVM21B', 'Black', '140G-K-NVM21B'],
            ['• Medium handles for K, M, and N frames', 'Red/Yellow', '140U-PY'],
            ['• Direct molded case circuit breaker mount', 'H, J', '140G-H-RMX'],
            ['• Rated', 'Black/Grey', '140U-HM4'],
          ],
        });

        const result = segmentTableRows(table);
        expect(result.classifiedRows[0]!.rowType).toBe('table_header');
        expect(result.classifiedRows[1]!.rowType).toBe('data');
        expect(result.classifiedRows[2]!.rowType).toBe('data');
        expect(result.classifiedRows[3]!.rowType).toBe('data');
        expect(result.classifiedRows[4]!.rowType).toBe('data');
      });

      it('43. purges preceding candidate headers and classifies genuine code rows as data', () => {
        const table = mockTable({
          headerRows: [],
          dataRows: [
            ['open in compliance with NFPA79.', '12 in. (305 mm)', '140G-N7'],
            ['', '22 in. (305 mm)', '140G-N8'],
            ['Description', 'Frame Size', 'Cat.No.'],
            ['Rotary Operating Mechanism', 'G, I', '140G-G-RMX'],
          ],
          headerRowIndices: [0, 1], // Geometric reconstructor candidate headers
        });

        const result = segmentTableRows(table);
        // Row 0 and Row 1 contain strong part numbers and precede Row 2 (the true column header)
        expect(result.classifiedRows[0]!.rowType).toBe('data');
        expect(result.classifiedRows[1]!.rowType).toBe('data');
        expect(result.classifiedRows[2]!.rowType).toBe('table_header');
        expect(result.classifiedRows[3]!.rowType).toBe('data');
      });

      it('44. rejects bullet-prefixed narrative, instructions, dimensions, and citations without data columns', () => {
        const table = mockTable({
          headerRows: [['Description', 'Cat.No.']],
          dataRows: [
            ['• Supplied with mounting hardware and screws', ''],
            ['• Components required for complete operator:', ''],
            ['• 12 in. (305 mm)', ''],
            ['• 3-pole', ''],
            ['• For use with 140G-H-RMX, see note 3 on page 12.', ''],
          ],
        });

        const result = segmentTableRows(table);
        expect(result.classifiedRows[1]!.rowType).toBe('footnote');
        expect(result.classifiedRows[2]!.rowType).toBe('footnote');
        expect(result.classifiedRows[3]!.rowType).toBe('footnote');
        expect(result.classifiedRows[4]!.rowType).toBe('footnote');
        expect(result.classifiedRows[5]!.rowType).toBe('footnote');
      });
    });
  });
});
