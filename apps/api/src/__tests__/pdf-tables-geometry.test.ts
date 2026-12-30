process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

import { describe, expect, it } from 'vitest';
import { readPdfGeometry, type PdfPageGeometry, type PdfTextItem } from '../services/extract/pdf-geometry.js';

type PositionedTextItem = PdfTextItem;
import {
  clusterRows,
  detectColumns,
  assignCells,
  identifyHeaderCandidates,
  mergeComplementaryJitterRows,
  reconstructPageTables,
  splitPairedSkuTextItems,
  type TableColumnBoundary,
} from '../services/extract/pdf-tables-geometry.js';
import { classifyTableColumns } from '../services/extract/pdf-table-classifier.js';
import { adaptTableRegionToOrchestratorInput } from '../services/extract/pdf-entity-pipeline.js';
import { segmentTableRows } from '../services/extract/pdf-table-sections.js';

interface SyntheticPageSpec {
  width?: number;
  height?: number;
  rotate?: number;
  ops?: string[];
}

function makeSyntheticPdf(pageSpecs: SyntheticPageSpec[]): Buffer {
  const fontObject = 3 + pageSpecs.length * 2;
  const objects: string[] = [];
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pageSpecs.map((_, index) => `${3 + index * 2} 0 R`).join(' ')}] /Count ${pageSpecs.length} >>`;

  pageSpecs.forEach((spec, index) => {
    const pageObject = 3 + index * 2;
    const contentObject = pageObject + 1;
    const width = spec.width ?? 612;
    const height = spec.height ?? 792;
    const rotateAttr = spec.rotate ? `/Rotate ${spec.rotate}` : '';
    objects[pageObject - 1] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] ${rotateAttr} /Resources << /Font << /F1 ${fontObject} 0 R >> >> /Contents ${contentObject} 0 R >>`;

    const stream = spec.ops ? spec.ops.join('\n') : '';
    objects[contentObject - 1] = `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`;
  });

  objects[fontObject - 1] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';

  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

describe('Spatial PDF Table Reconstruction (Phase 2.2)', () => {
  // Test 1: Simple table with regular columns and rows
  it('1. reconstructs a simple table with regular columns and rows', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 500,
        height: 600,
        ops: [
          'BT /F1 12 Tf 1 0 0 1 50 500 Tm (Rating) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 200 500 Tm (Part Number) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 470 Tm (15 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 470 Tm (EZC100N1015) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 440 Tm (20 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 440 Tm (EZC100N1020) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.columns).toHaveLength(2);
    expect(table.rows).toHaveLength(3);

    // Row 0 (Header)
    expect(table.rows[0]!.cells[0]!.text).toBe('Rating');
    expect(table.rows[0]!.cells[1]!.text).toBe('Part Number');
    expect(table.rows[0]!.isHeaderCandidate).toBe(true);

    // Row 1 (Data)
    expect(table.rows[1]!.cells[0]!.text).toBe('15 A');
    expect(table.rows[1]!.cells[1]!.text).toBe('EZC100N1015');

    // Row 2 (Data)
    expect(table.rows[2]!.cells[0]!.text).toBe('20 A');
    expect(table.rows[2]!.cells[1]!.text).toBe('EZC100N1020');
  });

  // Test 2: Different text lengths within aligned columns
  it('2. handles varying text lengths within cleanly aligned columns', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 700,
        ops: [
          'BT /F1 12 Tf 1 0 0 1 50 600 Tm (SKU) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 250 600 Tm (Description) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 560 Tm (A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 560 Tm (Short) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 530 Tm (VERY_LONG_PART_IDENTIFIER_12345) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 530 Tm (A substantially longer technical description text) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.columns).toHaveLength(2);
    expect(table.rows).toHaveLength(3);

    expect(table.rows[2]!.cells[0]!.text).toBe('VERY_LONG_PART_IDENTIFIER_12345');
    expect(table.rows[2]!.cells[1]!.text).toBe('A substantially longer technical description text');
  });

  // Test 3: Small baseline offsets within one row
  it('3. clusters items with small baseline differences into the same row', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 500,
        height: 500,
        ops: [
          // Row 1: baseline Y=400.0, second item has a small vertical offset Y=401.8 (within tolerance)
          'BT /F1 10 Tf 1 0 0 1 50 400 Tm (Left Text) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 401.8 Tm (Right Offset Text) Tj ET',
          // Row 2: baseline Y=370.0
          'BT /F1 10 Tf 1 0 0 1 50 370 Tm (Row 2 Left) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 370 Tm (Row 2 Right) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!, { verticalTolerance: 3.5 });

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.rows).toHaveLength(2);
    expect(table.rows[0]!.cells[0]!.text).toBe('Left Text');
    expect(table.rows[0]!.cells[1]!.text).toBe('Right Offset Text');
  });

  // Test 4: Adjacent rows that must not merge
  it('4. strictly prevents adjacent rows from merging when vertically distinct', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 500,
        height: 500,
        ops: [
          // Row 1 at Y=400 (height 8, span 400..408)
          'BT /F1 8 Tf 1 0 0 1 50 400 Tm (Row 1 Col 1) Tj ET',
          'BT /F1 8 Tf 1 0 0 1 200 400 Tm (Row 1 Col 2) Tj ET',
          // Row 2 at Y=388 (height 8, span 388..396). Gap is 4pt. Must NOT merge!
          'BT /F1 8 Tf 1 0 0 1 50 388 Tm (Row 2 Col 1) Tj ET',
          'BT /F1 8 Tf 1 0 0 1 200 388 Tm (Row 2 Col 2) Tj ET',
          // Row 3 at Y=376
          'BT /F1 8 Tf 1 0 0 1 50 376 Tm (Row 3 Col 1) Tj ET',
          'BT /F1 8 Tf 1 0 0 1 200 376 Tm (Row 3 Col 2) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.rows).toHaveLength(3);
    expect(table.rows[0]!.cells[0]!.text).toBe('Row 1 Col 1');
    expect(table.rows[1]!.cells[0]!.text).toBe('Row 2 Col 1');
    expect(table.rows[2]!.cells[0]!.text).toBe('Row 3 Col 1');
  });

  // Test 5: Multiple text items within one cell
  it('5. merges multiple text items within the same cell in left-to-right order', async () => {
    // Construct a page geometry with two separate items in the same column and row
    const testPage: PdfPageGeometry = {
      page: 1,
      width: 500,
      height: 500,
      rotation: 0,
      items: [
        {
          text: 'Header A',
          bbox: [50, 450, 120, 462],
          x: 50,
          y: 450,
          width: 70,
          height: 12,
          top: 38,
          bottom: 50,
          fontName: 'F1',
          fontSize: 12,
          rotation: 0,
          index: 0,
          direction: 'ltr',
          hasEol: false,
        },
        {
          text: 'Header B',
          bbox: [250, 450, 320, 462],
          x: 250,
          y: 450,
          width: 70,
          height: 12,
          top: 38,
          bottom: 50,
          fontName: 'F1',
          fontSize: 12,
          rotation: 0,
          index: 1,
          direction: 'ltr',
          hasEol: false,
        },
        // Two separate items in the first column: "1P" and "1t"
        {
          text: '1P',
          bbox: [50, 410, 65, 420],
          x: 50,
          y: 410,
          width: 15,
          height: 10,
          top: 80,
          bottom: 90,
          fontName: 'F1',
          fontSize: 10,
          rotation: 0,
          index: 2,
          direction: 'ltr',
          hasEol: false,
        },
        {
          text: '1t',
          bbox: [70, 410, 85, 420],
          x: 70,
          y: 410,
          width: 15,
          height: 10,
          top: 80,
          bottom: 90,
          fontName: 'F1',
          fontSize: 10,
          rotation: 0,
          index: 3,
          direction: 'ltr',
          hasEol: false,
        },
        // Second column item
        {
          text: 'Value B',
          bbox: [250, 410, 300, 420],
          x: 250,
          y: 410,
          width: 50,
          height: 10,
          top: 80,
          bottom: 90,
          fontName: 'F1',
          fontSize: 10,
          rotation: 0,
          index: 4,
          direction: 'ltr',
          hasEol: false,
        },
      ],
    };

    const tables = reconstructPageTables(testPage);
    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    const multiItemCell = table.rows[1]!.cells[0]!;
    expect(multiItemCell.text).toBe('1P 1t');
    expect(multiItemCell.itemIndices).toEqual([2, 3]);
  });

  // Test 6: Empty/sparse cells
  it('6. retains empty/sparse cells preserving grid alignment', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 500,
        ops: [
          // 3-column headers
          'BT /F1 10 Tf 1 0 0 1 50 450 Tm (Col A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 450 Tm (Col B) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 350 450 Tm (Col C) Tj ET',
          // Row 1: Col B is empty
          'BT /F1 10 Tf 1 0 0 1 50 420 Tm (Val A1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 350 420 Tm (Val C1) Tj ET',
          // Row 2: Col C is empty
          'BT /F1 10 Tf 1 0 0 1 50 390 Tm (Val A2) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 390 Tm (Val B2) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.columns).toHaveLength(3);

    // Row 1: Col B cell must be empty string with empty itemIndices
    expect(table.rows[1]!.cells[0]!.text).toBe('Val A1');
    expect(table.rows[1]!.cells[1]!.text).toBe('');
    expect(table.rows[1]!.cells[1]!.itemIndices).toHaveLength(0);
    expect(table.rows[1]!.cells[2]!.text).toBe('Val C1');

    // Row 2: Col C cell must be empty string
    expect(table.rows[2]!.cells[0]!.text).toBe('Val A2');
    expect(table.rows[2]!.cells[1]!.text).toBe('Val B2');
    expect(table.rows[2]!.cells[2]!.text).toBe('');
  });

  // Test 7: Multi-column table (4 columns)
  it('7. reconstructs a multi-column table with 4 columns correctly', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 650,
        height: 500,
        ops: [
          'BT /F1 10 Tf 1 0 0 1 50 400 Tm (Model) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 180 400 Tm (Current) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 310 400 Tm (Voltage) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 440 400 Tm (Icu) Tj ET',

          'BT /F1 10 Tf 1 0 0 1 50 370 Tm (EZC100) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 180 370 Tm (15 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 310 370 Tm (415 V) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 440 370 Tm (10 kA) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.columns).toHaveLength(4);
    expect(table.rows[1]!.cells.map((c) => c.text)).toEqual(['EZC100', '15 A', '415 V', '10 kA']);
  });

  // Test 8: Two distinct tables separated by narrative content
  it('8. separates two distinct tables divided by narrative content', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 700,
        ops: [
          // Table 1 (Y=620 down to 560)
          'BT /F1 10 Tf 1 0 0 1 50 620 Tm (Col 1A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 620 Tm (Col 1B) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 590 Tm (Data 1A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 590 Tm (Data 1B) Tj ET',

          // Narrative content with large vertical gap (Y=520 and Y=490)
          'BT /F1 14 Tf 1 0 0 1 50 510 Tm (Section 2: High Performance Breakers Overview) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 480 Tm (General descriptive paragraph about selection.) Tj ET',

          // Table 2 (Y=420 down to 360)
          'BT /F1 10 Tf 1 0 0 1 50 420 Tm (Col 2A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 420 Tm (Col 2B) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 390 Tm (Data 2A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 390 Tm (Data 2B) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    // Must detect 2 distinct tables, not 1 giant corrupted table
    expect(tables).toHaveLength(2);
    expect(tables[0]!.rows[0]!.cells[0]!.text).toBe('Col 1A');
    expect(tables[1]!.rows[0]!.cells[0]!.text).toBe('Col 2A');
  });

  // Test 9: Header rows and data rows detection
  it('9. identifies header candidates based on position and font prominence', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 500,
        height: 500,
        ops: [
          // Header row with larger font size 14
          'BT /F1 14 Tf 1 0 0 1 50 420 Tm (Order Code) Tj ET',
          'BT /F1 14 Tf 1 0 0 1 250 420 Tm (Current) Tj ET',
          // Data rows with font size 10
          'BT /F1 10 Tf 1 0 0 1 50 380 Tm (CODE-01) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 380 Tm (10 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 350 Tm (CODE-02) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 350 Tm (20 A) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.headerRowIndices).toContain(0);
    expect(table.rows[0]!.isHeaderCandidate).toBe(true);
    expect(table.rows[0]!.headerConfidence).toBeGreaterThanOrEqual(0.7);
    expect(table.rows[1]!.isHeaderCandidate).toBe(false);
  });

  // Test 10: Ambiguous layout returns warnings instead of overconfident results
  it('10. generates warnings when table header or column boundaries are ambiguous', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 500,
        height: 500,
        ops: [
          // Ambiguous rows with no clear header keywords and minimal data
          'BT /F1 10 Tf 1 0 0 1 50 400 Tm (100) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 400 Tm (200) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 370 Tm (300) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 370 Tm (400) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    // Should warn about lack of explicit high-confidence header
    expect(table.warnings.some((w) => /header/i.test(w))).toBe(true);
    expect(table.confidence).toBeLessThan(0.9);
  });

  // Test 11: Items not assigned to cells remain accounted for
  it('11. retains unassigned items without dropping any source item data', async () => {
    // Construct geometry with 2 clear table columns plus an outlier item at x=450 far away
    const testPage: PdfPageGeometry = {
      page: 1,
      width: 500,
      height: 500,
      rotation: 0,
      items: [
        {
          text: 'Col1',
          bbox: [50, 400, 90, 410],
          x: 50,
          y: 400,
          width: 40,
          height: 10,
          top: 90,
          bottom: 100,
          fontName: 'F1',
          fontSize: 10,
          rotation: 0,
          index: 0,
          direction: 'ltr',
          hasEol: false,
        },
        {
          text: 'Col2',
          bbox: [150, 400, 190, 410],
          x: 150,
          y: 400,
          width: 40,
          height: 10,
          top: 90,
          bottom: 100,
          fontName: 'F1',
          fontSize: 10,
          rotation: 0,
          index: 1,
          direction: 'ltr',
          hasEol: false,
        },
        {
          text: 'Data1',
          bbox: [50, 370, 90, 380],
          x: 50,
          y: 370,
          width: 40,
          height: 10,
          top: 120,
          bottom: 130,
          fontName: 'F1',
          fontSize: 10,
          rotation: 0,
          index: 2,
          direction: 'ltr',
          hasEol: false,
        },
        {
          text: 'Data2',
          bbox: [150, 370, 190, 380],
          x: 150,
          y: 370,
          width: 40,
          height: 10,
          top: 120,
          bottom: 130,
          fontName: 'F1',
          fontSize: 10,
          rotation: 0,
          index: 3,
          direction: 'ltr',
          hasEol: false,
        },
      ],
    };

    const tables = reconstructPageTables(testPage);
    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    // All 4 source items must be accounted for in sourceItemIndices
    expect(table.sourceItemIndices).toEqual([0, 1, 2, 3]);
  });

  // Test 12: Deterministic output across repeated runs
  it('12. produces identical output across multiple runs on the same input', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 500,
        height: 500,
        ops: [
          'BT /F1 12 Tf 1 0 0 1 50 450 Tm (Code) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 200 450 Tm (Name) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 410 Tm (P1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 410 Tm (Product 1) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const run1 = reconstructPageTables(pageGeom!);
    const run2 = reconstructPageTables(pageGeom!);

    expect(run1).toEqual(run2);
    expect(JSON.stringify(run1)).toBe(JSON.stringify(run2));
  });

  // Test 13: Phase 2.2.2 Regression - Reproduction and fix of row ordering inversion
  it('13. prevents tall items or callouts in lower rows from inverting row order (monotonic baseline)', async () => {
    // Construct geometry reproducing the Schneider defect:
    // Row 0: Header at Y=500
    // Row 1: "15 A" at Y=460 (height 10, bbox [50, 460, 90, 470], top=130)
    // Row 2: "16 A" at Y=440 (height 10, bbox [50, 440, 90, 450], top=150)
    // Row 3: "20 A" at Y=420, accompanied by a tall diagram label "DB116440.eps"
    //        at Y=421 with height 40! bbox [20, 421, 40, 461].
    // Under the old `a.top - b.top` sorting, Row 3's top was 600 - 461 = 139, which was smaller
    // than Row 2's top (150), causing Row 3 to be incorrectly sorted BEFORE Row 2!
    const testPage: PdfPageGeometry = {
      page: 1,
      width: 600,
      height: 600,
      rotation: 0,
      items: [
        // Header
        { text: 'Rating', bbox: [50, 500, 90, 512], x: 50, y: 500, width: 40, height: 12, top: 88, bottom: 100, fontName: 'F1', fontSize: 12, rotation: 0, index: 0, direction: 'ltr', hasEol: false },
        { text: 'SKU', bbox: [200, 500, 240, 512], x: 200, y: 500, width: 40, height: 12, top: 88, bottom: 100, fontName: 'F1', fontSize: 12, rotation: 0, index: 1, direction: 'ltr', hasEol: false },
        // Row 1: 15 A
        { text: '15 A', bbox: [50, 460, 80, 470], x: 50, y: 460, width: 30, height: 10, top: 130, bottom: 140, fontName: 'F1', fontSize: 10, rotation: 0, index: 2, direction: 'ltr', hasEol: false },
        { text: 'EZC-1015', bbox: [200, 460, 260, 470], x: 200, y: 460, width: 60, height: 10, top: 130, bottom: 140, fontName: 'F1', fontSize: 10, rotation: 0, index: 3, direction: 'ltr', hasEol: false },
        // Row 2: 16 A
        { text: '16 A', bbox: [50, 440, 80, 450], x: 50, y: 440, width: 30, height: 10, top: 150, bottom: 160, fontName: 'F1', fontSize: 10, rotation: 0, index: 4, direction: 'ltr', hasEol: false },
        { text: 'EZC-1016', bbox: [200, 440, 260, 450], x: 200, y: 440, width: 60, height: 10, top: 150, bottom: 160, fontName: 'F1', fontSize: 10, rotation: 0, index: 5, direction: 'ltr', hasEol: false },
        // Row 3: 20 A + tall callout
        { text: '20 A', bbox: [50, 420, 80, 430], x: 50, y: 420, width: 30, height: 10, top: 170, bottom: 180, fontName: 'F1', fontSize: 10, rotation: 0, index: 6, direction: 'ltr', hasEol: false },
        { text: 'EZC-1020', bbox: [200, 420, 260, 430], x: 200, y: 420, width: 60, height: 10, top: 170, bottom: 180, fontName: 'F1', fontSize: 10, rotation: 0, index: 7, direction: 'ltr', hasEol: false },
        { text: 'DB116440.eps', bbox: [20, 421, 40, 461], x: 20, y: 421, width: 20, height: 40, top: 139, bottom: 179, fontName: 'F1', fontSize: 6, rotation: 0, index: 8, direction: 'ltr', hasEol: false },
      ],
    };

    const tables = reconstructPageTables(testPage);
    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.rows).toHaveLength(4);

    // Verify strictly monotonic descending baselines
    for (let i = 0; i < table.rows.length - 1; i++) {
      expect(table.rows[i]!.baselineY).toBeGreaterThanOrEqual(table.rows[i + 1]!.baselineY);
    }

    // Verify exact expected sequence (Col 0 is diagram/callout column, Col 1 is Rating, Col 2 is SKU)
    expect(table.columns).toHaveLength(3);
    expect(table.rows[0]!.cells[1]!.text).toBe('Rating');
    expect(table.rows[0]!.cells[2]!.text).toBe('SKU');

    expect(table.rows[1]!.cells[1]!.text).toBe('15 A');
    expect(table.rows[1]!.cells[2]!.text).toBe('EZC-1015');

    expect(table.rows[2]!.cells[1]!.text).toBe('16 A');
    expect(table.rows[2]!.cells[2]!.text).toBe('EZC-1016');

    // 20 A must be in row 3, NOT row 2!
    expect(table.rows[3]!.cells[0]!.text).toBe('DB116440.eps');
    expect(table.rows[3]!.cells[1]!.text).toBe('20 A');
    expect(table.rows[3]!.cells[2]!.text).toBe('EZC-1020');
  });

  // Test 14: Strict monotonicity across multi-row tables
  it('14. guarantees non-increasing baseline Y across all reconstructed rows', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 800,
        ops: [
          'BT /F1 12 Tf 1 0 0 1 50 700 Tm (Rating) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 200 700 Tm (Code) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 670 Tm (10 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 670 Tm (C10) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 640 Tm (15 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 640 Tm (C15) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 610 Tm (20 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 610 Tm (C20) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 580 Tm (25 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 580 Tm (C25) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 550 Tm (30 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 550 Tm (C30) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.rows).toHaveLength(6);

    for (let i = 0; i < table.rows.length - 1; i++) {
      const curr = table.rows[i]!;
      const next = table.rows[i + 1]!;
      expect(curr.baselineY).toBeGreaterThanOrEqual(next.baselineY);
    }
  });

  // Test 15: Rows with small baseline offsets remain grouped and preserve monotonicity
  it('15. groups items with small baseline jitter without disrupting vertical row progression', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 500,
        height: 600,
        ops: [
          // Header
          'BT /F1 12 Tf 1 0 0 1 50 500 Tm (Col 1) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 200 500 Tm (Col 2) Tj ET',
          // Row 1: baseline jitter: 460.0 and 461.5 (difference 1.5 pt <= 3.5 pt)
          'BT /F1 10 Tf 1 0 0 1 50 460 Tm (A1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 461.5 Tm (B1) Tj ET',
          // Row 2: baseline jitter: 430.0 and 428.5 (difference 1.5 pt <= 3.5 pt)
          'BT /F1 10 Tf 1 0 0 1 50 430 Tm (A2) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 428.5 Tm (B2) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.rows).toHaveLength(3);

    expect(table.rows[1]!.cells[0]!.text).toBe('A1');
    expect(table.rows[1]!.cells[1]!.text).toBe('B1');
    expect(table.rows[2]!.cells[0]!.text).toBe('A2');
    expect(table.rows[2]!.cells[1]!.text).toBe('B2');

    expect(table.rows[0]!.baselineY).toBeGreaterThan(table.rows[1]!.baselineY);
    expect(table.rows[1]!.baselineY).toBeGreaterThan(table.rows[2]!.baselineY);
  });

  // Test 16: Multiple font sizes in table do not cause row ordering inversion
  it('16. handles mixed font sizes across headers and data without reordering rows', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 500,
        height: 600,
        ops: [
          // Prominent 16pt header
          'BT /F1 16 Tf 1 0 0 1 50 520 Tm (Main Header) Tj ET',
          'BT /F1 16 Tf 1 0 0 1 200 520 Tm (Code Header) Tj ET',
          // Medium 10pt row
          'BT /F1 10 Tf 1 0 0 1 50 480 Tm (Medium Row) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 480 Tm (MED-01) Tj ET',
          // Small 6pt footnote / subrow
          'BT /F1 6 Tf 1 0 0 1 50 450 Tm (Fine print row) Tj ET',
          'BT /F1 6 Tf 1 0 0 1 200 450 Tm (FINE-01) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.rows).toHaveLength(3);

    expect(table.rows[0]!.cells[0]!.text).toBe('Main Header');
    expect(table.rows[1]!.cells[0]!.text).toBe('Medium Row');
    expect(table.rows[2]!.cells[0]!.text).toBe('Fine print row');

    expect(table.rows[0]!.baselineY).toBeGreaterThan(table.rows[1]!.baselineY);
    expect(table.rows[1]!.baselineY).toBeGreaterThan(table.rows[2]!.baselineY);
  });

  // Test 17: Multiple items in a row maintain horizontal order and vertical stability
  it('17. retains horizontal token order within cells and vertical row progression', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 500,
        height: 600,
        ops: [
          'BT /F1 12 Tf 1 0 0 1 50 500 Tm (Poles) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 200 500 Tm (Description) Tj ET',
          // Multi-item row: "1P" and "1t" in col 1
          'BT /F1 10 Tf 1 0 0 1 50 460 Tm (1P) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 65 460 Tm (1t) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 460 Tm (Single Pole Breaker) Tj ET',
          // Multi-item row: "2P" and "2t" in col 1
          'BT /F1 10 Tf 1 0 0 1 50 420 Tm (2P) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 65 420 Tm (2t) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 420 Tm (Double Pole Breaker) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.rows).toHaveLength(3);

    expect(table.rows[1]!.cells[0]!.text).toBe('1P 1t');
    expect(table.rows[1]!.cells[1]!.text).toBe('Single Pole Breaker');
    expect(table.rows[2]!.cells[0]!.text).toBe('2P 2t');
    expect(table.rows[2]!.cells[1]!.text).toBe('Double Pole Breaker');

    expect(table.rows[0]!.baselineY).toBeGreaterThan(table.rows[1]!.baselineY);
    expect(table.rows[1]!.baselineY).toBeGreaterThan(table.rows[2]!.baselineY);
  });

  // --- Phase 2.3.5: Geometry Isolation & Table Region Detection Tests ---

  // Test 18: Table beside a margin sidebar sharing row baselines
  it('18. excludes margin sidebar notes sharing horizontal baselines and records them in unassignedItems', async () => {
    // 6-row table at X=150, 250, 350.
    // Margin sidebar text at X=30 with wide gutter (120 pt) to X=150 on rows 1 and 3.
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 700,
        ops: [
          // Header row (Y=500)
          'BT /F1 12 Tf 1 0 0 1 150 500 Tm (Amps) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 250 500 Tm (Frame) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 350 500 Tm (Catalog Number) Tj ET',
          // Row 1 (Y=470) with sidebar note at X=30
          'BT /F1 8 Tf 1 0 0 1 30 470 Tm (Sidebar Note) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 150 470 Tm (15 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 470 Tm (XT1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 350 470 Tm (XT1N015) Tj ET',
          // Row 2 (Y=440)
          'BT /F1 10 Tf 1 0 0 1 150 440 Tm (20 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 440 Tm (XT1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 350 440 Tm (XT1N020) Tj ET',
          // Row 3 (Y=410) with sidebar note at X=30
          'BT /F1 8 Tf 1 0 0 1 30 410 Tm (See Page 12) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 150 410 Tm (30 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 410 Tm (XT1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 350 410 Tm (XT1N030) Tj ET',
          // Row 4 (Y=380)
          'BT /F1 10 Tf 1 0 0 1 150 380 Tm (40 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 380 Tm (XT1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 350 380 Tm (XT1N040) Tj ET',
          // Row 5 (Y=350)
          'BT /F1 10 Tf 1 0 0 1 150 350 Tm (50 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 350 Tm (XT1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 350 350 Tm (XT1N050) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    // Columns should be exactly the 3 table columns, not including the sidebar at X=30
    expect(table.columns).toHaveLength(3);
    expect(table.columns[0]!.minX).toBeGreaterThanOrEqual(140);
    // Sidebar notes should be captured in unassignedItems
    expect(table.unassignedItems.length).toBeGreaterThanOrEqual(2);
    const unassignedTexts = table.unassignedItems.map((u) => u.text);
    expect(unassignedTexts).toContain('Sidebar Note');
    expect(unassignedTexts).toContain('See Page 12');
  });

  // Test 19: Multiple independent tables on a single page
  it('19. detects and reconstructs multiple independent table regions on a single page', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 800,
        ops: [
          // Table 1 (Y=700 down to 620)
          'BT /F1 12 Tf 1 0 0 1 50 700 Tm (Rating) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 200 700 Tm (Part Number) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 660 Tm (15 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 660 Tm (EZC100N1015) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 620 Tm (20 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 620 Tm (EZC100N1020) Tj ET',

          // Table 2 (Y=450 down to 370) - large vertical gap of 170 pt
          'BT /F1 12 Tf 1 0 0 1 50 450 Tm (Accessory) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 200 450 Tm (Catalog Code) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 410 Tm (Shunt Trip 110V) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 410 Tm (EZASHT100) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 370 Tm (Auxiliary Switch) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 370 Tm (EZAUX10) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(2);
    expect(tables[0]!.rows[0]!.cells[0]!.text).toBe('Rating');
    expect(tables[0]!.rows[0]!.cells[1]!.text).toBe('Part Number');
    expect(tables[1]!.rows[0]!.cells[0]!.text).toBe('Accessory');
    expect(tables[1]!.rows[0]!.cells[1]!.text).toBe('Catalog Code');
  });

  // Test 20: Table with narrow columns without collapsing or merging
  it('20. reconstructs narrow columns without collapsing or merging', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 600,
        ops: [
          // Header row (Y=500)
          'BT /F1 10 Tf 1 0 0 1 50 500 Tm (Amps) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 100 500 Tm (Poles) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 140 500 Tm (kA) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 180 500 Tm (Part Number) Tj ET',
          // Data row 1 (Y=470)
          'BT /F1 10 Tf 1 0 0 1 50 470 Tm (15) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 100 470 Tm (3P) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 140 470 Tm (10) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 180 470 Tm (XT1N015) Tj ET',
          // Data row 2 (Y=440)
          'BT /F1 10 Tf 1 0 0 1 50 440 Tm (20) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 100 440 Tm (3P) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 140 440 Tm (10) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 180 440 Tm (XT1N020) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.columns).toHaveLength(4);
    expect(table.rows[1]!.cells.map((c) => c.text)).toEqual(['15', '3P', '10', 'XT1N015']);
  });

  // Test 21: Spanning banner header does not collapse multi-column table
  it('21. handles spanning header banner without collapsing column boundaries', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 600,
        ops: [
          // Spanning title banner (Y=520) spanning from X=50 across columns
          'BT /F1 12 Tf 1 0 0 1 50 520 Tm (Tmax XT Series Circuit Breakers - Three Pole) Tj ET',
          // Primary column headers (Y=490)
          'BT /F1 10 Tf 1 0 0 1 50 490 Tm (Amps) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 150 490 Tm (Frame) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 490 Tm (Catalog Number) Tj ET',
          // Data row 1 (Y=460)
          'BT /F1 10 Tf 1 0 0 1 50 460 Tm (15 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 150 460 Tm (XT1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 460 Tm (XT1N015) Tj ET',
          // Data row 2 (Y=430)
          'BT /F1 10 Tf 1 0 0 1 50 430 Tm (20 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 150 430 Tm (XT1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 430 Tm (XT1N020) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    // Must preserve 3 columns, NOT collapse into 1
    expect(table.columns).toHaveLength(3);
    expect(table.rows).toHaveLength(4);
    // Spanning row has colSpan > 1
    expect(table.rows[0]!.cells[0]!.colSpan).toBeGreaterThan(1);
    expect(table.rows[0]!.cells[0]!.text).toBe('Tmax XT Series Circuit Breakers - Three Pole');
  });

  // Test 22: Narrative text block separated from table
  it('22. isolates paragraph narrative from adjacent multi-column table', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 700,
        ops: [
          // Narrative paragraph at top of page (Y=620 down to 570)
          'BT /F1 10 Tf 1 0 0 1 50 620 Tm (General Information: The Tmax XT series features advanced electronic trip units) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 595 Tm (providing comprehensive protection for power distribution systems and motors.) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 570 Tm (Refer to section 8 for detailed dimension drawings and wiring schematics.) Tj ET',

          // Large gap to Table (Y=480 down to 420)
          'BT /F1 12 Tf 1 0 0 1 50 480 Tm (Rating) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 200 480 Tm (Type) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 350 480 Tm (Part Number) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 450 Tm (15 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 450 Tm (XT1N) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 350 450 Tm (XT1N015) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 420 Tm (20 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 420 Tm (XT1N) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 350 420 Tm (XT1N020) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    // Should detect the table region without contaminating it with the narrative block
    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.columns).toHaveLength(3);
    expect(table.rows[0]!.cells[0]!.text).toBe('Rating');
    expect(table.rows[0]!.cells[1]!.text).toBe('Type');
    expect(table.rows[0]!.cells[2]!.text).toBe('Part Number');
  });

  // Test 23: Sparse table with missing cell items
  it('23. correctly constructs empty cells for sparse table rows', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 600,
        ops: [
          // Header (Y=500)
          'BT /F1 12 Tf 1 0 0 1 50 500 Tm (Rating) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 180 500 Tm (Auxiliary) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 320 500 Tm (Part Number) Tj ET',
          // Row 1: missing Col 1 (Auxiliary)
          'BT /F1 10 Tf 1 0 0 1 50 470 Tm (15 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 320 470 Tm (EZC100N1015) Tj ET',
          // Row 2: fully populated
          'BT /F1 10 Tf 1 0 0 1 50 440 Tm (20 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 180 440 Tm (1 NO + 1 NC) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 320 440 Tm (EZC100N1020) Tj ET',
          // Row 3: missing Col 1
          'BT /F1 10 Tf 1 0 0 1 50 410 Tm (30 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 320 410 Tm (EZC100N1030) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.columns).toHaveLength(3);
    // Row 1: Col 1 is empty
    expect(table.rows[1]!.cells[0]!.text).toBe('15 A');
    expect(table.rows[1]!.cells[1]!.text).toBe('');
    expect(table.rows[1]!.cells[2]!.text).toBe('EZC100N1015');
    // Row 2: Col 1 is populated
    expect(table.rows[2]!.cells[1]!.text).toBe('1 NO + 1 NC');
  });

  // Test 24: Page with narrative text only (0 tables detected)
  it('24. produces zero table regions for pages containing only narrative paragraphs', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 600,
        ops: [
          'BT /F1 11 Tf 1 0 0 1 50 500 Tm (This is a single narrative paragraph describing the operation of circuit breakers.) Tj ET',
          'BT /F1 11 Tf 1 0 0 1 50 480 Tm (It contains no tabular structure, no aligned columns, and no catalogue part tables.) Tj ET',
          'BT /F1 11 Tf 1 0 0 1 50 460 Tm (Each line starts at the standard left margin and wraps continuously across.) Tj ET',
          'BT /F1 11 Tf 1 0 0 1 50 440 Tm (Therefore, no candidate table regions should be reconstructed by the pipeline.) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(0);
  });

  // Test 25: Deterministic repeated execution
  it('25. guarantees deterministic output across repeated executions', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 500,
        height: 600,
        ops: [
          'BT /F1 12 Tf 1 0 0 1 50 500 Tm (Rating) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 200 500 Tm (Part Number) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 470 Tm (15 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 470 Tm (EZC100N1015) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 440 Tm (20 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 440 Tm (EZC100N1020) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const run1 = reconstructPageTables(pageGeom!);
    const run2 = reconstructPageTables(pageGeom!);
    const run3 = reconstructPageTables(pageGeom!);

    expect(run1).toEqual(run2);
    expect(run2).toEqual(run3);
  });

  // Test 26: Complete geometry provenance and valid coordinates
  it('26. ensures valid bounding boxes and item provenance accounting for reconstructed tables', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 600,
        ops: [
          'BT /F1 12 Tf 1 0 0 1 50 500 Tm (Amps) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 200 500 Tm (Part Number) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 50 470 Tm (15 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 470 Tm (XT1N015) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;

    // Bounding box coordinates must be properly ordered: x1 <= x2 and y1 <= y2
    expect(table.bbox[0]).toBeLessThan(table.bbox[2]);
    expect(table.bbox[1]).toBeLessThan(table.bbox[3]);
    expect(table.top).toBeLessThan(table.bottom);

    // Each row bbox must be valid
    for (const row of table.rows) {
      expect(row.bbox[0]).toBeLessThan(row.bbox[2]);
      expect(row.bbox[1]).toBeLessThan(row.bbox[3]);
      expect(row.top).toBeLessThan(row.bottom);

      for (const cell of row.cells) {
        expect(cell.bbox[0]).toBeLessThanOrEqual(cell.bbox[2]);
        expect(cell.bbox[1]).toBeLessThanOrEqual(cell.bbox[3]);
        // All item indices in cell must exist in page items
        for (const idx of cell.itemIndices) {
          expect(pageGeom!.items[idx]).toBeDefined();
        }
      }
    }
  });

  // Test 27: Phantom empty row removal (Step 1)
  it('27. eliminates phantom empty rows created by margin items outside column boundaries', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 600,
        ops: [
          // Header
          'BT /F1 12 Tf 1 0 0 1 120 500 Tm (Rating) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 250 500 Tm (Part Number) Tj ET',
          // Data row 1
          'BT /F1 10 Tf 1 0 0 1 120 470 Tm (15 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 470 Tm (XT1N15) Tj ET',
          // Sidebar note at X=30 pt on its own baseline Y=455 (outside columns)
          'BT /F1 8 Tf 1 0 0 1 30 455 Tm (Note: sidebar) Tj ET',
          // Data row 2
          'BT /F1 10 Tf 1 0 0 1 120 440 Tm (20 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 440 Tm (XT1N20) Tj ET',
          // Data row 3
          'BT /F1 10 Tf 1 0 0 1 120 410 Tm (25 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 410 Tm (XT1N25) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;

    // Exactly 4 rows: 1 header + 3 data rows (NO phantom row for the note at Y=455)
    expect(table.rows).toHaveLength(4);
    for (const row of table.rows) {
      const hasAnyText = row.cells.some((c) => c.text.length > 0);
      expect(hasAnyText).toBe(true);
    }
    // Indices must be contiguous 0, 1, 2, 3
    expect(table.rows.map((r) => r.rowIndex)).toEqual([0, 1, 2, 3]);
  });

  // Test 28: Preserves legitimate sparse rows (Step 1)
  it('28. preserves legitimate sparse rows where only a single column is populated', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 600,
        ops: [
          'BT /F1 12 Tf 1 0 0 1 100 500 Tm (Rating) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 250 500 Tm (Code 1P) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 400 500 Tm (Code 2P) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 100 470 Tm (15 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 470 Tm (EZC15-1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 400 470 Tm (EZC15-2) Tj ET',
          // Sparse row: only 1P column is available, 2P is absent
          'BT /F1 10 Tf 1 0 0 1 100 440 Tm (20 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 440 Tm (EZC20-1) Tj ET',
          // Very sparse row: only Rating column populated
          'BT /F1 10 Tf 1 0 0 1 100 410 Tm (Special 30 A) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.rows).toHaveLength(4);
    expect(table.rows[3]!.cells[0]!.text).toBe('Special 30 A');
    expect(table.rows[3]!.cells[1]!.text).toBe('');
    expect(table.rows[3]!.cells[2]!.text).toBe('');
  });

  // Test 29: Preserves rows with empty-cell tokens like '-' or '0' (Step 1)
  it('29. preserves rows containing placeholder tokens such as "-" or "0"', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 600,
        ops: [
          'BT /F1 12 Tf 1 0 0 1 100 500 Tm (Rating) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 250 500 Tm (Code 3P) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 400 500 Tm (Code 4P) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 100 470 Tm (15 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 470 Tm (XT1-3P) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 400 470 Tm (-) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 100 440 Tm (20 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 440 Tm (0) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 400 440 Tm (XT1-4P) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.rows).toHaveLength(3);
    expect(table.rows[1]!.cells[2]!.text).toBe('-');
    expect(table.rows[2]!.cells[1]!.text).toBe('0');
  });

  // Test 30: Sequential row indexing (Step 1)
  it('30. guarantees contiguous 0-based row indexing after empty row removal', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 600,
        ops: [
          'BT /F1 12 Tf 1 0 0 1 100 500 Tm (Col A) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 250 500 Tm (Col B) Tj ET',
          // Sidebar items (low occupancy outside columns)
          'BT /F1 8 Tf 1 0 0 1 20 480 Tm (Sidebar item 1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 100 460 Tm (Val 1A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 460 Tm (Val 1B) Tj ET',
          'BT /F1 8 Tf 1 0 0 1 20 440 Tm (Sidebar item 2) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 100 420 Tm (Val 2A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 420 Tm (Val 2B) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 100 390 Tm (Val 3A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 390 Tm (Val 3B) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 100 360 Tm (Val 4A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 360 Tm (Val 4B) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 100 330 Tm (Val 5A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 330 Tm (Val 5B) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    // 1 header + 5 data rows = 6 rows (the 2 sidebar rows were dropped)
    expect(table.rows).toHaveLength(6);
    table.rows.forEach((r, idx) => {
      expect(r.rowIndex).toBe(idx);
    });
  });

  // Test 31: Baseline jitter complementary row merge (Step 2)
  it('31. merges complementary row fragments caused by baseline jitter within tolerance', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 600,
        ops: [
          'BT /F1 12 Tf 1 0 0 1 100 500 Tm (Rating) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 220 500 Tm (Code 1) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 350 500 Tm (Code 2) Tj ET',
          // Normal row 1
          'BT /F1 10 Tf 1 0 0 1 100 470 Tm (20) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 220 470 Tm (XT2N-20) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 350 470 Tm (XT2S-20) Tj ET',
          // Jitter row: Rating is at Y=443.66 pt, Part numbers are at Y=440.00 pt (delta = 3.66 pt <= 5.0 pt)
          'BT /F1 10 Tf 1 0 0 1 100 443.66 Tm (30) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 220 440.00 Tm (XT2N-30) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 350 440.00 Tm (XT2S-30) Tj ET',
          // Normal row 3
          'BT /F1 10 Tf 1 0 0 1 100 410 Tm (40) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 220 410 Tm (XT2N-40) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 350 410 Tm (XT2S-40) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    // Header + 3 data rows = 4 rows (the jitter row must be cleanly merged into 1 row)
    expect(table.rows).toHaveLength(4);

    const mergedRow = table.rows[2]!;
    expect(mergedRow.cells[0]!.text).toBe('30');
    expect(mergedRow.cells[1]!.text).toBe('XT2N-30');
    expect(mergedRow.cells[2]!.text).toBe('XT2S-30');
    expect(mergedRow.rowIndex).toBe(2);
  });

  // Test 32: Collision prevention (Step 2)
  it('32. strictly prevents merging rows when column collision occurs', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 600,
        ops: [
          'BT /F1 12 Tf 1 0 0 1 100 475 Tm (Rating) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 250 475 Tm (Part Number) Tj ET',
          // Row A at Y=452
          'BT /F1 10 Tf 1 0 0 1 100 452 Tm (30 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 452 Tm (PART-A) Tj ET',
          // Row B at Y=448 (delta = 4 pt <= 5 pt, but both Col 0 and Col 1 have text -> collision!)
          'BT /F1 10 Tf 1 0 0 1 100 448 Tm (32 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 448 Tm (PART-B) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    // Must remain 2 separate data rows due to collision
    expect(table.rows).toHaveLength(3);
    expect(table.rows[1]!.cells[0]!.text).toBe('30 A');
    expect(table.rows[2]!.cells[0]!.text).toBe('32 A');
  });

  // Test 33: Delta threshold enforcement (Step 2)
  it('33. prevents merging complementary rows when baseline delta exceeds threshold', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 600,
        ops: [
          'BT /F1 12 Tf 1 0 0 1 100 500 Tm (Rating) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 250 500 Tm (Part Number) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 100 460 Tm (15 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 460 Tm (XT1-15) Tj ET',
          // Complementary but delta is 7 pt (> 5.0 pt threshold)
          'BT /F1 10 Tf 1 0 0 1 100 427 Tm (20 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 420 Tm (XT1-20) Tj ET',
          // Another row
          'BT /F1 10 Tf 1 0 0 1 100 380 Tm (25 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 380 Tm (XT1-25) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    // Delta 7 pt > 5.0 pt means they remain separate rows
    expect(table.rows).toHaveLength(5);
  });

  // Test 34: Unit test for mergeComplementaryJitterRows (Step 2)
  it('34. tests mergeComplementaryJitterRows unit behavior directly', () => {
    const columns = [
      { index: 0, minX: 100, maxX: 150, boundaryLeft: 80, boundaryRight: 175 },
      { index: 1, minX: 200, maxX: 280, boundaryLeft: 175, boundaryRight: 350 },
    ];

    const row1 = {
      rowIndex: 0,
      bbox: [100, 440, 150, 452] as [number, number, number, number],
      top: 148,
      bottom: 160,
      baselineY: 443.66,
      cells: [
        { columnIndex: 0, text: '30', bbox: [100, 440, 150, 452] as [number, number, number, number], top: 148, bottom: 160, itemIndices: [0], fontSize: 10, colSpan: 1 },
        { columnIndex: 1, text: '', bbox: [200, 440, 280, 452] as [number, number, number, number], top: 148, bottom: 160, itemIndices: [], fontSize: 0, colSpan: 1 },
      ],
      isHeaderCandidate: false,
      headerConfidence: 0,
    };

    const row2 = {
      rowIndex: 1,
      bbox: [200, 436.5, 280, 448.5] as [number, number, number, number],
      top: 151.5,
      bottom: 163.5,
      baselineY: 440.0,
      cells: [
        { columnIndex: 0, text: '', bbox: [100, 436.5, 150, 448.5] as [number, number, number, number], top: 151.5, bottom: 163.5, itemIndices: [], fontSize: 0, colSpan: 1 },
        { columnIndex: 1, text: 'XT2N', bbox: [200, 436.5, 280, 448.5] as [number, number, number, number], top: 151.5, bottom: 163.5, itemIndices: [1], fontSize: 10, colSpan: 1 },
      ],
      isHeaderCandidate: false,
      headerConfidence: 0,
    };

    const merged = mergeComplementaryJitterRows([row1, row2], columns);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.cells[0]!.text).toBe('30');
    expect(merged[0]!.cells[1]!.text).toBe('XT2N');
    expect(merged[0]!.bbox[0]).toBe(100);
    expect(merged[0]!.bbox[2]).toBe(280);
    expect(merged[0]!.rowIndex).toBe(0);
  });

  // Test 35: Sidebar filtering with bridging headers (Step 3)
  it('35. filters sidebar margin anchors when wide headers bridge gutters', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 700,
        ops: [
          // Wide header starting in sidebar area (X=36 pt) and bridging across to X=210 pt
          'BT /F1 12 Tf 1 0 0 1 36 600 Tm (Ordering codes for Tmax XT4) Tj ET',
          // Low-occupancy sidebar items at X=36 pt (2 items)
          'BT /F1 8 Tf 1 0 0 1 36 550 Tm (Sidebar A) Tj ET',
          'BT /F1 8 Tf 1 0 0 1 36 490 Tm (Sidebar B) Tj ET',
          // Table column 1 at X=120 pt, column 2 at X=250 pt, column 3 at X=400 pt (8 rows)
          'BT /F1 12 Tf 1 0 0 1 120 570 Tm (Rating) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 250 570 Tm (Type 3P) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 400 570 Tm (Type 4P) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 120 550 Tm (10 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 550 Tm (XT4N-10) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 400 550 Tm (XT4S-10) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 120 520 Tm (20 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 520 Tm (XT4N-20) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 400 520 Tm (XT4S-20) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 120 490 Tm (30 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 490 Tm (XT4N-30) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 400 490 Tm (XT4S-30) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 120 460 Tm (40 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 460 Tm (XT4N-40) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 400 460 Tm (XT4S-40) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 120 430 Tm (50 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 430 Tm (XT4N-50) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 400 430 Tm (XT4S-50) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 120 400 Tm (60 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 400 Tm (XT4N-60) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 400 400 Tm (XT4S-60) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 120 370 Tm (70 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 370 Tm (XT4N-70) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 400 370 Tm (XT4S-70) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    // Detected columns must start at Table Column 1 (~120 pt), NOT at the sidebar (36 pt)
    expect(table.columns).toHaveLength(3);
    expect(table.columns[0]!.minX).toBeGreaterThanOrEqual(115);
    expect(table.columns[0]!.minX).toBeLessThanOrEqual(125);
  });

  // Test 36: Preserves legitimate wide first column (Step 3)
  it('36. preserves legitimate wide first column with full row occupancy', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 600,
        ops: [
          'BT /F1 12 Tf 1 0 0 1 40 500 Tm (Full Description Header) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 300 500 Tm (Order Code) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 40 470 Tm (Circuit breaker XT1 with thermal release) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 300 470 Tm (1SDA066800R1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 40 440 Tm (Circuit breaker XT2 with electronic trip) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 300 440 Tm (1SDA066801R1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 40 410 Tm (Circuit breaker XT3 with magnetic trip) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 300 410 Tm (1SDA066802R1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 40 380 Tm (Circuit breaker XT4 with selective trip) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 300 380 Tm (1SDA066803R1) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    // Both columns must be preserved, Col 0 at X=40 pt
    expect(table.columns).toHaveLength(2);
    expect(table.columns[0]!.minX).toBeLessThan(50);
  });

  // Test 37: Left banner association (Step 4)
  it('37. associates left-positioned model banners into associatedBanners without corrupting columns', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 600,
        ops: [
          // Banner positioned to the left at X=40 pt (ends around X=192 pt)
          'BT /F1 10 Tf 1 0 0 1 40 500 Tm (EasyPact EZC100/125N 3P 15 kA) Tj ET',
          // Table data columns start at X=240 pt and X=360 pt (gap to banner > 45 pt)
          'BT /F1 12 Tf 1 0 0 1 240 480 Tm (Rating) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 360 480 Tm (3P 3d) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 240 455 Tm (15 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 360 455 Tm (EZC100N3015) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 240 430 Tm (20 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 360 430 Tm (EZC100N3020) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 240 405 Tm (25 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 360 405 Tm (EZC100N3025) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 240 380 Tm (30 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 360 380 Tm (EZC100N3030) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 240 355 Tm (35 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 360 355 Tm (EZC100N3035) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;

    // Columns start cleanly at X=240 pt
    expect(table.columns).toHaveLength(2);
    expect(table.columns[0]!.minX).toBeGreaterThanOrEqual(235);

    // Banner is associated
    expect(table.associatedBanners).toBeDefined();
    expect(table.associatedBanners!.length).toBeGreaterThanOrEqual(1);
    expect(table.associatedBanners![0]!.text).toContain('EasyPact EZC100/125N');

    // No empty row created in table.rows
    for (const row of table.rows) {
      expect(row.cells.some((c) => c.text.length > 0)).toBe(true);
    }
  });

  // Test 38: Unrelated narrative paragraph far away is not associated (Step 4)
  it('38. does not associate distant narrative paragraphs as table banners', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 700,
        ops: [
          // Narrative paragraph far above table (Y=650 pt, gap > 80 pt)
          'BT /F1 10 Tf 1 0 0 1 50 650 Tm (General technical descriptions and standards compliance information.) Tj ET',
          // Table at Y=500 pt down to Y=400 pt
          'BT /F1 12 Tf 1 0 0 1 100 500 Tm (Rating) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 250 500 Tm (Code) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 100 470 Tm (15 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 470 Tm (XT1015) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 100 440 Tm (20 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 250 440 Tm (XT1020) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.associatedBanners).toBeUndefined();
  });

  // Test 39: Source item indices and provenance are correctly preserved (Step 4)
  it('39. preserves item indices and bounding box provenance in associatedBanners', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 600,
        ops: [
          'BT /F1 10 Tf 1 0 0 1 40 500 Tm (Banner Title) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 240 480 Tm (Amps) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 360 480 Tm (Catalog No) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 240 455 Tm (10 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 360 455 Tm (CAT-010) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 240 430 Tm (20 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 360 430 Tm (CAT-020) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 240 405 Tm (30 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 360 405 Tm (CAT-030) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 240 380 Tm (40 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 360 380 Tm (CAT-040) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 240 355 Tm (50 A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 360 355 Tm (CAT-050) Tj ET',
        ],
      },
    ]);

    const [pageGeom] = await readPdfGeometry(pdf);
    const tables = reconstructPageTables(pageGeom!);

    expect(tables).toHaveLength(1);
    const table = tables[0]!;
    expect(table.associatedBanners).toBeDefined();
    expect(table.associatedBanners!).toHaveLength(1);

    const banner = table.associatedBanners![0]!;
    expect(banner.text).toBe('Banner Title');
    expect(banner.bbox[0]).toBeLessThan(banner.bbox[2]);
    expect(banner.bbox[1]).toBeLessThan(banner.bbox[3]);
    expect(banner.itemIndices.length).toBeGreaterThan(0);
    for (const idx of banner.itemIndices) {
      expect(pageGeom!.items[idx]).toBeDefined();
      expect(pageGeom!.items[idx]!.text).toContain('Banner');
    }
  });

  describe('Phase 2.5.0: Horizontal Table Segmentation', () => {
    // Test 40: Two parallel tables sharing the same vertical baselines
    it('40. segments two parallel tables sharing the same vertical baselines into independent tables', async () => {
      const pdf = makeSyntheticPdf([
        {
          width: 600,
          height: 600,
          ops: [
            // Left table: Shunt Trips (X=50..220)
            'BT /F1 12 Tf 1 0 0 1 50 480 Tm (Voltage) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 140 480 Tm (Catalog No) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 50 450 Tm (12 Vdc) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 140 450 Tm (SH-012) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 50 420 Tm (24 Vdc) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 140 420 Tm (SH-024) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 50 390 Tm (48 Vdc) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 140 390 Tm (SH-048) Tj ET',

            // Right table: Undervoltage Releases (X=320..500)
            // Gutter between 220 and 320 is 100 pt
            'BT /F1 12 Tf 1 0 0 1 320 480 Tm (Voltage) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 420 480 Tm (Catalog No) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 320 450 Tm (12 Vdc) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 420 450 Tm (UV-012) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 320 420 Tm (24 Vdc) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 420 420 Tm (UV-024) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 320 390 Tm (48 Vdc) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 420 390 Tm (UV-048) Tj ET',
          ],
        },
      ]);

      const [pageGeom] = await readPdfGeometry(pdf);
      const tables = reconstructPageTables(pageGeom!);

      expect(tables).toHaveLength(2);
      // Reading order: Left table before Right table
      const leftTable = tables[0]!;
      const rightTable = tables[1]!;

      expect(leftTable.tableIndex).toBe(0);
      expect(rightTable.tableIndex).toBe(1);

      expect(leftTable.bbox[2]).toBeLessThanOrEqual(230);
      expect(rightTable.bbox[0]).toBeGreaterThanOrEqual(310);

      // Left table checks
      expect(leftTable.columns).toHaveLength(2);
      expect(leftTable.rows.length).toBeGreaterThanOrEqual(4);
      expect(leftTable.rows[1]!.cells[1]!.text).toBe('SH-012');

      // Right table checks
      expect(rightTable.columns).toHaveLength(2);
      expect(rightTable.rows.length).toBeGreaterThanOrEqual(4);
      expect(rightTable.rows[1]!.cells[1]!.text).toBe('UV-012');
    });

    // Test 41: Unequal left and right table widths
    it('41. segments parallel tables with unequal widths', async () => {
      const pdf = makeSyntheticPdf([
        {
          width: 700,
          height: 600,
          ops: [
            // Left table: narrow 2-col (X=50..180, width 130 pt)
            'BT /F1 12 Tf 1 0 0 1 50 480 Tm (Type) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 120 480 Tm (Catalog No) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 50 450 Tm (Aux 1) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 120 450 Tm (AUX-101) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 50 420 Tm (Aux 2) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 120 420 Tm (AUX-102) Tj ET',

            // Right table: wide 4-col (X=260..600, width 340 pt)
            'BT /F1 12 Tf 1 0 0 1 260 480 Tm (Poles) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 350 480 Tm (Width) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 440 480 Tm (Height) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 530 480 Tm (Depth) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 260 450 Tm (3P) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 350 450 Tm (105 mm) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 440 450 Tm (160 mm) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 530 450 Tm (70 mm) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 260 420 Tm (4P) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 350 420 Tm (140 mm) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 440 420 Tm (160 mm) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 530 420 Tm (70 mm) Tj ET',
          ],
        },
      ]);

      const [pageGeom] = await readPdfGeometry(pdf);
      const tables = reconstructPageTables(pageGeom!);

      expect(tables).toHaveLength(2);
      expect(tables[0]!.columns).toHaveLength(2);
      expect(tables[1]!.columns).toHaveLength(4);
    });

    // Test 42: Three horizontal partitions
    it('42. supports three horizontal table partitions on the same row band', async () => {
      const pdf = makeSyntheticPdf([
        {
          width: 800,
          height: 600,
          ops: [
            // Table 1: Left (X=40..160)
            'BT /F1 12 Tf 1 0 0 1 40 480 Tm (Rating) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 100 480 Tm (Cat A) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 40 450 Tm (10 A) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 100 450 Tm (CA-01) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 40 420 Tm (20 A) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 100 420 Tm (CA-02) Tj ET',

            // Table 2: Center (X=240..360)
            'BT /F1 12 Tf 1 0 0 1 240 480 Tm (Rating) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 300 480 Tm (Cat B) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 240 450 Tm (10 A) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 300 450 Tm (CB-01) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 240 420 Tm (20 A) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 300 420 Tm (CB-02) Tj ET',

            // Table 3: Right (X=440..560)
            'BT /F1 12 Tf 1 0 0 1 440 480 Tm (Rating) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 500 480 Tm (Cat C) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 440 450 Tm (10 A) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 500 450 Tm (CC-01) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 440 420 Tm (20 A) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 500 420 Tm (CC-02) Tj ET',
          ],
        },
      ]);

      const [pageGeom] = await readPdfGeometry(pdf);
      const tables = reconstructPageTables(pageGeom!);

      expect(tables).toHaveLength(3);
      expect(tables[0]!.bbox[0]).toBeLessThan(tables[1]!.bbox[0]);
      expect(tables[1]!.bbox[0]).toBeLessThan(tables[2]!.bbox[0]);
    });

    // Test 43: A legitimate wide gutter inside one table must NOT split
    it('43. does not split a single table with wide uniform column spacing', async () => {
      const pdf = makeSyntheticPdf([
        {
          width: 600,
          height: 600,
          ops: [
            // Table with Amps (col 0) and 3 breaking capacities (cols 1, 2, 3)
            'BT /F1 12 Tf 1 0 0 1 50 480 Tm (Amps) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 180 480 Tm (25 kA) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 310 480 Tm (35 kA) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 440 480 Tm (65 kA) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 50 450 Tm (15 A) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 180 450 Tm (XT1N015) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 310 450 Tm (XT1S015) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 440 450 Tm (XT1H015) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 50 420 Tm (20 A) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 180 420 Tm (XT1N020) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 310 420 Tm (XT1S020) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 440 420 Tm (XT1H020) Tj ET',
          ],
        },
      ]);

      const [pageGeom] = await readPdfGeometry(pdf);
      const tables = reconstructPageTables(pageGeom!);

      // Single table with uniform pitch must remain 1 table
      expect(tables).toHaveLength(1);
      expect(tables[0]!.columns).toHaveLength(4);
    });

    // Test 44: A single full-width table remains intact
    it('44. preserves single full-width tables intact', async () => {
      const pdf = makeSyntheticPdf([
        {
          width: 600,
          height: 600,
          ops: [
            'BT /F1 12 Tf 1 0 0 1 40 480 Tm (Model) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 160 480 Tm (Current) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 300 480 Tm (Voltage) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 450 480 Tm (Capacity) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 40 450 Tm (EZC100) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 160 450 Tm (100 A) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 300 450 Tm (415 V) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 450 450 Tm (15 kA) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 40 420 Tm (EZC125) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 160 420 Tm (125 A) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 300 420 Tm (415 V) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 450 420 Tm (30 kA) Tj ET',
          ],
        },
      ]);

      const [pageGeom] = await readPdfGeometry(pdf);
      const tables = reconstructPageTables(pageGeom!);

      expect(tables).toHaveLength(1);
      expect(tables[0]!.columns).toHaveLength(4);
    });

    // Test 45: Sparse rows on both sides
    it('45. handles sparse rows on parallel tables without dropping rows', async () => {
      const pdf = makeSyntheticPdf([
        {
          width: 600,
          height: 600,
          ops: [
            // Left table with empty cells
            'BT /F1 12 Tf 1 0 0 1 50 480 Tm (Type) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 150 480 Tm (Catalog No) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 50 450 Tm (Standard) Tj ET',
            // Missing cell in col 1 on row 1
            'BT /F1 10 Tf 1 0 0 1 50 420 Tm (Emergency) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 150 420 Tm (CAT-002) Tj ET',

            // Right table with empty cells
            'BT /F1 12 Tf 1 0 0 1 340 480 Tm (Type) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 440 480 Tm (Catalog No) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 340 450 Tm (Direct) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 440 450 Tm (DIR-001) Tj ET',
            // Missing cell in col 0 on row 2
            'BT /F1 10 Tf 1 0 0 1 440 420 Tm (DIR-002) Tj ET',
          ],
        },
      ]);

      const [pageGeom] = await readPdfGeometry(pdf);
      const tables = reconstructPageTables(pageGeom!);

      expect(tables).toHaveLength(2);
      expect(tables[0]!.rows).toHaveLength(3);
      expect(tables[1]!.rows).toHaveLength(3);
    });

    // Test 46: A spanning heading above both partitions
    it('46. preserves and associates spanning headers above both parallel partitions', async () => {
      const pdf = makeSyntheticPdf([
        {
          width: 600,
          height: 600,
          ops: [
            // Wide spanning heading across both partitions
            'BT /F1 14 Tf 1 0 0 1 60 520 Tm (Tripping Accessories Overview Frame 1) Tj ET',

            // Left table (X=50..220)
            'BT /F1 12 Tf 1 0 0 1 50 480 Tm (Voltage) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 140 480 Tm (Catalog No) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 50 450 Tm (12 Vdc) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 140 450 Tm (SH-012) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 50 420 Tm (24 Vdc) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 140 420 Tm (SH-024) Tj ET',

            // Right table (X=320..500)
            'BT /F1 12 Tf 1 0 0 1 320 480 Tm (Voltage) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 420 480 Tm (Catalog No) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 320 450 Tm (12 Vdc) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 420 450 Tm (UV-012) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 320 420 Tm (24 Vdc) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 420 420 Tm (UV-024) Tj ET',
          ],
        },
      ]);

      const [pageGeom] = await readPdfGeometry(pdf);
      const tables = reconstructPageTables(pageGeom!);

      expect(tables).toHaveLength(2);
      expect(tables[0]!.associatedBanners).toBeDefined();
      expect(tables[0]!.associatedBanners![0]!.text).toContain('Tripping Accessories');
      expect(tables[1]!.associatedBanners).toBeDefined();
      expect(tables[1]!.associatedBanners![0]!.text).toContain('Tripping Accessories');
    });

    // Test 47: A spanning heading above only one partition
    it('47. retains partition-specific spanning subheaders within that partition', async () => {
      const pdf = makeSyntheticPdf([
        {
          width: 600,
          height: 600,
          ops: [
            // Left sub-heading spanning over left table only (X=50..220)
            'BT /F1 12 Tf 1 0 0 1 50 495 Tm (Shunt Trips for Frame 1) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 50 470 Tm (Voltage) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 140 470 Tm (Catalog No) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 50 440 Tm (12 V) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 140 440 Tm (SH-01) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 50 410 Tm (24 V) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 140 410 Tm (SH-02) Tj ET',

            // Right sub-heading spanning over right table only (X=320..500)
            'BT /F1 12 Tf 1 0 0 1 320 495 Tm (Undervoltage Releases Frame 1) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 320 470 Tm (Voltage) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 420 470 Tm (Catalog No) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 320 440 Tm (12 V) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 420 440 Tm (UV-01) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 320 410 Tm (24 V) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 420 410 Tm (UV-02) Tj ET',
          ],
        },
      ]);

      const [pageGeom] = await readPdfGeometry(pdf);
      const tables = reconstructPageTables(pageGeom!);

      expect(tables).toHaveLength(2);
      expect(tables[0]!.rows[0]!.cells[0]!.text).toContain('Shunt Trips');
      expect(tables[1]!.rows[0]!.cells[0]!.text).toContain('Undervoltage Releases');
    });

    // Test 48: False candidate gutter created by illustrations
    it('48. does not create a table partition from an isolated illustration callout', async () => {
      const pdf = makeSyntheticPdf([
        {
          width: 600,
          height: 600,
          ops: [
            // Left side: Single-line illustration callout (X=50..120)
            'BT /F1 8 Tf 1 0 0 1 50 460 Tm (Figure 1: Breaker) Tj ET',

            // Right side: Genuine 2-column table (X=260..480)
            'BT /F1 12 Tf 1 0 0 1 260 480 Tm (Rating) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 380 480 Tm (Catalog No) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 260 450 Tm (15 A) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 380 450 Tm (EZC-15) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 260 420 Tm (20 A) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 380 420 Tm (EZC-20) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 260 390 Tm (30 A) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 380 390 Tm (EZC-30) Tj ET',
          ],
        },
      ]);

      const [pageGeom] = await readPdfGeometry(pdf);
      const tables = reconstructPageTables(pageGeom!);

      // Only the genuine table must be extracted; illustration is not a second table
      expect(tables).toHaveLength(1);
      expect(tables[0]!.bbox[0]).toBeGreaterThanOrEqual(200);
    });

    // Test 49: Narrative text beside a genuine table
    it('49. does not split narrative text beside a table into a separate table', async () => {
      const pdf = makeSyntheticPdf([
        {
          width: 700,
          height: 600,
          ops: [
            // Left side: Narrative paragraph sentences
            'BT /F1 10 Tf 1 0 0 1 40 480 Tm (Installation must comply with standard regulations.) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 40 450 Tm (Direct connection to copper busbars only.) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 40 420 Tm (Torque specifications are listed in section 8.) Tj ET',

            // Right side: Genuine multi-column table (X=360..580)
            'BT /F1 12 Tf 1 0 0 1 360 480 Tm (Frame) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 470 480 Tm (Part Number) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 360 450 Tm (Frame 1) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 470 450 Tm (PDG1X-01) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 360 420 Tm (Frame 2) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 470 420 Tm (PDG1X-02) Tj ET',
          ],
        },
      ]);

      const [pageGeom] = await readPdfGeometry(pdf);
      const tables = reconstructPageTables(pageGeom!);

      // Narrative on the left is not a table
      expect(tables).toHaveLength(1);
      expect(tables[0]!.columns).toHaveLength(2);
      expect(tables[0]!.rows[1]!.cells[1]!.text).toBe('PDG1X-01');
    });

    // Test 50: Deterministic repeated output
    it('50. produces strictly deterministic output on parallel table structures across repeated runs', async () => {
      const pdf = makeSyntheticPdf([
        {
          width: 600,
          height: 600,
          ops: [
            'BT /F1 12 Tf 1 0 0 1 50 480 Tm (Voltage) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 140 480 Tm (Catalog No) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 50 450 Tm (12 V) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 140 450 Tm (SH-01) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 320 480 Tm (Voltage) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 420 480 Tm (Catalog No) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 320 450 Tm (12 V) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 420 450 Tm (UV-01) Tj ET',
          ],
        },
      ]);

      const [pageGeom] = await readPdfGeometry(pdf);
      const run1 = reconstructPageTables(pageGeom!);
      const run2 = reconstructPageTables(pageGeom!);

      expect(run1).toEqual(run2);
      expect(JSON.stringify(run1)).toBe(JSON.stringify(run2));
    });

    // Test 51: Preservation of item indices and bounding boxes
    it('51. preserves source item indices and bounding box provenance across partitioned tables', async () => {
      const pdf = makeSyntheticPdf([
        {
          width: 600,
          height: 600,
          ops: [
            'BT /F1 12 Tf 1 0 0 1 50 480 Tm (Voltage) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 140 480 Tm (Catalog No) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 50 450 Tm (12 V) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 140 450 Tm (SH-01) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 320 480 Tm (Voltage) Tj ET',
            'BT /F1 12 Tf 1 0 0 1 420 480 Tm (Catalog No) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 320 450 Tm (12 V) Tj ET',
            'BT /F1 10 Tf 1 0 0 1 420 450 Tm (UV-01) Tj ET',
          ],
        },
      ]);

      const [pageGeom] = await readPdfGeometry(pdf);
      const tables = reconstructPageTables(pageGeom!);

      expect(tables).toHaveLength(2);
      const leftTable = tables[0]!;
      const rightTable = tables[1]!;

      // Left table source items must be 0, 1, 2, 3
      expect(leftTable.sourceItemIndices).toEqual([0, 1, 2, 3]);
      // Right table source items must be 4, 5, 6, 7
      expect(rightTable.sourceItemIndices).toEqual([4, 5, 6, 7]);

      // No intersection between source items of disjoint parallel tables
      const leftSet = new Set(leftTable.sourceItemIndices);
      const rightSet = new Set(rightTable.sourceItemIndices);
      for (const idx of leftSet) {
        expect(rightSet.has(idx)).toBe(false);
      }
    });
  });

  describe('Phase 2.15.12.1: Physical-Item Exclusivity & Ownership (assignCells)', () => {
    function makeItem(index: number, text: string, x1: number, y1: number, x2: number, y2: number, fontSize = 7): PdfTextItem {
      return {
        index,
        text,
        x: x1,
        y: y1,
        width: x2 - x1,
        height: y2 - y1,
        bbox: [x1, y1, x2, y2],
        fontSize,
        fontName: 'Helvetica',
        top: 792 - y2,
        bottom: 792 - y1,
        rotation: 0,
        direction: 'ltr',
        hasEol: false,
      };
    }

    function assertNoDuplicateItemsAndNoLoss(
      rawRows: ReturnType<typeof clusterRows>,
      columns: TableColumnBoundary[],
      pageHeight = 792,
    ) {
      const res = assignCells(rawRows, columns, pageHeight);
      const seenAcrossRow: number[] = [];
      for (const row of res.rows) {
        const rowSeen = new Set<number>();
        for (const cell of row.cells) {
          for (const idx of cell.itemIndices) {
            expect(rowSeen.has(idx)).toBe(false);
            rowSeen.add(idx);
            seenAcrossRow.push(idx);
          }
        }
      }
      const unassignedIndices = res.unassigned.map((u) => u.itemIndex);
      const allRawIndices = rawRows.flatMap((r) => r.items.map((it) => it.index));
      const accounted = new Set([...seenAcrossRow, ...unassignedIndices]);
      for (const idx of allRawIndices) {
        expect(accounted.has(idx)).toBe(true);
      }
      return res;
    }

    it('SIE-01-style narrow adjacent sub-column assigns SKU exclusively to owning column', () => {
      const columns: TableColumnBoundary[] = [
        { index: 0, minX: 48.78, maxX: 60.39, boundaryLeft: 38.78, boundaryRight: 80.0 },
        { index: 1, minX: 105.42, maxX: 178.98, boundaryLeft: 80.0, boundaryRight: 169.0 },
        { index: 2, minX: 163.62, maxX: 165.48, boundaryLeft: 134.5, boundaryRight: 212.0 },
        { index: 3, minX: 259.74, maxX: 333.34, boundaryLeft: 212.0, boundaryRight: 374.0 },
      ];
      const items = [
        makeItem(0, '250', 48.78, 370.7, 60.39, 377.66),
        makeItem(1, '3VA6325-6KM31-0AA0', 105.42, 370.7, 178.98, 377.66),
        makeItem(2, '3VA6325-7KM31-0AA0', 259.74, 370.7, 333.34, 377.66),
      ];
      const rawRows = clusterRows(items, 3.5);
      const res = assertNoDuplicateItemsAndNoLoss(rawRows, columns);

      expect(res.rows).toHaveLength(1);
      const row = res.rows[0]!;
      expect(row.cells[1]!.text).toBe('3VA6325-6KM31-0AA0');
      expect(row.cells[1]!.itemIndices).toEqual([1]);
      expect(row.cells[2]!.text).toBe('');
      expect(row.cells[2]!.itemIndices).toEqual([]);
    });

    it('SIE-05/09/10 & LEG-02 & ROC-01-style overlapping boundaries never duplicate physical SKU items', () => {
      const cases = [
        {
          name: 'SIE-05',
          cols: [
            { index: 9, minX: 344.28, maxX: 381.22, boundaryLeft: 335.0, boundaryRight: 400.0 },
            { index: 10, minX: 418.02, maxX: 490.03, boundaryLeft: 400.0, boundaryRight: 460.0 },
            { index: 11, minX: 430.2, maxX: 450.35, boundaryLeft: 424.0, boundaryRight: 500.0 },
          ],
          items: [
            makeItem(0, '225 ... 1500', 344.28, 278.42, 381.22, 285.38),
            makeItem(1, '3VA6115-5JQ31-0AA0', 418.02, 278.42, 490.03, 285.38),
          ],
          expectedOwner: 1,
          expectedItemIdx: 1,
        },
        {
          name: 'ROC-01',
          cols: [
            { index: 0, minX: 457.32, maxX: 501.18, boundaryLeft: 445.0, boundaryRight: 506.0 },
            { index: 1, minX: 470.0, maxX: 501.18, boundaryLeft: 463.0, boundaryRight: 508.0 },
            { index: 2, minX: 512.7, maxX: 556.5, boundaryLeft: 508.0, boundaryRight: 566.5 },
          ],
          items: [
            makeItem(0, '140G-M0K3-D60', 457.32, 154.62, 501.18, 163.62),
            makeItem(1, '140G-M0K4-D60', 512.7, 154.62, 556.5, 163.62),
          ],
          expectedOwner: 0,
          expectedItemIdx: 0,
        },
        {
          name: 'LEG-02',
          cols: [
            { index: 0, minX: 315.5, maxX: 319.4, boundaryLeft: 305.5, boundaryRight: 330.0 },
            { index: 1, minX: 339.69, maxX: 368.97, boundaryLeft: 330.0, boundaryRight: 365.0 },
            { index: 2, minX: 350.0, maxX: 368.97, boundaryLeft: 344.0, boundaryRight: 374.0 },
          ],
          items: [
            makeItem(0, '1', 315.5, 273.1, 319.4, 281.1),
            makeItem(1, '420 382', 339.69, 273.1, 368.97, 281.1),
          ],
          expectedOwner: 1,
          expectedItemIdx: 1,
        },
      ];

      for (const tc of cases) {
        const rawRows = clusterRows(tc.items, 3.5);
        const res = assertNoDuplicateItemsAndNoLoss(rawRows, tc.cols);
        const ownerCell = res.rows[0]!.cells[tc.expectedOwner]!;
        expect(ownerCell.itemIndices).toEqual([tc.expectedItemIdx]);
        const allOtherCells = res.rows[0]!.cells.filter((_, i) => i !== tc.expectedOwner);
        for (const c of allOtherCells) {
          expect(c.itemIndices).not.toContain(tc.expectedItemIdx);
        }
      }
    });

    it('handles equal-overlap boundary ambiguity deterministically with explicit warning and no duplication', () => {
      const columns: TableColumnBoundary[] = [
        { index: 0, minX: 50, maxX: 90, boundaryLeft: 40, boundaryRight: 100 },
        { index: 1, minX: 110, maxX: 150, boundaryLeft: 100, boundaryRight: 160 },
      ];
      // Centered exactly at x = 100 (overlap 20 pt in col 0, 20 pt in col 1)
      const items = [makeItem(0, 'BOUNDARY-TOKEN', 80, 200, 120, 210)];
      const rawRows = clusterRows(items, 3.5);
      const res = assertNoDuplicateItemsAndNoLoss(rawRows, columns);

      expect(res.rows[0]!.cells[0]!.itemIndices).toEqual([0]);
      expect(res.rows[0]!.cells[1]!.itemIndices).toEqual([]);
      expect(res.warnings?.some((w) => w.includes('Ambiguous column ownership'))).toBe(true);
    });

    it('preserves wide spanning headers on single leftmost owning cell with colSpan and downstream propagation', () => {
      const columns: TableColumnBoundary[] = [
        { index: 0, minX: 50, maxX: 90, boundaryLeft: 40, boundaryRight: 100 },
        { index: 1, minX: 110, maxX: 150, boundaryLeft: 100, boundaryRight: 160 },
        { index: 2, minX: 170, maxX: 210, boundaryLeft: 160, boundaryRight: 220 },
      ];
      const items = [
        makeItem(0, 'Rated Current', 45, 300, 95, 310),
        makeItem(1, 'U.S. Ordering Code', 110, 300, 210, 310),
        makeItem(2, '100', 55, 280, 75, 290),
        makeItem(3, 'SKU-A', 115, 280, 145, 290),
        makeItem(4, 'SKU-B', 175, 280, 205, 290),
      ];
      const rawRows = clusterRows(items, 3.5);
      const res = assertNoDuplicateItemsAndNoLoss(rawRows, columns, 400);

      // Header row: 'U.S. Ordering Code' owned solely by col 1 with colSpan = 2
      const headerRow = res.rows[0]!;
      expect(headerRow.cells[1]!.text).toBe('U.S. Ordering Code');
      expect(headerRow.cells[1]!.itemIndices).toEqual([1]);
      expect(headerRow.cells[1]!.colSpan).toBe(2);
      expect(headerRow.cells[2]!.text).toBe('');
      expect(headerRow.cells[2]!.itemIndices).toEqual([]);

      // Verify downstream classifier propagates spanning header to both col 1 and col 2
      headerRow.isHeaderCandidate = true;
      headerRow.headerConfidence = 1;
      const tableRegion = {
        page: 1,
        tableIndex: 0,
        bbox: [45, 280, 210, 310] as [number, number, number, number],
        top: 90,
        bottom: 120,
        columns,
        rows: res.rows,
        headerRowIndices: [0],
        dataRowIndices: [1],
        sourceItemIndices: [0, 1, 2, 3, 4],
        unassignedItems: res.unassigned,
        confidence: 1,
        warnings: [],
      };
      const colClass = classifyTableColumns(tableRegion);
      expect(colClass.columns[1]!.headerText).toContain('U.S. Ordering Code');
      expect(colClass.columns[2]!.headerText).toContain('U.S. Ordering Code');

      // Verify downstream adaptTableRegionToOrchestratorInput behavior when colSpan === 1 vs > 1
      const seg = segmentTableRows(tableRegion, colClass);
      const { input } = adaptTableRegionToOrchestratorInput(tableRegion, colClass, seg);
      expect(input.rows[1]!.cells[1]!.cellId).toBe('P1-T0-R1-C1-I3');
      expect(input.rows[0]!.cells[1]!.cellId).toBeUndefined(); // spanning header has colSpan=2
    });
  });

  describe('Phase 2.15.13.2: Conditioned Containment Merging & Symmetric Boundaries (detectColumns)', () => {
    function makeItem(index: number, text: string, x1: number, y1: number, x2: number, y2: number, fontSize = 7): PdfTextItem {
      return {
        index,
        text,
        x: x1,
        y: y1,
        width: x2 - x1,
        height: y2 - y1,
        bbox: [x1, y1, x2, y2],
        fontSize,
        fontName: 'Helvetica',
        top: 792 - y2,
        bottom: 792 - y1,
        rotation: 0,
        direction: 'ltr',
        hasEol: false,
      };
    }

    function assertSymmetricNonOverlapping(cols: TableColumnBoundary[]) {
      expect(cols.length).toBeGreaterThan(0);
      for (let i = 0; i < cols.length; i++) {
        const c = cols[i]!;
        expect(Number.isFinite(c.boundaryLeft)).toBe(true);
        expect(Number.isFinite(c.boundaryRight)).toBe(true);
        expect(c.boundaryRight - c.boundaryLeft).toBeGreaterThan(0);
        if (i < cols.length - 1) {
          expect(c.boundaryRight).toBe(cols[i + 1]!.boundaryLeft);
        }
      }
    }

    it('merges genuine nested header/icon anchors (SIE-01/05/09/10, ROC-01/05, LEG-02, SCH-01) and restores colSpan=1 & cellId', () => {
      // SIE-01-style: centered (H) at x=[163.62, 165.48] nested inside left-aligned SKU col [105.42, 178.98]
      const sie01Items = [
        makeItem(0, '(H)', 163.62, 420, 165.48, 427),
        makeItem(1, 'Rated', 48.78, 405, 70.0, 412),
        makeItem(2, 'Article No.', 105.42, 405, 145.0, 412),
        makeItem(3, 'Article No. C', 259.74, 405, 310.0, 412),
        makeItem(4, '250', 48.78, 370.7, 60.39, 377.66),
        makeItem(5, '3VA6325-6KM31-0AA0', 105.42, 370.7, 178.98, 377.66),
        makeItem(6, '3VA6325-7KM31-0AA0', 259.74, 370.7, 333.34, 377.66),
        makeItem(7, '400', 48.78, 363.0, 60.39, 370.0),
        makeItem(8, '3VA6340-6KM31-0AA0', 105.42, 363.0, 178.98, 370.0),
        makeItem(9, '3VA6340-7KM31-0AA0', 259.74, 363.0, 333.34, 370.0),
      ];
      const pageGeom: PdfPageGeometry = { page: 51, width: 612, height: 792, rotation: 0, items: sie01Items };
      const tables = reconstructPageTables(pageGeom);
      expect(tables).toHaveLength(1);
      const t = tables[0]!;
      assertSymmetricNonOverlapping(t.columns);
      expect(t.columns).toHaveLength(3); // 3 semantic columns, NOT 4 with nested 1.86 pt col!

      const colClass = classifyTableColumns(t);
      const seg = segmentTableRows(t, colClass);
      const { input } = adaptTableRegionToOrchestratorInput(t, colClass, seg);
      const dataRow = input.rows.find((r) => r.rawText.includes('3VA6325-6KM31-0AA0'))!;
      const skuCell = dataRow.cells.find((c) => c.text === '3VA6325-6KM31-0AA0')!;
      expect(skuCell.colSpan).toBe(1);
      expect(skuCell.cellId).toBeDefined();

      // ROC-01/ROC-05/LEG-02-style centered '3 Poles' / '4P' inside SKU body span
      const roc01Cols = detectColumns([
        makeItem(0, '3 Poles', 468.96, 200, 489.52, 209),
        makeItem(1, 'In', 68.7, 180, 78.4, 189),
        makeItem(2, '600', 68.7, 154.62, 78.4, 163.62),
        makeItem(3, '140G-M0K3-D60', 457.32, 154.62, 501.18, 163.62),
        makeItem(4, '400', 68.7, 140.62, 78.4, 149.62),
        makeItem(5, '140G-M0K3-D40', 457.32, 140.62, 501.18, 149.62),
      ]);
      assertSymmetricNonOverlapping(roc01Cols);
      expect(roc01Cols).toHaveLength(2);
    });

    it('preserves legitimate nested body sub-columns, sparse columns, and wide-header tables', () => {
      // Case 2 & 3: Sparse body column + legitimate detail sub-columns (no false merge)
      const sparseCols = detectColumns([
        makeItem(0, 'Type', 50, 300, 160, 310), // wide header
        makeItem(1, 'Frame A', 50, 280, 90, 290),
        makeItem(2, 'Frame B', 50, 260, 90, 270),
        makeItem(3, '125', 120, 240, 145, 250), // sparse body value on row where col 0 is empty
        makeItem(4, '250', 120, 220, 145, 230),
      ]);
      assertSymmetricNonOverlapping(sparseCols);
      expect(sparseCols).toHaveLength(2);

      // Case 4: Wide spanning header at col 0 (SIE-05/LEG-02 style) must NOT absorb cols 1..2
      const wideHeaderCols = detectColumns([
        makeItem(0, 'MCCBs with electronic earth leakage module fixed', 28.3, 320, 328.7, 330),
        makeItem(1, 'Pack', 38.5, 300, 52.2, 308),
        makeItem(2, 'Cat.Nos', 67.4, 300, 100.0, 308),
        makeItem(3, 'In', 136.1, 300, 149.6, 308),
        makeItem(4, '1', 38.5, 280, 44.0, 288),
        makeItem(5, '420 635', 67.4, 280, 98.0, 288),
        makeItem(6, '40', 136.1, 280, 148.0, 288),
        makeItem(7, '1', 38.5, 265, 44.0, 273),
        makeItem(8, '420 645', 67.4, 265, 98.0, 273),
        makeItem(9, '63', 136.1, 265, 148.0, 273),
      ]);
      assertSymmetricNonOverlapping(wideHeaderCols);
      expect(wideHeaderCols).toHaveLength(3);
    });

    it('preserves legitimate narrow control columns (SIE-07, ABB-04, ABB-09, SIE-03/06) and multi-SKU rows', () => {
      // SIE-07: narrow '--' and '✓' columns (4.66 - 5.25 pt) with disjoint x-gutters
      const sie07Cols = detectColumns([
        makeItem(0, 'Version', 136.4, 240, 207.8, 248),
        makeItem(1, '3VA5', 307.56, 240, 312.22, 248),
        makeItem(2, '3VA5-2', 330.72, 240, 335.38, 248),
        makeItem(3, '3VA6', 353.88, 240, 359.13, 248),
        makeItem(4, 'Article', 389.76, 240, 442.82, 248),
        makeItem(5, 'Front bus', 136.4, 220, 200.0, 228),
        makeItem(6, '--', 307.56, 220, 312.22, 228),
        makeItem(7, '--', 330.72, 220, 335.38, 228),
        makeItem(8, '✓', 353.88, 220, 359.13, 228),
        makeItem(9, '3VA9473-0QC00', 389.76, 220, 442.82, 228),
        makeItem(10, 'Front bus 2', 136.4, 200, 200.0, 208),
        makeItem(11, '--', 307.56, 200, 312.22, 208),
        makeItem(12, '✓', 330.72, 200, 335.38, 208),
        makeItem(13, '--', 353.88, 200, 359.13, 208),
        makeItem(14, '3VA9474-0QC00', 389.76, 200, 442.82, 208),
      ]);
      assertSymmetricNonOverlapping(sie07Cols);
      expect(sie07Cols).toHaveLength(5);

      // SIE-03/06: narrow 'N' column (9.29 pt)
      const sie03Cols = detectColumns([
        makeItem(0, 'Article No.', 51.6, 400, 121.7, 408),
        makeItem(1, 'Page', 153.7, 400, 170.2, 408),
        makeItem(2, 'ECCN', 207.5, 400, 228.9, 408),
        makeItem(3, 'AL', 259.3, 400, 268.6, 408),
        makeItem(4, '3VA6110-7HN41-0AA0', 51.6, 380, 122.9, 387),
        makeItem(5, '3/11', 153.7, 380, 167.3, 387),
        makeItem(6, 'EAR99', 207.5, 380, 228.9, 387),
        makeItem(7, 'N', 259.3, 380, 264.3, 387),
      ]);
      assertSymmetricNonOverlapping(sie03Cols);
      expect(sie03Cols).toHaveLength(4);
    });

    it('handles uneven spacing, equal/very close anchors, and identical-bbox distinct-index items safely', () => {
      // Equal & very close anchors (< 12 pt) merge cleanly and yield symmetric positive-width boundaries
      const closeCols = detectColumns([
        makeItem(0, 'A', 50, 300, 70, 310),
        makeItem(1, 'B', 54, 280, 74, 290), // within 7 pt of A
        makeItem(2, 'C', 180, 300, 220, 310), // uneven wide gap
        makeItem(3, 'D', 180, 280, 220, 290),
        makeItem(4, 'E', 240, 300, 250, 310), // tight gap
        makeItem(5, 'F', 240, 280, 250, 290),
      ]);
      assertSymmetricNonOverlapping(closeCols);
      expect(closeCols).toHaveLength(3);

      // Identical bbox with distinct indices preserved
      const dupBoxItems = [
        makeItem(0, 'H1', 50, 300, 80, 310),
        makeItem(1, 'H2', 120, 300, 150, 310),
        makeItem(2, 'X', 50, 280, 70, 290),
        makeItem(3, 'Y', 50, 280, 70, 290),
        makeItem(4, 'Z', 120, 280, 140, 290),
      ];
      const dupCols = detectColumns(dupBoxItems);
      assertSymmetricNonOverlapping(dupCols);
      const rows = clusterRows(dupBoxItems, 3.5);
      const assigned = assignCells(rows, dupCols, 792);
      expect(assigned.rows[1]!.cells[0]!.itemIndices).toEqual([2, 3]);
    });
  });

  describe('Phase 2.15.14.1: Targeted Geometry Regression Tests (Synthetic Fixtures)', () => {
    function makeItem14(index: number, text: string, x1: number, y1: number, x2: number, y2: number, fontSize = 7): PdfTextItem {
      return {
        index,
        text,
        x: x1,
        y: y1,
        width: x2 - x1,
        height: y2 - y1,
        bbox: [x1, y1, x2, y2],
        fontSize,
        fontName: 'Helvetica',
        top: 792 - y2,
        bottom: 792 - y1,
        rotation: 0,
        direction: 'ltr',
        hasEol: false,
      };
    }

    function assertCleanGeometryAndOwnership(items: PdfTextItem[], page = 1) {
      const pageGeom: PdfPageGeometry = { page, width: 612, height: 792, rotation: 0, items };
      const tables = reconstructPageTables(pageGeom);
      expect(tables.length).toBeGreaterThanOrEqual(1);
      const t = tables[0]!;
      for (let i = 0; i < t.columns.length; i++) {
        const c = t.columns[i]!;
        expect(Number.isFinite(c.boundaryLeft)).toBe(true);
        expect(Number.isFinite(c.boundaryRight)).toBe(true);
        expect(c.boundaryRight - c.boundaryLeft).toBeGreaterThan(0);
        if (i < t.columns.length - 1) {
          expect(c.boundaryRight).toBe(t.columns[i + 1]!.boundaryLeft);
        }
      }
      const seenInTable = new Set<number>();
      for (const row of t.rows) {
        const rowSeen = new Set<number>();
        for (const cell of row.cells) {
          for (const idx of cell.itemIndices) {
            expect(rowSeen.has(idx)).toBe(false);
            rowSeen.add(idx);
            seenInTable.add(idx);
          }
        }
      }
      const unassignedSet = new Set(t.unassignedItems.map((u) => u.itemIndex));
      for (const idx of t.sourceItemIndices) {
        expect(seenInTable.has(idx) || unassignedSet.has(idx)).toBe(true);
      }
      return t;
    }

    it('1. Boundary edge cases: exact 12 pt separation and currTypMax >= next.anchorX clamping', () => {
      // Exactly 12.0 pt anchor separation (50.0 vs 62.0) with > 6.0 pt item gap -> not merged (< 12.0 is false)
      const cols12 = detectColumns([
        makeItem14(0, 'A', 50, 300, 55, 310),
        makeItem14(1, 'B', 62, 300, 67, 310),
        makeItem14(2, '1', 50, 280, 55, 290),
        makeItem14(3, '2', 62, 280, 67, 290),
      ]);
      expect(cols12).toHaveLength(2);
      expect(cols12[0]!.boundaryRight).toBe(cols12[1]!.boundaryLeft);
      expect(cols12[0]!.boundaryRight).toBeGreaterThan(50);
      expect(cols12[0]!.boundaryRight).toBeLessThan(62);

      // currTypMax >= next.anchorX midpoint fallback (col 0 items extend to 68, col 1 anchor at 65)
      const overlapCols = detectColumns([
        makeItem14(0, 'H0', 50, 300, 68, 310),
        makeItem14(1, 'H1', 65, 300, 75, 310),
        makeItem14(2, 'D0', 50, 280, 68, 290),
        makeItem14(3, 'D1', 65, 280, 75, 290),
      ]);
      expect(overlapCols).toHaveLength(2);
      expect(overlapCols[0]!.boundaryRight).toBe(overlapCols[1]!.boundaryLeft);
      expect(overlapCols[0]!.boundaryRight).toBe(57.5);
    });

    it('2. Body-classification edge cases: digit-less first data row, mixed rows, and legitimate nested sub-columns', () => {
      // Digit-less first data row + multi-item digit-less rows above numeric row
      const digitlessCols = detectColumns([
        makeItem14(0, 'Type', 50, 320, 80, 330),
        makeItem14(1, 'Mode', 110, 320, 140, 330),
        makeItem14(2, 'Class', 170, 320, 200, 330),
        makeItem14(3, 'Motor', 50, 300, 85, 310),
        makeItem14(4, 'Manual', 110, 300, 145, 310),
        makeItem14(5, 'Standard', 170, 300, 205, 310),
        makeItem14(6, 'Breaker', 50, 280, 85, 290),
        makeItem14(7, '250', 110, 280, 130, 290),
        makeItem14(8, 'SKU-1', 170, 280, 205, 290),
      ]);
      expect(digitlessCols).toHaveLength(3);

      // Legitimate nested sub-columns with body data on separate rows (not header-only)
      const nestedBodyCols = detectColumns([
        makeItem14(0, 'Group', 50, 300, 160, 310),
        makeItem14(1, 'Main A', 50, 280, 90, 290),
        makeItem14(2, 'Main B', 50, 260, 90, 270),
        makeItem14(3, '100', 120, 240, 145, 250),
        makeItem14(4, '200', 120, 220, 145, 230),
      ]);
      expect(nestedBodyCols).toHaveLength(2);
    });

    it('3. Single-item sparse row nested inside another column span (documents rowCnt === 1 heuristic)', () => {
      // Col 1 only appears on a single-item sparse row (rowCnt === 1) inside Col 0's body span [50, 160]
      const cols = detectColumns([
        makeItem14(0, 'Desc', 50, 320, 90, 330),
        makeItem14(1, 'Note', 120, 320, 145, 330),
        makeItem14(2, 'Long-item-1-with-code-100', 50, 300, 160, 310),
        makeItem14(3, 'Long-item-2-with-code-200', 50, 280, 160, 290),
        makeItem14(4, '99', 120, 260, 135, 270), // single-item sparse row (rowCnt === 1)
      ]);
      // Legitimate sparse column (Note = 99) should remain 2 columns rather than merging into Desc
      expect(cols).toHaveLength(2);
    });

    it('4. Synthetic SIE-05, ROC-05, LEG-03, and ABB-09 fixtures: ownership, colSpan=1, and cellId', () => {
      // Synthetic SIE-05-inspired fixture
      const sie05Items = [
        makeItem14(0, '3VA UL Molded Case Circuit Breakers', 49.56, 440, 248.2, 448),
        makeItem14(1, 'In', 208.08, 420, 220.0, 427),
        makeItem14(2, 'Article No.', 430.2, 420, 450.35, 427),
        makeItem14(3, '100', 208.08, 300, 219.7, 307),
        makeItem14(4, '3VA6110-5JQ31-0AA0', 418.02, 300, 490.03, 307),
        makeItem14(5, '150', 208.08, 278.4, 219.7, 285.4),
        makeItem14(6, '3VA6115-5JQ31-0AA0', 418.02, 278.4, 490.03, 285.4),
      ];
      const sie05Table = assertCleanGeometryAndOwnership(sie05Items, 48);
      expect(sie05Table.columns).toHaveLength(2);
      const sie05Class = classifyTableColumns(sie05Table);
      const sie05Seg = segmentTableRows(sie05Table, sie05Class);
      const sie05In = adaptTableRegionToOrchestratorInput(sie05Table, sie05Class, sie05Seg).input;
      const sie05Row = sie05In.rows.find((r) => r.rawText.includes('3VA6115-5JQ31-0AA0'))!;
      const sie05Cell = sie05Row.cells.find((c) => c.text === '3VA6115-5JQ31-0AA0')!;
      expect(sie05Cell.colSpan).toBe(1);
      expect(sie05Cell.cellId).toBeDefined();

      // Synthetic ROC-05-inspired 3-SKU fixture with centered '3 Poles' headers
      const roc05Items = [
        makeItem14(0, '3 Poles', 247.62, 400, 268.4, 408),
        makeItem14(1, '3 Poles', 356.52, 400, 377.44, 408),
        makeItem14(2, '3 Poles', 465.42, 400, 486.34, 408),
        makeItem14(3, 'In', 68.3, 385, 84.0, 393),
        makeItem14(4, 'Cat.1', 236.94, 385, 260.0, 393),
        makeItem14(5, 'Cat.2', 345.84, 385, 370.0, 393),
        makeItem14(6, 'Cat.3', 454.74, 385, 480.0, 393),
        makeItem14(7, '100', 68.3, 350, 84.0, 358),
        makeItem14(8, '140G-G2C3-D10', 236.94, 350, 279.19, 358),
        makeItem14(9, '140G-G3C3-D10', 345.84, 350, 388.14, 358),
        makeItem14(10, '140G-G6C3-D10', 454.74, 350, 497.04, 358),
        makeItem14(11, '125', 68.3, 335, 84.0, 343),
        makeItem14(12, '140G-G2C3-D12', 236.94, 335, 279.19, 343),
        makeItem14(13, '140G-G3C3-D12', 345.84, 335, 388.14, 343),
        makeItem14(14, '140G-G6C3-D12', 454.74, 335, 497.04, 343),
      ];
      const roc05Table = assertCleanGeometryAndOwnership(roc05Items, 20);
      expect(roc05Table.columns).toHaveLength(4);
      const roc05Class = classifyTableColumns(roc05Table);
      const roc05Seg = segmentTableRows(roc05Table, roc05Class);
      const roc05In = adaptTableRegionToOrchestratorInput(roc05Table, roc05Class, roc05Seg).input;
      const roc05Row = roc05In.rows.find((r) => r.rawText.includes('140G-G3C3-D10'))!;
      for (const sku of ['140G-G2C3-D10', '140G-G3C3-D10', '140G-G6C3-D10']) {
        const c = roc05Row.cells.find((x) => x.text === sku)!;
        expect(c.colSpan).toBe(1);
        expect(c.cellId).toBeDefined();
      }

      // Synthetic LEG-03-inspired fixture
      const leg03Items = [
        makeItem14(0, '4P', 350.77, 310, 357.9, 318),
        makeItem14(1, 'Pack', 310.7, 295, 324.3, 303),
        makeItem14(2, 'Cat.Nos', 339.63, 295, 369.0, 303),
        makeItem14(3, '1', 310.7, 260, 316.0, 268),
        makeItem14(4, '420 385', 339.63, 260, 369.0, 268),
        makeItem14(5, '1', 310.7, 248, 316.0, 256),
        makeItem14(6, '420 389', 339.63, 248, 369.0, 256),
      ];
      const leg03Table = assertCleanGeometryAndOwnership(leg03Items, 19);
      expect(leg03Table.columns).toHaveLength(2);
      const leg03Class = classifyTableColumns(leg03Table);
      const leg03Seg = segmentTableRows(leg03Table, leg03Class);
      const leg03In = adaptTableRegionToOrchestratorInput(leg03Table, leg03Class, leg03Seg).input;
      const leg03Row = leg03In.rows.find((r) => r.rawText.includes('420 389'))!;
      const leg03Cell = leg03Row.cells.find((c) => c.text === '420 389')!;
      expect(leg03Cell.colSpan).toBe(1);
      expect(leg03Cell.cellId).toBeDefined();

      // Synthetic ABB-09-inspired narrow kA columns (7.25 - 8.30 pt)
      const abb09Items = [
        makeItem14(0, 'Frame', 154.08, 320, 172.09, 328),
        makeItem14(1, '240V', 329.47, 320, 337.77, 328),
        makeItem14(2, '480V', 353.8, 320, 361.31, 328),
        makeItem14(3, '600V', 376.21, 320, 383.57, 328),
        makeItem14(4, 'SKH12', 154.08, 300, 172.09, 308),
        makeItem14(5, '13', 329.47, 300, 337.77, 308),
        makeItem14(6, '25', 353.8, 300, 361.31, 308),
        makeItem14(7, '13', 376.21, 300, 383.57, 308),
        makeItem14(8, 'SKL12', 154.08, 285, 172.09, 293),
        makeItem14(9, '22', 329.47, 285, 337.77, 293),
        makeItem14(10, '35', 353.8, 285, 361.31, 293),
        makeItem14(11, '18', 376.21, 285, 383.57, 293),
      ];
      const abb09Table = assertCleanGeometryAndOwnership(abb09Items, 11);
      expect(abb09Table.columns).toHaveLength(4);
      expect(abb09Table.rows[1]!.cells.map((c) => c.text)).toEqual(['SKH12', '13', '25', '13']);
    });
  });

  describe('Phase 2.16.2-R2-A: ABB-08 trailing superscript footnote guard in assignCells', () => {
    const makeSupItem = (
      index: number,
      text: string,
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      fontSize: number,
    ): PdfTextItem => ({
      index,
      text,
      x: x1,
      y: y1,
      width: x2 - x1,
      height: y2 - y1,
      bbox: [x1, y1, x2, y2],
      fontSize,
      fontName: 'Helvetica',
      top: 792 - y2,
      bottom: 792 - y1,
      rotation: 0,
      direction: 'ltr',
      hasEol: false,
    });

    const assertCleanGeometryAndOwnership = (items: PdfTextItem[], _pageNum: number) => {
      const rawRows = clusterRows(items);
      const columns: TableColumnBoundary[] = [
        { index: 0, minX: 390, maxX: 496, boundaryLeft: 385, boundaryRight: 502 },
        { index: 1, minX: 508, maxX: 565, boundaryLeft: 502, boundaryRight: 575 },
      ];
      const { rows } = assignCells(rawRows, columns, 792);
      const seenIndices = new Set<number>();
      for (const row of rows) {
        for (const cell of row.cells) {
          for (const idx of cell.itemIndices) {
            expect(seenIndices.has(idx)).toBe(false);
            seenIndices.add(idx);
          }
        }
      }
      return { columns, rows };
    };

    it('excludes genuine raised smaller-font superscript footnote 3 after THQB1120HID while preserving 1:1 ownership and neighbors', () => {
      const items: PositionedTextItem[] = [
        makeSupItem(0, '120/240 Vac Interrupting Rating', 390.4, 630, 495.8, 637, 6.5),
        makeSupItem(1, 'Product Number', 508.6, 630, 554.8, 637, 6.5),
        makeSupItem(2, '10kA', 390.415, 609.187, 406.456, 615.687, 6.5),
        makeSupItem(3, 'THQB1120HID', 508.676, 609.187, 554.5, 615.687, 6.5),
        makeSupItem(4, '3', 554.506, 611.352, 556.78, 615.142, 3.79),
      ];
      const table = assertCleanGeometryAndOwnership(items, 37);
      const dataRow = table.rows[1]!;
      expect(dataRow.cells[0]!.text).toBe('10kA');
      const skuCell = dataRow.cells.find((c) => c.itemIndices.includes(3))!;
      expect(skuCell.text).toBe('THQB1120HID');
      // Physical item 4 remains exclusively owned by the SKU column
      expect(skuCell.itemIndices).toEqual([3, 4]);
    });

    it('preserves legitimate alphanumeric SKU suffixes at normal fontSize and baseline', () => {
      const items: PositionedTextItem[] = [
        makeSupItem(0, 'Interrupting Rating', 390, 630, 460, 637, 6.5),
        makeSupItem(1, 'Product Number', 508, 630, 560, 637, 6.5),
        makeSupItem(2, '10kA', 390, 609.187, 406, 615.687, 6.5),
        makeSupItem(3, 'THQB1120HID', 508.6, 609.187, 554.0, 615.687, 6.5),
        makeSupItem(4, '3', 554.1, 609.187, 558.0, 615.687, 6.5),
      ];
      const table = assertCleanGeometryAndOwnership(items, 37);
      const skuCell = table.rows[1]!.cells.find((c) => c.itemIndices.includes(3))!;
      expect(skuCell.text).toBe('THQB1120HID3');
    });

    it('preserves ordinary small-font text that is not a raised superscript', () => {
      const items: PositionedTextItem[] = [
        makeSupItem(0, 'Rating', 390, 630, 430, 634.5, 4.5),
        makeSupItem(1, 'Catalog Number', 508, 630, 565, 634.5, 4.5),
        makeSupItem(2, '10kA', 390, 610, 406, 614.5, 4.5),
        makeSupItem(3, 'ABC1234', 508, 610, 535, 614.5, 4.5),
        makeSupItem(4, '5', 535.2, 610, 538.5, 614.5, 4.5),
      ];
      const table = assertCleanGeometryAndOwnership(items, 37);
      const skuCell = table.rows[1]!.cells.find((c) => c.itemIndices.includes(3))!;
      expect(skuCell.text).toBe('ABC12345');
    });

    it('excludes multiple trailing superscript footnote markers', () => {
      const items: PositionedTextItem[] = [
        makeSupItem(0, 'Rating', 390, 630, 430, 637, 6.5),
        makeSupItem(1, 'Product Number', 508, 630, 560, 637, 6.5),
        makeSupItem(2, '10kA', 390, 609, 406, 615.5, 6.5),
        makeSupItem(3, 'THQB1115HID', 508.6, 609, 554.0, 615.5, 6.5),
        makeSupItem(4, '1,2', 554.1, 611.2, 559.0, 615.0, 3.8),
      ];
      const table = assertCleanGeometryAndOwnership(items, 37);
      const skuCell = table.rows[1]!.cells.find((c) => c.itemIndices.includes(3))!;
      expect(skuCell.text).toBe('THQB1115HID');
    });

    it('leaves products without footnotes completely unchanged', () => {
      const items: PositionedTextItem[] = [
        makeSupItem(0, 'Rating', 390, 630, 430, 637, 6.5),
        makeSupItem(1, 'Product Number', 508, 630, 560, 637, 6.5),
        makeSupItem(2, '10kA', 390, 609, 406, 615.5, 6.5),
        makeSupItem(3, 'THQB1125HID', 508.6, 609, 554.0, 615.5, 6.5),
      ];
      const table = assertCleanGeometryAndOwnership(items, 37);
      expect(table.rows[1]!.cells[0]!.text).toBe('10kA');
      const skuCell = table.rows[1]!.cells.find((c) => c.itemIndices.includes(3))!;
      expect(skuCell.text).toBe('THQB1125HID');
    });
  });

  describe('Phase 2.17-R2-B.1: Dual-Panel Separation & Wide-Table Non-Regression', () => {
    const mkItem = (
      index: number,
      text: string,
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      fontSize: number,
    ): PositionedTextItem => ({
      index,
      text,
      x: x1,
      y: y1,
      width: x2 - x1,
      height: y2 - y1,
      bbox: [x1, y1, x2, y2],
      fontSize,
      fontName: 'Helvetica',
      top: 792 - y2,
      bottom: 792 - y1,
      rotation: 0,
      direction: 'ltr',
      hasEol: false,
    });

    it('splits dual-panel Pack | Cat.Nos tables separated by >=14pt gutter after intro prose rows', async () => {
      const items: PositionedTextItem[] = [
        // Intro prose row spanning across the page
        mkItem(0, 'MCCBs for switching, control isolation and protection of low voltage electrical lines', 28, 100, 328, 108, 7),
        mkItem(1, 'Supplied with cage terminals 70 mm max. rigid cable with accessories', 28, 112, 360, 120, 7),
        // Repeated dual-panel header row (gutter 294.5..310.7 = 16.2pt)
        mkItem(2, 'Pack', 38.5, 130, 52.2, 137, 7),
        mkItem(3, 'Cat.Nos', 67.3, 130, 140.0, 137, 7),
        mkItem(4, 'MCCBs - fixed version', 155.0, 130, 294.5, 137, 7),
        mkItem(5, 'Pack', 310.7, 130, 324.3, 137, 7),
        mkItem(6, 'Cat.Nos', 339.6, 130, 365.6, 137, 7),
        mkItem(7, 'MCCBs with earth leakage', 374.2, 130, 536.7, 137, 7),
        // Data row 1
        mkItem(8, '1', 38.5, 146, 44.0, 153, 7),
        mkItem(9, '420 007', 67.3, 146, 98.0, 153, 7),
        mkItem(10, '420 017', 155.0, 146, 185.0, 153, 7),
        mkItem(11, '1', 310.7, 146, 316.0, 153, 7),
        mkItem(12, '420 031', 339.6, 146, 365.6, 153, 7),
        mkItem(13, '25', 374.2, 146, 386.0, 153, 7),
        // Data row 2
        mkItem(14, '1', 38.5, 160, 44.0, 167, 7),
        mkItem(15, '420 238', 67.3, 160, 98.0, 167, 7),
        mkItem(16, '420 248', 155.0, 160, 185.0, 167, 7),
        mkItem(17, '1', 310.7, 160, 316.0, 167, 7),
        mkItem(18, '420 228', 339.6, 160, 365.6, 167, 7),
        mkItem(19, '200', 374.2, 160, 390.0, 167, 7),
      ];
      const tables = reconstructPageTables({ page: 16, width: 595, height: 842, rotation: 0, items });
      expect(tables).toHaveLength(2);
      const leftText = tables[0]!.rows.flatMap((r) => r.cells.map((c) => c.text)).join(' ');
      const rightText = tables[1]!.rows.flatMap((r) => r.cells.map((c) => c.text)).join(' ');
      expect(leftText).toContain('420 007');
      expect(leftText).not.toContain('420 031');
      expect(rightText).toContain('420 031');
      expect(rightText).not.toContain('420 007');
    });

    it('keeps wide multi-SKU Rockwell/Siemens tables unsplit when spanning headers or non-autonomous columns exist', async () => {
      const items: PositionedTextItem[] = [
        mkItem(0, 'Rated Current', 40, 700, 90, 708, 7),
        mkItem(1, 'H2 3 Poles', 140, 700, 190, 708, 7),
        mkItem(2, 'H3 3 Poles', 240, 700, 290, 708, 7),
        mkItem(3, 'H6 3 Poles', 340, 700, 390, 708, 7),
        mkItem(4, '15', 40, 684, 52, 691, 7),
        mkItem(5, '140G-H2C3-C15', 140, 684, 195, 691, 7),
        mkItem(6, '140G-H3C3-C15', 240, 684, 295, 691, 7),
        mkItem(7, '140G-H6C3-C15', 340, 684, 395, 691, 7),
        mkItem(8, '20', 40, 670, 52, 677, 7),
        mkItem(9, '140G-H2C3-C20', 140, 670, 195, 677, 7),
        mkItem(10, '140G-H3C3-C20', 240, 670, 295, 677, 7),
        mkItem(11, '140G-H6C3-C20', 340, 670, 395, 677, 7),
      ];
      const tables = reconstructPageTables({ page: 23, width: 595, height: 842, rotation: 0, items });
      expect(tables).toHaveLength(1);
    });

    it('does not split Eaton p.295 real-coordinate table and preserves all KDC2* SKUs', () => {
      const raw: [string, number, number, number, number, number, number, number][] = [["V4-T2-294", 45, 31.32, 78.32, 38.28, 753.72, 760.68, 6.96], ["Volume 4\u2014Circuit Protection", 110.93, 31.32, 208.08, 38.28, 753.72, 760.68, 6.96], ["CA08100005E\u2014March 2020", 214.5, 31.32, 297.14, 38.28, 753.72, 760.68, 6.96], ["2", 18.42, 668.22, 27.75, 682.2, 109.8, 123.78, 13.98], ["2.4", 43.5, 750.78, 85.51, 784.74, 7.26, 41.22, 33.96], ["Molded Case Circuit Breakers", 132, 763.32, 315.68, 779.28, 12.72, 28.68, 15.96], ["Series C", 132, 743.34, 163.61, 753.3, 38.7, 48.66, 9.96], ["Product Selection", 45, 697.2, 114.05, 706.68, 85.32, 94.8, 9.48], ["Types KD, HKD and KDC Thermal-Magnetic Circuit Breakers with Interchangeable Trip Units", 45, 665.34, 409.56, 673.8, 118.2, 126.66, 8.46], ["Notes", 45, 159.3, 61.64, 166.26, 625.74, 632.7, 6.96], ["1", 45, 151.26, 49.8, 156.06, 635.94, 640.74, 4.8], ["Magnetic trip adjustable 5\u201310 times continuous ampere rating.", 54, 149.34, 213.49, 156.3, 635.7, 642.66, 6.96], ["2", 45, 142.26, 49.8, 147.06, 644.94, 649.74, 4.8], ["Individually packed.", 54, 140.34, 103.67, 147.3, 644.7, 651.66, 6.96], ["3", 45, 133.26, 49.8, 138.06, 653.94, 658.74, 4.8], ["2TA400K, 3TA400K and 4TA400K terminal kits contain one terminal for each pole and one terminal cover.", 54, 131.34, 318.59, 138.3, 653.7, 660.66, 6.96], ["Maximum", 45.0, 599.82, 73.3, 606.78, 185.22, 192.18, 6.96], ["Continuous", 45.0, 591.83, 76.83, 598.79, 193.21, 200.17, 6.96], ["Ampere Rating", 45.0, 583.85, 86.81, 590.81, 201.19, 208.15, 6.96], ["at 40 \u00b0C", 45.0, 575.81, 66.27, 582.77, 209.23, 216.19, 6.96], ["Standard Interrupting", 106.02, 652.85, 166.49, 659.81, 132.19, 139.15, 6.96], ["Capacity", 106.02, 644.81, 130.89, 651.77, 140.23, 147.19, 6.96], ["600 Vac Rated", 106.02, 636.83, 145.22, 643.79, 148.21, 155.17, 6.96], ["35 kAIC at 480 Vac", 106.02, 628.85, 157.09, 635.81, 156.19, 163.15, 6.96], ["High Interrupting", 183.18, 652.85, 231.25, 659.81, 132.19, 139.15, 6.96], ["Capacity", 183.18, 644.81, 208.05, 651.77, 140.23, 147.19, 6.96], ["600 Vac Rated", 183.18, 636.82, 222.38, 643.78, 148.22, 155.18, 6.96], ["65 kAIC at 480 Vac", 183.18, 628.84, 234.25, 635.8, 156.2, 163.16, 6.96], ["Ultra High Interrupting", 268.8, 652.84, 332.26, 659.8, 132.2, 139.16, 6.96], ["Capacity Current Limiting", 268.8, 644.8, 340.4, 651.76, 140.24, 147.2, 6.96], ["600 Vac Rated", 268.8, 636.82, 308, 643.78, 148.22, 155.18, 6.96], ["100 kAIC at 480 Vac", 268.8, 628.83, 322.94, 635.79, 156.21, 163.17, 6.96], ["Thermal-Magnetic", 359.94, 634.29, 412.74, 641.25, 150.75, 157.71, 6.96], ["Trip Unit Only", 359.94, 626.31, 398.09, 633.27, 158.73, 165.69, 6.96], ["1", 399.54, 628.26, 404.34, 633.06, 158.94, 163.74, 4.8], ["For Use with Standard", 359.94, 610.32, 422.57, 617.28, 174.72, 181.68, 6.96], ["or High or Ultra High", 359.94, 602.34, 417.84, 609.3, 182.7, 189.66, 6.96], ["Interrupting Frames", 359.94, 594.35, 415.32, 601.31, 190.69, 197.65, 6.96], ["Standard Terminals Only", 443.82, 618.35, 513.01, 625.31, 166.69, 173.65, 6.96], ["See Page V4-T2-309 for", 443.82, 602.33, 508.78, 609.29, 182.71, 189.67, 6.96], ["Optional Terminals", 443.82, 594.35, 497.2, 601.31, 190.69, 197.65, 6.96], ["Factory Assembled", 106.02, 618.35, 159.84, 625.3, 166.69, 173.66, 6.96], ["Circuit Consisting", 106.02, 610.31, 156.37, 617.27, 174.73, 181.69, 6.96], ["of Frame, Trip Unit", 106.02, 602.32, 157.25, 609.28, 182.72, 189.68, 6.96], ["and Terminals", 106.02, 594.34, 145.79, 601.3, 190.7, 197.66, 6.96], ["1", 147.3, 596.28, 152.1, 601.08, 190.92, 195.72, 4.8], ["Factory Assembled", 183.18, 618.36, 237.02, 625.32, 166.68, 173.64, 6.96], ["Circuit Consisting", 183.18, 610.32, 233.54, 617.28, 174.72, 181.68, 6.96], ["of Frame, Trip Unit", 183.18, 602.34, 234.41, 609.3, 182.7, 189.66, 6.96], ["and Terminals", 183.18, 594.36, 222.95, 601.32, 190.69, 197.65, 6.96], ["1", 224.46, 596.28, 229.26, 601.08, 190.92, 195.72, 4.8], ["Factory Assembled", 268.8, 618.36, 322.66, 625.32, 166.68, 173.64, 6.96], ["Circuit Consisting", 268.8, 610.32, 319.18, 617.28, 174.72, 181.68, 6.96], ["of Frame, Trip Unit", 268.8, 602.34, 320.02, 609.3, 182.7, 189.66, 6.96], ["and Terminals", 268.8, 594.36, 308.58, 601.32, 190.69, 197.65, 6.96], ["1", 310.02, 596.28, 314.82, 601.08, 190.92, 195.72, 4.8], ["Catalog", 106.02, 583.86, 127.74, 590.82, 201.18, 208.14, 6.96], ["Number", 106.02, 575.82, 128.56, 582.78, 209.22, 216.18, 6.96], ["Catalog", 183.18, 583.86, 204.9, 590.82, 201.18, 208.14, 6.96], ["Number", 183.18, 575.82, 205.72, 582.78, 209.22, 216.18, 6.96], ["Catalog", 268.8, 583.86, 290.52, 590.82, 201.18, 208.14, 6.96], ["Number", 268.8, 575.82, 291.27, 582.78, 209.22, 216.18, 6.96], ["Catalog", 359.94, 583.86, 381.66, 590.82, 201.18, 208.14, 6.96], ["Number", 359.94, 575.82, 382.41, 582.78, 209.22, 216.18, 6.96], ["Catalog", 443.82, 583.86, 465.54, 590.82, 201.18, 208.14, 6.96], ["Number", 443.82, 575.82, 466.29, 582.78, 209.22, 216.18, 6.96], ["Two-Pole", 45.0, 562.32, 74.97, 569.28, 222.72, 229.68, 6.96], ["100", 45.0, 549.84, 54.27, 556.8, 235.2, 242.16, 6.96], ["KD2100", 106.02, 549.84, 126.58, 556.8, 235.2, 242.16, 6.96], ["HKD2100", 183.19, 549.84, 208.02, 556.8, 235.2, 242.16, 6.96], ["KDC2100", 268.83, 549.84, 293.29, 556.8, 235.2, 242.16, 6.96], ["KT2100T", 359.98, 549.84, 383.27, 556.8, 235.2, 242.16, 6.96], ["TA300K", 443.87, 549.84, 464.4, 556.8, 235.2, 242.16, 6.96], ["2", 465.84, 551.76, 470.64, 556.56, 235.44, 240.24, 4.8], ["125", 45, 537.36, 54.27, 544.32, 247.68, 254.64, 6.96], ["KD2125", 106.02, 537.36, 126.57, 544.32, 247.68, 254.64, 6.96], ["HKD2125", 183.19, 537.36, 208.02, 544.32, 247.68, 254.64, 6.96], ["KDC2125", 268.83, 537.36, 293.29, 544.32, 247.68, 254.64, 6.96], ["KT2125T", 359.98, 537.36, 383.26, 544.32, 247.68, 254.64, 6.96], ["TA300K", 443.86, 537.36, 464.4, 544.32, 247.68, 254.64, 6.96], ["2", 465.84, 539.28, 470.64, 544.08, 247.92, 252.72, 4.8], ["150", 45, 524.82, 54.27, 531.78, 260.22, 267.18, 6.96], ["KD2150", 106.02, 524.82, 126.57, 531.78, 260.22, 267.18, 6.96], ["HKD2150", 183.19, 524.82, 208.02, 531.78, 260.22, 267.18, 6.96], ["KDC2150", 268.83, 524.82, 293.29, 531.78, 260.22, 267.18, 6.96], ["KT2150T", 359.98, 524.82, 383.26, 531.78, 260.22, 267.18, 6.96], ["TA300K", 443.86, 524.82, 464.4, 531.78, 260.22, 267.18, 6.96], ["2", 465.84, 526.74, 470.64, 531.54, 260.46, 265.26, 4.8], ["175", 45, 512.34, 54.27, 519.3, 272.7, 279.66, 6.96], ["KD2175", 106.02, 512.34, 126.57, 519.3, 272.7, 279.66, 6.96], ["HKD2175", 183.19, 512.34, 208.02, 519.3, 272.7, 279.66, 6.96], ["KDC2175", 268.83, 512.34, 293.29, 519.3, 272.7, 279.66, 6.96], ["KT2175T", 359.98, 512.34, 383.26, 519.3, 272.7, 279.66, 6.96], ["TA300K", 443.86, 512.34, 464.4, 519.3, 272.7, 279.66, 6.96], ["2", 465.84, 514.26, 470.64, 519.06, 272.94, 277.74, 4.8], ["200", 45, 499.86, 54.27, 506.82, 285.18, 292.14, 6.96], ["KD2200", 106.02, 499.86, 126.57, 506.82, 285.18, 292.14, 6.96], ["HKD2200", 183.19, 499.86, 208.02, 506.82, 285.18, 292.14, 6.96], ["KDC2200", 268.83, 499.86, 293.29, 506.82, 285.18, 292.14, 6.96], ["KT2200T", 359.98, 499.86, 383.26, 506.82, 285.18, 292.14, 6.96], ["TA300K", 443.86, 499.86, 464.4, 506.82, 285.18, 292.14, 6.96], ["2", 465.84, 501.78, 470.64, 506.58, 285.42, 290.22, 4.8], ["225", 45, 487.32, 54.27, 494.28, 297.72, 304.68, 6.96], ["KD2225", 106.02, 487.32, 126.57, 494.28, 297.72, 304.68, 6.96], ["HKD2225", 183.19, 487.32, 208.02, 494.28, 297.72, 304.68, 6.96], ["KDC2225", 268.83, 487.32, 293.29, 494.28, 297.72, 304.68, 6.96], ["KT2225T", 359.98, 487.32, 383.26, 494.28, 297.72, 304.68, 6.96], ["TA300K", 443.86, 487.32, 464.4, 494.28, 297.72, 304.68, 6.96], ["2", 465.84, 489.24, 470.64, 494.04, 297.96, 302.76, 4.8], ["250", 45, 474.84, 54.27, 481.8, 310.2, 317.16, 6.96], ["KD2250", 106.02, 474.84, 126.57, 481.8, 310.2, 317.16, 6.96], ["HKD2250", 183.19, 474.84, 208.02, 481.8, 310.2, 317.16, 6.96], ["KDC2250", 268.83, 474.84, 293.29, 481.8, 310.2, 317.16, 6.96], ["KT2250T", 359.98, 474.84, 383.26, 481.8, 310.2, 317.16, 6.96], ["TA350K", 443.86, 474.84, 464.4, 481.8, 310.2, 317.16, 6.96], ["2", 465.84, 476.76, 470.64, 481.56, 310.44, 315.24, 4.8], ["300", 45, 462.36, 54.27, 469.32, 322.68, 329.64, 6.96], ["KD2300", 106.02, 462.36, 126.57, 469.32, 322.68, 329.64, 6.96], ["HKD2300", 183.19, 462.36, 208.02, 469.32, 322.68, 329.64, 6.96], ["KDC2300", 268.83, 462.36, 293.29, 469.32, 322.68, 329.64, 6.96], ["KT2300T", 359.98, 462.36, 383.26, 469.32, 322.68, 329.64, 6.96], ["TA350K", 443.86, 462.36, 464.4, 469.32, 322.68, 329.64, 6.96], ["2", 465.84, 464.28, 470.64, 469.08, 322.92, 327.72, 4.8], ["350", 45, 449.82, 54.27, 456.78, 335.22, 342.18, 6.96], ["KD2350", 106.02, 449.82, 126.57, 456.78, 335.22, 342.18, 6.96], ["HKD2350", 183.19, 449.82, 208.02, 456.78, 335.22, 342.18, 6.96], ["KDC2350", 268.83, 449.82, 293.29, 456.78, 335.22, 342.18, 6.96], ["KT2350T", 359.98, 449.82, 383.26, 456.78, 335.22, 342.18, 6.96], ["TA350K", 443.86, 449.82, 464.4, 456.78, 335.22, 342.18, 6.96], ["2", 465.84, 451.74, 470.64, 456.54, 335.46, 340.26, 4.8], ["400", 45, 437.34, 54.27, 444.3, 347.7, 354.66, 6.96], ["KD2400", 106.02, 437.34, 126.57, 444.3, 347.7, 354.66, 6.96], ["HKD2400", 183.19, 437.34, 208.02, 444.3, 347.7, 354.66, 6.96], ["KDC2400", 268.83, 437.34, 293.29, 444.3, 347.7, 354.66, 6.96], ["KT2400T", 359.98, 437.34, 383.26, 444.3, 347.7, 354.66, 6.96], ["2TA400K", 443.86, 437.34, 467.48, 444.3, 347.7, 354.66, 6.96], ["3", 468.96, 439.26, 473.76, 444.06, 347.94, 352.74, 4.8], ["Three-Pole", 45, 424.86, 80.21, 431.82, 360.18, 367.14, 6.96], ["100", 45, 412.32, 54.27, 419.28, 372.72, 379.68, 6.96], ["KD3100", 106.02, 412.32, 126.57, 419.28, 372.72, 379.68, 6.96], ["HKD3100", 183.19, 412.32, 208.02, 419.28, 372.72, 379.68, 6.96], ["KDC3100", 268.83, 412.32, 293.28, 419.28, 372.72, 379.68, 6.96], ["KT3100T", 359.98, 412.32, 383.27, 419.28, 372.72, 379.68, 6.96], ["TA300K", 443.87, 412.32, 464.4, 419.28, 372.72, 379.68, 6.96], ["2", 465.84, 414.24, 470.64, 419.04, 372.96, 377.76, 4.8], ["125", 45, 399.84, 54.27, 406.8, 385.2, 392.16, 6.96], ["KD3125", 106.02, 399.84, 126.57, 406.8, 385.2, 392.16, 6.96], ["HKD3125", 183.19, 399.84, 208.02, 406.8, 385.2, 392.16, 6.96], ["KDC3125", 268.83, 399.84, 293.29, 406.8, 385.2, 392.16, 6.96], ["KT3125T", 359.98, 399.84, 383.26, 406.8, 385.2, 392.16, 6.96], ["TA300K", 443.86, 399.84, 464.4, 406.8, 385.2, 392.16, 6.96], ["2", 465.84, 401.76, 470.64, 406.56, 385.44, 390.24, 4.8], ["150", 45, 387.36, 54.27, 394.32, 397.68, 404.64, 6.96], ["KD3150", 106.02, 387.36, 126.57, 394.32, 397.68, 404.64, 6.96], ["HKD3150", 183.19, 387.36, 208.02, 394.32, 397.68, 404.64, 6.96], ["KDC3150", 268.83, 387.36, 293.29, 394.32, 397.68, 404.64, 6.96], ["KT3150T", 359.98, 387.36, 383.26, 394.32, 397.68, 404.64, 6.96], ["TA300K", 443.86, 387.36, 464.4, 394.32, 397.68, 404.64, 6.96], ["2", 465.84, 389.28, 470.64, 394.08, 397.92, 402.72, 4.8], ["175", 45, 374.82, 54.27, 381.78, 410.22, 417.18, 6.96], ["KD3175", 106.02, 374.82, 126.57, 381.78, 410.22, 417.18, 6.96], ["HKD3175", 183.19, 374.82, 208.02, 381.78, 410.22, 417.18, 6.96], ["KDC3175", 268.83, 374.82, 293.29, 381.78, 410.22, 417.18, 6.96], ["KT3175T", 359.98, 374.82, 383.26, 381.78, 410.22, 417.18, 6.96], ["TA300K", 443.86, 374.82, 464.4, 381.78, 410.22, 417.18, 6.96], ["2", 465.84, 376.74, 470.64, 381.54, 410.46, 415.26, 4.8], ["200", 45, 362.34, 54.27, 369.3, 422.7, 429.66, 6.96], ["KD3200", 106.02, 362.34, 126.57, 369.3, 422.7, 429.66, 6.96], ["HKD3200", 183.19, 362.34, 208.02, 369.3, 422.7, 429.66, 6.96], ["KDC3200", 268.83, 362.34, 293.29, 369.3, 422.7, 429.66, 6.96], ["KT3200T", 359.98, 362.34, 383.26, 369.3, 422.7, 429.66, 6.96], ["TA300K", 443.86, 362.34, 464.4, 369.3, 422.7, 429.66, 6.96], ["2", 465.84, 364.26, 470.64, 369.06, 422.94, 427.74, 4.8], ["225", 45, 349.86, 54.27, 356.82, 435.18, 442.14, 6.96], ["KD3225", 106.02, 349.86, 126.57, 356.82, 435.18, 442.14, 6.96], ["HKD3225", 183.19, 349.86, 208.02, 356.82, 435.18, 442.14, 6.96], ["KDC3225", 268.83, 349.86, 293.29, 356.82, 435.18, 442.14, 6.96], ["KT3225T", 359.98, 349.86, 383.26, 356.82, 435.18, 442.14, 6.96], ["TA300K", 443.86, 349.86, 464.4, 356.82, 435.18, 442.14, 6.96], ["2", 465.84, 351.78, 470.64, 356.58, 435.42, 440.22, 4.8], ["250", 45, 337.32, 54.27, 344.28, 447.72, 454.68, 6.96], ["KD3250", 106.02, 337.32, 126.57, 344.28, 447.72, 454.68, 6.96], ["HKD3250", 183.19, 337.32, 208.02, 344.28, 447.72, 454.68, 6.96], ["KDC3250", 268.83, 337.32, 293.29, 344.28, 447.72, 454.68, 6.96], ["KT3250T", 359.98, 337.32, 383.26, 344.28, 447.72, 454.68, 6.96], ["TA350K", 443.86, 337.32, 464.4, 344.28, 447.72, 454.68, 6.96], ["2", 465.84, 339.24, 470.64, 344.04, 447.96, 452.76, 4.8], ["300", 45, 324.84, 54.27, 331.8, 460.2, 467.16, 6.96], ["KD3300", 106.02, 324.84, 126.57, 331.8, 460.2, 467.16, 6.96], ["HKD3300", 183.19, 324.84, 208.02, 331.8, 460.2, 467.16, 6.96], ["KDC3300", 268.83, 324.84, 293.29, 331.8, 460.2, 467.16, 6.96], ["KT3300T", 359.98, 324.84, 383.26, 331.8, 460.2, 467.16, 6.96], ["TA350K", 443.86, 324.84, 464.4, 331.8, 460.2, 467.16, 6.96], ["2", 465.84, 326.76, 470.64, 331.56, 460.44, 465.24, 4.8], ["350", 45, 312.36, 54.27, 319.32, 472.68, 479.64, 6.96], ["KD3350", 106.02, 312.36, 126.57, 319.32, 472.68, 479.64, 6.96], ["HKD3350", 183.19, 312.36, 208.02, 319.32, 472.68, 479.64, 6.96], ["KDC3350", 268.83, 312.36, 293.29, 319.32, 472.68, 479.64, 6.96], ["KT3350T", 359.98, 312.36, 383.26, 319.32, 472.68, 479.64, 6.96], ["TA350K", 443.86, 312.36, 464.4, 319.32, 472.68, 479.64, 6.96], ["2", 465.84, 314.28, 470.64, 319.08, 472.92, 477.72, 4.8], ["400", 45, 299.82, 54.27, 306.78, 485.22, 492.18, 6.96], ["KD3400", 106.02, 299.82, 126.57, 306.78, 485.22, 492.18, 6.96], ["HKD3400", 183.19, 299.82, 208.02, 306.78, 485.22, 492.18, 6.96], ["KDC3400", 268.83, 299.82, 293.29, 306.78, 485.22, 492.18, 6.96], ["KT3400T", 359.98, 299.82, 383.26, 306.78, 485.22, 492.18, 6.96], ["3TA400K", 443.86, 299.82, 467.48, 306.78, 485.22, 492.18, 6.96], ["3", 468.96, 301.74, 473.76, 306.54, 485.46, 490.26, 4.8], ["Four-Pole", 45, 287.34, 75.69, 294.3, 497.7, 504.66, 6.96], ["100", 45, 274.8, 54.27, 281.76, 510.24, 517.2, 6.96], ["KD4100", 106.02, 274.8, 126.57, 281.76, 510.24, 517.2, 6.96], ["HKD4100", 183.19, 274.8, 208.02, 281.76, 510.24, 517.2, 6.96], ["KDC4100", 268.83, 274.8, 293.28, 281.76, 510.24, 517.2, 6.96], ["KT3100T", 359.98, 274.8, 383.27, 281.76, 510.24, 517.2, 6.96], ["TA300K", 443.87, 274.8, 464.4, 281.76, 510.24, 517.2, 6.96], ["2", 465.84, 276.72, 470.64, 281.52, 510.48, 515.28, 4.8], ["125", 45, 262.32, 54.27, 269.28, 522.72, 529.68, 6.96], ["KD4125", 106.02, 262.32, 126.57, 269.28, 522.72, 529.68, 6.96], ["HKD4125", 183.19, 262.32, 208.02, 269.28, 522.72, 529.68, 6.96], ["KDC4125", 268.83, 262.32, 293.29, 269.28, 522.72, 529.68, 6.96], ["KT3125T", 359.98, 262.32, 383.26, 269.28, 522.72, 529.68, 6.96], ["TA300K", 443.86, 262.32, 464.4, 269.28, 522.72, 529.68, 6.96], ["2", 465.84, 264.24, 470.64, 269.04, 522.96, 527.76, 4.8], ["175", 45, 249.84, 54.27, 256.8, 535.2, 542.16, 6.96], ["KD4175", 106.02, 249.84, 126.57, 256.8, 535.2, 542.16, 6.96], ["HKD4175", 183.19, 249.84, 208.02, 256.8, 535.2, 542.16, 6.96], ["KDC4175", 268.83, 249.84, 293.29, 256.8, 535.2, 542.16, 6.96], ["KT3175T", 359.98, 249.84, 383.26, 256.8, 535.2, 542.16, 6.96], ["TA300K", 443.86, 249.84, 464.4, 256.8, 535.2, 542.16, 6.96], ["2", 465.84, 251.76, 470.64, 256.56, 535.44, 540.24, 4.8], ["200", 45, 237.3, 54.27, 244.26, 547.74, 554.7, 6.96], ["KD4200", 106.02, 237.3, 126.57, 244.26, 547.74, 554.7, 6.96], ["HKD4200", 183.19, 237.3, 208.02, 244.26, 547.74, 554.7, 6.96], ["KDC4200", 268.83, 237.3, 293.29, 244.26, 547.74, 554.7, 6.96], ["KT3200T", 359.98, 237.3, 383.26, 244.26, 547.74, 554.7, 6.96], ["TA300K", 443.86, 237.3, 464.4, 244.26, 547.74, 554.7, 6.96], ["2", 465.84, 239.22, 470.64, 244.02, 547.98, 552.78, 4.8], ["225", 45, 224.82, 54.27, 231.78, 560.22, 567.18, 6.96], ["KD4225", 106.02, 224.82, 126.57, 231.78, 560.22, 567.18, 6.96], ["HKD4225", 183.19, 224.82, 208.02, 231.78, 560.22, 567.18, 6.96], ["KDC4225", 268.83, 224.82, 293.29, 231.78, 560.22, 567.18, 6.96], ["KT3225T", 359.98, 224.82, 383.26, 231.78, 560.22, 567.18, 6.96], ["TA300K", 443.86, 224.82, 464.4, 231.78, 560.22, 567.18, 6.96], ["2", 465.84, 226.74, 470.64, 231.54, 560.46, 565.26, 4.8], ["250", 45, 212.34, 54.27, 219.3, 572.7, 579.66, 6.96], ["KD4250", 106.02, 212.34, 126.57, 219.3, 572.7, 579.66, 6.96], ["HKD4250", 183.19, 212.34, 208.02, 219.3, 572.7, 579.66, 6.96], ["KDC4250", 268.83, 212.34, 293.29, 219.3, 572.7, 579.66, 6.96], ["KT3250T", 359.98, 212.34, 383.26, 219.3, 572.7, 579.66, 6.96], ["TA350K", 443.86, 212.34, 464.4, 219.3, 572.7, 579.66, 6.96], ["2", 465.84, 214.26, 470.64, 219.06, 572.94, 577.74, 4.8], ["300", 45, 199.8, 54.27, 206.76, 585.24, 592.2, 6.96], ["KD4300", 106.02, 199.8, 126.57, 206.76, 585.24, 592.2, 6.96], ["HKD4300", 183.19, 199.8, 208.02, 206.76, 585.24, 592.2, 6.96], ["KDC4300", 268.83, 199.8, 293.29, 206.76, 585.24, 592.2, 6.96], ["KT3300T", 359.98, 199.8, 383.26, 206.76, 585.24, 592.2, 6.96], ["TA350K", 443.86, 199.8, 464.4, 206.76, 585.24, 592.2, 6.96], ["2", 465.84, 201.72, 470.64, 206.52, 585.48, 590.28, 4.8], ["350", 45, 187.32, 54.27, 194.28, 597.72, 604.68, 6.96], ["KD4350", 106.02, 187.32, 126.57, 194.28, 597.72, 604.68, 6.96], ["HKD4350", 183.19, 187.32, 208.02, 194.28, 597.72, 604.68, 6.96], ["KDC4350", 268.83, 187.32, 293.29, 194.28, 597.72, 604.68, 6.96], ["KT3350T", 359.98, 187.32, 383.26, 194.28, 597.72, 604.68, 6.96], ["TA350K", 443.86, 187.32, 464.4, 194.28, 597.72, 604.68, 6.96], ["2", 465.84, 189.24, 470.64, 194.04, 597.96, 602.76, 4.8], ["400", 45, 174.84, 54.27, 181.8, 610.2, 617.16, 6.96], ["KD4400", 106.02, 174.84, 126.57, 181.8, 610.2, 617.16, 6.96], ["HKD4400", 183.19, 174.84, 208.02, 181.8, 610.2, 617.16, 6.96], ["KDC4400", 268.83, 174.84, 293.29, 181.8, 610.2, 617.16, 6.96], ["KT3400T", 359.98, 174.84, 383.26, 181.8, 610.2, 617.16, 6.96], ["4TA400K", 443.86, 174.84, 467.48, 181.8, 610.2, 617.16, 6.96], ["3", 468.96, 176.76, 473.76, 181.56, 610.44, 615.24, 4.8]];
      const items: PositionedTextItem[] = raw.map(([text, x1, y1, x2, y2, top, bottom, fontSize], index) => ({
        index,
        text,
        x: x1,
        y: y1,
        width: x2 - x1,
        height: y2 - y1,
        top,
        bottom,
        bbox: [x1, y1, x2, y2],
        fontSize,
        fontName: 'Helvetica',
        rotation: 0,
      direction: 'ltr',
      hasEol: false,
      }));
      const tables = reconstructPageTables({ page: 295, width: 612, height: 792, rotation: 0, items });
      expect(tables).toHaveLength(1);
      const allText = tables[0]!.rows.flatMap((r) => r.cells.map((c) => c.text)).join(' ');
      for (const sku of ['KDC2100', 'KDC2125', 'KDC2150', 'KDC2175', 'KDC2200', 'KDC2225']) {
        expect(allText).toContain(sku);
      }
    });

    it('does not split Legrand p.31 real-coordinate table and preserves 262 65..265 85 SKUs', () => {
      const raw: [string, number, number, number, number, number, number, number][] = [["41", 556.92, 19.82, 566.93, 28.82, 813.07, 822.07, 9], ["DPX", 32.6, 786.62, 59.06, 800.62, 41.27, 55.27, 14], ["TM", 59.06, 791.24, 70.28, 799.36, 42.53, 50.66, 8.12], ["1600", 73.53, 786.62, 103.94, 800.62, 41.27, 55.27, 14], ["equipment and accessories", 32.6, 776.2, 143.47, 785.2, 56.69, 65.69, 9], ["Pack", 38.8, 518.16, 51.91, 524.16, 317.73, 323.73, 6], ["Cat.Nos", 89.82, 518.16, 111.42, 524.16, 317.73, 323.73, 6], ["Draw-out version", 136.06, 517.36, 209.15, 526.36, 315.53, 324.53, 9], ["A DPX draw-out version is a plug-in DPX", 136.06, 503.12, 280.38, 511.12, 330.76, 338.76, 8], ["fitted with a \"Debro-lift\" mechanism which", 136.06, 495.12, 283.16, 503.12, 338.76, 346.76, 8], ["can be used to withdraw the DPX while", 136.06, 487.12, 275.79, 495.12, 346.76, 354.76, 8], ["keeping it on its base", 136.06, 479.12, 212.31, 487.12, 354.76, 362.76, 8], ["Draw-out base", 136.05, 467.73, 191.0, 475.73, 366.17, 374.17, 8], ["Base for DPX 1600 supplied with", 136.05, 458.31, 253.25, 466.31, 375.58, 383.58, 8], ["\"Debro-lift\" assembled a rigid slide and", 136.06, 450.31, 275.03, 458.31, 383.58, 391.58, 8], ["3P", 78.7, 442.31, 85.71, 448.31, 393.58, 399.58, 6], ["4P", 114.14, 442.31, 121.15, 448.31, 393.58, 399.58, 6], ["handle for drawing-out", 136.06, 442.31, 216.74, 450.31, 391.58, 399.58, 8], ["1", 43.41, 432.89, 47.3, 439.89, 402.0, 409.0, 7], ["265 82", 69.97, 432.89, 94.44, 440.89, 401.0, 409.0, 8], ["265 83", 105.4, 432.89, 129.88, 440.89, 401.0, 409.0, 8], ["Front terminals", 136.06, 432.89, 188.79, 440.89, 401.0, 409.0, 8], ["1", 43.41, 424.89, 47.3, 431.89, 410.0, 417.0, 7], ["265 84", 69.97, 424.89, 94.44, 432.89, 409.0, 417.0, 8], ["265 85", 105.4, 424.89, 129.88, 432.89, 409.0, 417.0, 8], ["Rear terminals", 136.06, 424.89, 187.75, 432.89, 409.0, 417.0, 8], ["Key lock for \"Debro-lift\" mechanism", 136.06, 413.49, 272.85, 421.49, 420.4, 428.4, 8], ["Enable locking of DPX in drawn-out", 136.06, 404.07, 262.91, 412.07, 429.82, 437.82, 8], ["position", 136.06, 396.07, 164.07, 404.07, 437.82, 445.82, 8], ["1", 43.41, 386.65, 47.3, 393.65, 448.24, 455.24, 7], ["265 76", 88.4, 386.65, 112.86, 394.65, 447.24, 455.24, 8], ["One key Ronis for DPX only", 136.05, 386.65, 233.61, 394.65, 447.24, 455.24, 8], ["1", 43.41, 378.65, 47.3, 385.65, 456.24, 463.24, 7], ["265 80", 88.4, 378.65, 112.87, 386.65, 455.24, 463.24, 8], ["Two key Ronis (one key supplied) for", 136.06, 378.65, 266.64, 386.65, 455.24, 463.24, 8], ["motorised DPX or with rotary handle", 136.06, 370.65, 264.87, 378.65, 463.24, 471.24, 8], ["Accessories for \"Debro-lift\" mechanism", 136.05, 359.25, 287.36, 367.25, 474.64, 482.64, 8], ["1", 43.41, 349.83, 47.3, 356.83, 485.06, 492.06, 7], ["265 75", 88.4, 349.83, 112.87, 357.83, 484.06, 492.06, 8], ["Isolated handle for drawing-out", 136.06, 349.83, 247.32, 357.83, 484.06, 492.06, 8], ["1", 43.41, 341.83, 47.3, 348.83, 493.06, 500.06, 7], ["265 74", 88.4, 341.83, 112.87, 349.83, 492.06, 500.06, 8], ["Signalling contact (plugged-in/drawn-out)", 136.06, 341.83, 284.83, 349.83, 492.06, 500.06, 8], ["Supply invertor type", 136.06, 318.71, 222.97, 327.71, 514.18, 523.18, 9], ["A supply invertor type is composed of one", 136.06, 304.48, 288.03, 312.48, 529.41, 537.41, 8], ["plate with interlock for 2 devices", 136.06, 296.48, 250.69, 304.48, 537.41, 545.41, 8], ["1", 43.41, 287.06, 47.3, 294.06, 547.83, 554.83, 7], ["264 10", 88.4, 287.06, 112.87, 295.06, 546.83, 554.83, 8], ["Plate for MCCBs or trip-free switch fixed", 136.06, 287.06, 278.46, 295.06, 546.83, 554.83, 8], ["version", 136.06, 279.06, 161.76, 287.06, 554.83, 562.83, 8], ["1", 43.41, 271.06, 47.3, 278.06, 563.83, 570.83, 7], ["264 05", 88.4, 271.06, 112.86, 279.06, 562.83, 570.83, 8], ["Plate for MCCBs or trip-free switch plug-in", 136.05, 271.06, 286.16, 279.06, 562.83, 570.83, 8], ["and draw-out version", 136.06, 263.06, 211.46, 271.06, 570.83, 578.83, 8], ["Rotary handles", 136.06, 242.58, 201.15, 251.58, 590.31, 599.31, 9], ["Direct on DPX", 136.06, 228.34, 189.32, 236.34, 605.55, 613.55, 8], ["1", 43.41, 218.92, 47.3, 225.92, 615.97, 622.97, 7], ["262 61", 88.4, 218.92, 112.86, 226.92, 614.97, 622.97, 8], ["Standard (black)", 136.05, 218.92, 195.81, 226.92, 614.97, 622.97, 8], ["Vari-depth handle IP 55", 136.06, 207.52, 224.2, 215.52, 626.37, 634.37, 8], ["Comprising: connection rod, bracket,", 136.06, 198.11, 269.04, 206.11, 635.78, 643.78, 8], ["self-adhesive drilling template, mounting", 136.06, 190.11, 280.44, 198.11, 643.78, 651.78, 8], ["accessories and door lock mechanism", 136.06, 182.11, 274.04, 190.11, 651.78, 659.78, 8], ["1", 43.41, 172.69, 47.3, 179.69, 662.2, 669.2, 7], ["262 83", 88.4, 172.69, 112.86, 180.69, 661.2, 669.2, 8], ["Standard (black)", 136.05, 172.69, 195.81, 180.69, 661.2, 669.2, 8], ["1", 43.41, 164.69, 47.3, 171.69, 670.2, 677.2, 7], ["262 84", 88.4, 164.69, 112.87, 172.69, 669.2, 677.2, 8], ["For emergency use (red/yellow)", 136.06, 164.69, 248.8, 172.69, 669.2, 677.2, 8], ["Locking accessories", 136.06, 153.29, 214.77, 161.29, 680.6, 688.6, 8], ["1", 43.41, 143.87, 47.3, 150.87, 691.02, 698.02, 7], ["262 92", 88.4, 143.87, 112.86, 151.87, 690.02, 698.02, 8], ["Eurolocks for vari-depth handle", 136.05, 143.87, 247.6, 151.87, 690.02, 698.02, 8], ["1", 43.41, 135.87, 47.3, 142.87, 699.02, 706.02, 7], ["262 93", 88.4, 135.87, 112.86, 143.87, 698.02, 706.02, 8], ["Profalux for vari-depth handle", 136.05, 135.87, 241.54, 143.87, 698.02, 706.02, 8], ["1", 43.41, 127.87, 47.3, 134.87, 707.02, 714.02, 7], ["262 94", 88.4, 127.87, 112.86, 135.87, 706.02, 714.02, 8], ["Ronis for vari-depth handle", 136.05, 127.87, 232.5, 135.87, 706.02, 714.02, 8], ["1", 43.41, 119.87, 47.3, 126.87, 715.02, 722.02, 7], ["262 25", 88.4, 119.87, 112.86, 127.87, 714.02, 722.02, 8], ["Eurolocks for direct handle", 136.05, 119.87, 231.76, 127.87, 714.02, 722.02, 8], ["Pack", 310.93, 518.16, 324.03, 524.16, 317.73, 323.73, 6], ["Cat.Nos", 361.94, 518.16, 383.55, 524.16, 317.73, 323.73, 6], ["Motor-driven handles", 408.19, 517.36, 499.2, 526.36, 315.53, 324.53, 9], ["Factory assembled", 408.18, 503.12, 480.58, 511.12, 330.77, 338.77, 8], ["Front operated", 408.18, 493.71, 460.54, 501.71, 340.18, 348.18, 8], ["1", 315.53, 484.29, 319.43, 491.29, 350.6, 357.6, 7], ["261 54", 360.52, 484.29, 384.99, 492.29, 349.6, 357.6, 8], ["230 V", 408.19, 484.29, 428.64, 492.29, 349.6, 357.6, 8], ["\u00b1", 428.64, 484.29, 436.96, 492.29, 349.6, 357.6, 8], ["For DPX1600 up to 1250 A", 408.19, 472.89, 506.92, 480.89, 361, 369, 8], ["Front operated", 408.19, 463.47, 460.55, 471.47, 370.42, 378.42, 8], ["1", 315.53, 454.05, 319.43, 461.05, 380.84, 387.84, 7], ["261 24", 360.52, 454.05, 384.99, 462.05, 379.84, 387.84, 8], ["24 V", 408.19, 454.05, 424.19, 462.05, 379.84, 387.84, 8], ["\u00b1", 424.19, 454.05, 432.51, 462.05, 379.84, 387.84, 8], ["/", 432.51, 454.05, 434.74, 462.05, 379.84, 387.84, 8], ["=", 434.74, 454.05, 440.49, 462.05, 379.84, 387.84, 8], ["1", 315.53, 444.64, 319.43, 451.64, 390.25, 397.25, 7], ["261 25", 360.52, 444.64, 384.99, 452.64, 389.25, 397.25, 8], ["48 V", 408.19, 444.64, 424.19, 452.64, 389.25, 397.25, 8], ["\u00b1", 424.19, 444.64, 432.51, 452.64, 389.25, 397.25, 8], ["/", 432.51, 444.64, 434.74, 452.64, 389.25, 397.25, 8], ["=", 434.74, 444.64, 440.49, 452.64, 389.25, 397.25, 8], ["1", 315.53, 435.22, 319.43, 442.22, 399.67, 406.67, 7], ["261 23", 360.52, 435.22, 384.99, 443.22, 398.67, 406.67, 8], ["230 V", 408.19, 435.22, 428.64, 443.22, 398.67, 406.67, 8], ["\u00b1", 428.64, 435.22, 436.96, 443.22, 398.67, 406.67, 8], ["/", 436.96, 435.22, 439.19, 443.22, 398.67, 406.67, 8], ["=", 439.19, 435.22, 444.94, 443.22, 398.67, 406.67, 8], ["For DPX1600 In = 1600 A", 408.19, 423.82, 501.36, 431.82, 410.07, 418.07, 8], ["1", 315.53, 412.98, 319.43, 419.98, 421.91, 428.91, 7], ["261 19", 360.52, 412.98, 384.99, 420.98, 420.91, 428.91, 8], ["24 V", 408.19, 412.98, 424.19, 420.98, 420.91, 428.91, 8], ["\u00b1", 424.19, 412.98, 432.51, 420.98, 420.91, 428.91, 8], ["/", 432.51, 412.98, 434.74, 420.98, 420.91, 428.91, 8], ["=", 434.74, 412.98, 440.49, 420.98, 420.91, 428.91, 8], ["1", 315.53, 403.57, 319.43, 410.57, 431.32, 438.32, 7], ["261 28", 360.52, 403.57, 384.99, 411.57, 430.32, 438.32, 8], ["48 V", 408.19, 403.57, 424.19, 411.57, 430.32, 438.32, 8], ["\u00b1", 424.19, 403.57, 432.51, 411.57, 430.32, 438.32, 8], ["/", 432.51, 403.57, 434.74, 411.57, 430.32, 438.32, 8], ["=", 434.74, 403.57, 440.49, 411.57, 430.32, 438.32, 8], ["1", 315.53, 394.15, 319.43, 401.15, 440.74, 447.74, 7], ["261 27", 360.52, 394.15, 384.99, 402.15, 439.74, 447.74, 8], ["230 V", 408.19, 394.15, 428.64, 402.15, 439.74, 447.74, 8], ["\u00b1", 428.64, 394.15, 436.96, 402.15, 439.74, 447.74, 8], ["/", 436.96, 394.15, 439.19, 402.15, 439.74, 447.74, 8], ["=", 439.19, 394.15, 444.94, 402.15, 439.74, 447.74, 8], ["Locking accessory for motor-driven", 408.19, 382.75, 544.35, 390.75, 451.14, 459.14, 8], ["handles", 408.19, 374.75, 438.42, 382.75, 459.14, 467.14, 8], ["1", 315.53, 365.33, 319.43, 372.33, 469.56, 476.56, 7], ["261 59", 360.52, 365.33, 384.99, 373.33, 468.56, 476.56, 8], ["Ronis locking accessory", 408.19, 365.33, 495.37, 373.33, 468.56, 476.56, 8], ["1", 315.53, 357.33, 319.43, 364.33, 477.56, 484.56, 7], ["261 58", 360.52, 357.33, 384.99, 365.33, 476.56, 484.56, 8], ["Profalux locking accessory", 408.19, 357.33, 504.4, 365.33, 476.56, 484.56, 8], ["Accessories", 408.18, 336.31, 461.21, 345.31, 496.58, 505.58, 9], ["Insulated shields", 408.18, 322.07, 473.22, 330.07, 511.82, 519.82, 8], ["Used to isolate the connections between", 408.18, 312.65, 553.46, 320.65, 521.24, 529.24, 8], ["each pole", 408.18, 304.65, 443.67, 312.65, 529.24, 537.24, 8], ["1", 315.53, 295.24, 319.43, 302.24, 539.65, 546.65, 7], ["262 66", 360.52, 295.24, 384.99, 303.24, 538.65, 546.65, 8], ["Set of 3", 408.19, 295.24, 436.25, 303.24, 538.65, 546.65, 8], ["3P", 350.83, 283.83, 357.84, 289.83, 552.06, 558.06, 6], ["4P", 386.26, 283.83, 393.27, 289.83, 552.06, 558.06, 6], ["Sealable terminal shields", 408.18, 283.83, 504.1, 291.83, 550.06, 558.06, 8], ["1", 315.53, 274.42, 319.43, 281.42, 560.47, 567.47, 7], ["262 64", 342.1, 274.42, 366.57, 282.42, 559.47, 567.47, 8], ["262 65", 377.53, 274.42, 402.0, 282.42, 559.47, 567.47, 8], ["Set of 2", 408.19, 274.42, 436.25, 282.42, 559.47, 567.47, 8], ["Padlock", 408.19, 263.02, 438.73, 271.02, 570.87, 578.87, 8], ["1", 315.53, 253.6, 319.43, 260.6, 581.29, 588.29, 7], ["262 60", 360.52, 253.6, 384.99, 261.6, 580.29, 588.29, 8], ["For locking in \"open\" position", 408.18, 253.6, 510.77, 261.6, 580.29, 588.29, 8], ["Cage terminals", 408.19, 242.2, 465.87, 250.2, 591.69, 599.69, 8], ["1", 315.53, 232.78, 319.43, 239.78, 602.11, 609.11, 7], ["262 69", 360.52, 232.78, 384.99, 240.78, 601.11, 609.11, 8], ["Set of 1 terminal for cables without lug", 408.19, 232.78, 545.64, 240.78, 601.11, 609.11, 8], ["2 x 2 4 0", 408.19, 224.78, 438.87, 232.78, 609.11, 617.11, 8], ["mm", 436.65, 224.78, 449.97, 232.78, 609.11, 617.11, 8], ["2", 449.98, 227.42, 452.56, 232.06, 609.83, 614.47, 4.64], ["for rigid cable or", 454.78, 224.78, 513.66, 232.78, 609.11, 617.11, 8], ["2 x 1 8 5", 408.19, 216.78, 438.88, 224.78, 617.11, 625.11, 8], ["mm", 436.65, 216.78, 449.97, 224.78, 617.11, 625.11, 8], ["2", 449.98, 219.42, 452.56, 224.06, 617.83, 622.47, 4.64], ["for flexible cable", 454.78, 216.78, 513.43, 224.78, 617.11, 625.11, 8], ["1", 315.53, 208.78, 319.43, 215.78, 626.11, 633.11, 7], ["262 70", 360.52, 208.78, 384.99, 216.78, 625.11, 633.11, 8], ["Set of 1 high-capacity terminal for cables", 408.18, 208.78, 555.86, 216.78, 625.11, 633.11, 8], ["without lug", 408.19, 200.78, 446.86, 208.78, 633.11, 641.11, 8], ["4 x 2 4 0", 408.19, 192.78, 438.87, 200.78, 641.11, 649.11, 8], ["mm", 436.65, 192.78, 449.97, 200.78, 641.11, 649.11, 8], ["2", 449.98, 195.42, 452.56, 200.06, 641.83, 646.47, 4.64], ["for rigid cable", 454.78, 192.78, 504.32, 200.78, 641.11, 649.11, 8], ["4 x 1 8 5", 408.19, 184.78, 438.88, 192.78, 649.11, 657.11, 8], ["mm", 436.65, 184.78, 449.97, 192.78, 649.11, 657.11, 8], ["2", 449.98, 187.42, 452.56, 192.06, 649.83, 654.47, 4.64], ["for flexible cable", 454.78, 184.78, 513.43, 192.78, 649.11, 657.11, 8], ["Extended front terminals", 408.19, 173.38, 502.6, 181.38, 660.51, 668.51, 8], ["Set of 4", 408.19, 163.96, 436.25, 171.96, 669.93, 677.93, 8], ["1", 315.53, 154.54, 319.43, 161.54, 680.35, 687.35, 7], ["262 67", 360.52, 154.54, 384.99, 162.54, 679.35, 687.35, 8], ["Short terminals for 630 - 1250 A (2 bars", 408.19, 154.54, 549.52, 162.54, 679.35, 687.35, 8], ["max. per pole)", 408.19, 146.54, 460.19, 154.54, 687.35, 695.35, 8], ["1", 315.53, 138.54, 319.43, 145.54, 696.35, 703.35, 7], ["262 68", 360.52, 138.54, 384.99, 146.54, 695.35, 703.35, 8], ["Long terminals for 1600 A (3 bars max. per", 408.19, 138.54, 561.91, 146.54, 695.35, 703.35, 8], ["pole)", 408.19, 130.54, 426.41, 138.54, 703.35, 711.35, 8], ["3P", 350.83, 119.14, 357.84, 125.14, 716.75, 722.75, 6], ["4P", 386.26, 119.14, 393.27, 125.14, 716.75, 722.75, 6], ["Spreaders", 408.18, 119.14, 447.16, 127.14, 714.75, 722.75, 8], ["1", 315.54, 109.72, 319.43, 116.72, 725.17, 732.17, 7], ["262 73", 342.1, 109.72, 366.57, 117.72, 724.17, 732.17, 8], ["262 74", 377.53, 109.72, 402.0, 117.72, 724.17, 732.17, 8], ["Set of incoming or outgoing spreaders", 408.19, 109.72, 546.68, 117.72, 724.17, 732.17, 8], ["Rear terminals", 408.19, 98.32, 463.88, 106.32, 735.57, 743.57, 8], ["Used to convert the fixed version with front", 408.19, 88.91, 560.42, 96.91, 744.98, 752.98, 8], ["terminals to the fixed version with rear", 408.19, 80.91, 543.35, 88.91, 752.98, 760.98, 8], ["terminals", 408.19, 72.91, 440.91, 80.91, 760.98, 768.98, 8], ["Set of incoming or outgoing rear terminals", 408.19, 64.91, 559.21, 72.91, 768.98, 776.98, 8], ["1", 315.53, 55.49, 319.43, 62.49, 779.4, 786.4, 7], ["263 80", 342.1, 55.49, 366.57, 63.49, 778.4, 786.4, 8], ["263 82", 377.53, 55.49, 402.0, 63.49, 778.4, 786.4, 8], ["Short terminals", 408.19, 55.49, 462.31, 63.49, 778.4, 786.4, 8], ["1", 315.53, 47.49, 319.43, 54.49, 787.4, 794.4, 7], ["263 81", 342.1, 47.49, 366.57, 55.49, 786.4, 794.4, 8], ["263 83", 377.53, 47.49, 402.0, 55.49, 786.4, 794.4, 8], ["Long terminals", 408.19, 47.49, 461.37, 55.49, 786.4, 794.4, 8], ["265 84 (supplied assembled)", 62.4, 542.44, 141.03, 548.44, 293.45, 299.45, 6], ["262 60", 251.83, 542.11, 270.17, 548.11, 293.78, 299.78, 6], ["262 70", 390.03, 541.54, 408.37, 547.54, 294.35, 300.35, 6], ["262 67 + 262 68", 488.98, 542.44, 532.98, 548.44, 293.45, 299.45, 6], ["Red catalogue numbers: New products", 244.82, 33.53, 350.46, 39.53, 802.36, 808.36, 6]];
      const items: PositionedTextItem[] = raw.map(([text, x1, y1, x2, y2, top, bottom, fontSize], index) => ({
        index,
        text,
        x: x1,
        y: y1,
        width: x2 - x1,
        height: y2 - y1,
        top,
        bottom,
        bbox: [x1, y1, x2, y2],
        fontSize,
        fontName: 'Helvetica',
        rotation: 0,
      direction: 'ltr',
      hasEol: false,
      }));
      const tables = reconstructPageTables({ page: 31, width: 595, height: 842, rotation: 0, items });
      expect(tables).toHaveLength(1);
      const allText = tables[0]!.rows.flatMap((r) => r.cells.map((c) => c.text)).join(' ');
      for (const sku of ['262 65', '262 70', '262 74', '265 83', '265 84', '265 85']) {
        expect(allText).toContain(sku);
      }
    });

    it('splits leading full-width narrative prose from a following numbered section heading and commercial table', () => {
      const mkItem = (
        index: number,
        text: string,
        x1: number,
        x2: number,
        top: number,
        bottom: number,
      ): PositionedTextItem => ({
        index,
        text,
        x: x1,
        y: 842 - bottom,
        width: x2 - x1,
        height: bottom - top,
        top,
        bottom,
        bbox: [x1, 842 - bottom, x2, 842 - top],
        fontSize: 8,
        fontName: 'Helvetica',
        rotation: 0,
      direction: 'ltr',
      hasEol: false,
      });

      const items: PositionedTextItem[] = [
        // Leading Section 1. USE full-width narrative prose rows (tight ~2.5 pt line gap)
        mkItem(0, 'Moulded case circuit breakers for industrial', 40, 260, 100, 108),
        mkItem(1, 'distribution and motor protection.', 264, 430, 100, 108),
        mkItem(2, 'Conform to IEC 60947-2 standard with', 40, 240, 110.5, 118.5),
        mkItem(3, 'thermal magnetic trip units.', 244, 390, 110.5, 118.5),
        mkItem(4, 'Can be mounted on symmetrical rail or', 40, 245, 121, 129),
        mkItem(5, 'mounting plate inside enclosures.', 249, 410, 121, 129),
        // 20.3 pt vertical gap before Section 2. RANGE heading (bottom 129 -> top 149.3)
        mkItem(6, '2. RANG', 40, 82, 149.3, 158.3),
        mkItem(7, 'E', 82, 90, 149.3, 158.3),
        mkItem(8, '25 kA', 150, 185, 165, 173),
        mkItem(9, '36 kA', 240, 275, 165, 173),
        mkItem(10, 'In (A)', 40, 75, 177, 185),
        mkItem(11, '3P', 140, 155, 177, 185),
        mkItem(12, '4P', 180, 195, 177, 185),
        mkItem(13, '3P', 230, 245, 177, 185),
        mkItem(14, '4P', 270, 285, 177, 185),
        mkItem(15, '100', 40, 62, 190, 198),
        mkItem(16, '4 202 05', 135, 170, 190, 198),
        mkItem(17, '4 202 08', 175, 210, 190, 198),
        mkItem(18, '4 202 15', 225, 260, 190, 198),
        mkItem(19, '4 202 18', 265, 300, 190, 198),
        mkItem(20, '160', 40, 62, 202, 210),
        mkItem(21, '4 202 06', 135, 170, 202, 210),
        mkItem(22, '4 202 09', 175, 210, 202, 210),
        mkItem(23, '4 202 16', 225, 260, 202, 210),
        mkItem(24, '4 202 19', 265, 300, 202, 210),
      ];

      const tables = reconstructPageTables({ page: 1, width: 595, height: 842, rotation: 0, items });
      expect(tables).toHaveLength(1);
      const allText = tables[0]!.rows.flatMap((r) => r.cells.map((c) => c.text)).join(' ');
      expect(allText).not.toContain('Moulded case circuit breakers');
      expect(allText).not.toContain('Conform to IEC 60947-2');
      expect(allText).toContain('In (A)');
      expect(allText).toContain('25 kA');
      expect(allText).toContain('36 kA');
      expect(allText).toContain('3P');
      expect(allText).toContain('4P');
      expect(allText).toContain('4 202 05');
      expect(allText).toContain('4 202 15');
    });

    it('does not split a normal table containing full-width banner rows', () => {
      const mkItem = (
        index: number,
        text: string,
        x1: number,
        x2: number,
        top: number,
        bottom: number,
      ): PositionedTextItem => ({
        index,
        text,
        x: x1,
        y: 842 - bottom,
        width: x2 - x1,
        height: bottom - top,
        top,
        bottom,
        bbox: [x1, 842 - bottom, x2, 842 - top],
        fontSize: 8,
        fontName: 'Helvetica',
        rotation: 0,
      direction: 'ltr',
      hasEol: false,
      });

      const items: PositionedTextItem[] = [
        mkItem(0, 'In (A)', 40, 75, 100, 108),
        mkItem(1, '3P', 140, 155, 100, 108),
        mkItem(2, '4P', 210, 225, 100, 108),
        mkItem(3, 'Thermal magnetic trip unit version for', 40, 260, 114, 122),
        mkItem(4, 'standard industrial distribution', 264, 410, 114, 122),
        mkItem(5, '100', 40, 62, 128, 136),
        mkItem(6, '4 202 05', 135, 170, 128, 136),
        mkItem(7, '4 202 08', 205, 240, 128, 136),
        mkItem(8, '160', 40, 62, 140, 148),
        mkItem(9, '4 202 06', 135, 170, 140, 148),
        mkItem(10, '4 202 09', 205, 240, 140, 148),
      ];

      const tables = reconstructPageTables({ page: 1, width: 595, height: 842, rotation: 0, items });
      expect(tables).toHaveLength(1);
      const allText = tables[0]!.rows.flatMap((r) => r.cells.map((c) => c.text)).join(' ');
      expect(allText).toContain('4 202 05');
      expect(allText).toContain('4 202 09');
    });

    it('does not split a table when a numbered heading appears after tabular data rows', () => {
      const mkItem = (
        index: number,
        text: string,
        x1: number,
        x2: number,
        top: number,
        bottom: number,
      ): PositionedTextItem => ({
        index,
        text,
        x: x1,
        y: 842 - bottom,
        width: x2 - x1,
        height: bottom - top,
        top,
        bottom,
        bbox: [x1, 842 - bottom, x2, 842 - top],
        fontSize: 8,
        fontName: 'Helvetica',
        rotation: 0,
      direction: 'ltr',
      hasEol: false,
      });

      const items: PositionedTextItem[] = [
        mkItem(0, 'In (A)', 40, 75, 100, 108),
        mkItem(1, '3P', 140, 155, 100, 108),
        mkItem(2, '4P', 210, 225, 100, 108),
        mkItem(3, '100', 40, 62, 114, 122),
        mkItem(4, '4 202 05', 135, 170, 114, 122),
        mkItem(5, '4 202 08', 205, 240, 114, 122),
        // 20.3 pt gap before a numbered sub-heading inside the table
        mkItem(6, '2. ACCESSORIES', 40, 130, 142.3, 150.3),
        mkItem(7, '160', 40, 62, 156, 164),
        mkItem(8, '4 202 06', 135, 170, 156, 164),
        mkItem(9, '4 202 09', 205, 240, 156, 164),
      ];

      const tables = reconstructPageTables({ page: 1, width: 595, height: 842, rotation: 0, items });
      expect(tables).toHaveLength(1);
      const allText = tables[0]!.rows.flatMap((r) => r.cells.map((c) => c.text)).join(' ');
      expect(allText).toContain('4 202 05');
      expect(allText).toContain('4 202 06');
    });

    it('splits leading full-width narrative prose when the numbered section heading is glyph-split into single characters', () => {
      const mkItem = (
        index: number,
        text: string,
        x1: number,
        x2: number,
        top: number,
        bottom: number,
      ): PositionedTextItem => ({
        index,
        text,
        x: x1,
        y: 842 - bottom,
        width: x2 - x1,
        height: bottom - top,
        top,
        bottom,
        bbox: [x1, 842 - bottom, x2, 842 - top],
        fontSize: 8,
        fontName: 'Helvetica',
        rotation: 0,
      direction: 'ltr',
      hasEol: false,
      });

      const items: PositionedTextItem[] = [
        mkItem(0, 'order to offer the correct answer for different project needs.', 36.96, 246.07, 356.4, 364.44),
        mkItem(1, 'DPX3 platform provide a complete project approach in premium', 36.96, 263.01, 370.32, 378.36),
        mkItem(2, 'market segment, offering a range completely suitable for medium', 36.96, 267.45, 384.24, 392.28),
        mkItem(3, 'power application with high performance breakers in compact', 36.96, 254.47, 398.28, 406.32),
        mkItem(4, 'dimensions and at a competitive costs.', 36.96, 176.71, 412.2, 420.24),
        // Exact 7-item glyph-split heading "2. RANGE" across 20.28 pt gap
        mkItem(5, '2', 37.08, 42.08, 440.52, 449.52),
        mkItem(6, '.', 42.12, 44.62, 440.52, 449.52),
        mkItem(7, 'R', 47.16, 53.65, 440.52, 449.52),
        mkItem(8, 'A', 53.64, 59.64, 440.52, 449.52),
        mkItem(9, 'N', 59.64, 66.13, 440.52, 449.52),
        mkItem(10, 'G', 66.12, 73.12, 440.52, 449.52),
        mkItem(11, 'E', 73.08, 79.08, 440.52, 449.52),
        mkItem(12, '25 kA', 150, 185, 465, 473),
        mkItem(13, '36 kA', 240, 275, 465, 473),
        mkItem(14, 'In (A)', 40, 75, 477, 485),
        mkItem(15, '3P', 140, 155, 477, 485),
        mkItem(16, '4P', 180, 195, 477, 485),
        mkItem(17, '3P', 230, 245, 477, 485),
        mkItem(18, '4P', 270, 285, 477, 485),
        mkItem(19, '100', 40, 62, 490, 498),
        mkItem(20, '4 202 05', 135, 170, 490, 498),
        mkItem(21, '4 202 15', 175, 210, 490, 498),
        mkItem(22, '4 202 35', 225, 260, 490, 498),
        mkItem(23, '4 202 45', 265, 300, 490, 498),
      ];

      const tables = reconstructPageTables({ page: 1, width: 595, height: 842, rotation: 0, items });
      expect(tables).toHaveLength(1);
      const allText = tables[0]!.rows.flatMap((r) => r.cells.map((c) => c.text)).join(' ');
      expect(allText).not.toContain('order to offer');
      expect(allText).not.toContain('dimensions and at a competitive costs');
      expect(allText).toContain('In (A)');
      expect(allText).toContain('25 kA');
      expect(allText).toContain('36 kA');
      expect(allText).toContain('4 202 05');
      expect(allText).toContain('4 202 45');
    });

    it('splits leading full-width narrative prose when a prose row has superscripted multi-item tokens (dataRowCount > 0)', () => {
      const mkItem = (
        index: number,
        text: string,
        x1: number,
        x2: number,
        top: number,
        bottom: number,
      ): PositionedTextItem => ({
        index,
        text,
        x: x1,
        y: 842 - bottom,
        width: x2 - x1,
        height: bottom - top,
        top,
        bottom,
        bbox: [x1, 842 - bottom, x2, 842 - top],
        fontSize: 8,
        fontName: 'Helvetica',
        rotation: 0,
      direction: 'ltr',
      hasEol: false,
      });

      const items: PositionedTextItem[] = [
        mkItem(0, 'order to offer the correct answer for different project needs.', 36.96, 246.07, 356.4, 364.44),
        // Real-PDF 3-item superscripted row (increments dataRowCount to 1)
        mkItem(1, 'DPX', 36.96, 53.48, 370.32, 378.36),
        mkItem(2, '3', 53.52, 56.32, 371.28, 376.32),
        mkItem(3, 'platform provide a complete project approach in premium', 60.72, 263.01, 370.32, 378.36),
        mkItem(4, 'market segment, offering a range completely suitable for medium', 36.96, 267.45, 384.24, 392.28),
        mkItem(5, 'power application with high performance breakers in compact', 36.96, 254.47, 398.28, 406.32),
        mkItem(6, 'dimensions and at a competitive costs.', 36.96, 176.71, 412.2, 420.24),
        // Exact 7-item glyph-split heading "2. RANGE" across 20.28 pt gap
        mkItem(7, '2', 37.08, 42.08, 440.52, 449.52),
        mkItem(8, '.', 42.12, 44.62, 440.52, 449.52),
        mkItem(9, 'R', 47.16, 53.65, 440.52, 449.52),
        mkItem(10, 'A', 53.64, 59.64, 440.52, 449.52),
        mkItem(11, 'N', 59.64, 66.13, 440.52, 449.52),
        mkItem(12, 'G', 66.12, 73.12, 440.52, 449.52),
        mkItem(13, 'E', 73.08, 79.08, 440.52, 449.52),
        mkItem(14, '25 kA', 150, 185, 465, 473),
        mkItem(15, '36 kA', 240, 275, 465, 473),
        mkItem(16, 'In (A)', 40, 75, 477, 485),
        mkItem(17, '3P', 140, 155, 477, 485),
        mkItem(18, '4P', 180, 195, 477, 485),
        mkItem(19, '3P', 230, 245, 477, 485),
        mkItem(20, '4P', 270, 285, 477, 485),
        mkItem(21, '100', 40, 62, 490, 498),
        mkItem(22, '4 202 05', 135, 170, 490, 498),
        mkItem(23, '4 202 15', 175, 210, 490, 498),
        mkItem(24, '4 202 35', 225, 260, 490, 498),
        mkItem(25, '4 202 45', 265, 300, 490, 498),
      ];

      const tables = reconstructPageTables({ page: 1, width: 595, height: 842, rotation: 0, items });
      expect(tables).toHaveLength(1);
      const allText = tables[0]!.rows.flatMap((r) => r.cells.map((c) => c.text)).join(' ');
      expect(allText).not.toContain('order to offer');
      expect(allText).not.toContain('platform provide');
      expect(allText).toContain('In (A)');
      expect(allText).toContain('25 kA');
      expect(allText).toContain('36 kA');
      expect(allText).toContain('4 202 05');
      expect(allText).toContain('4 202 45');
    });

    it('does not split a block containing a tabular-header hint or narrow/short row before a numbered heading', () => {
      const mkItem = (
        index: number,
        text: string,
        x1: number,
        x2: number,
        top: number,
        bottom: number,
      ): PositionedTextItem => ({
        index,
        text,
        x: x1,
        y: 842 - bottom,
        width: x2 - x1,
        height: bottom - top,
        top,
        bottom,
        bbox: [x1, 842 - bottom, x2, 842 - top],
        fontSize: 8,
        fontName: 'Helvetica',
        rotation: 0,
      direction: 'ltr',
      hasEol: false,
      });

      // Block with a tabular-header hint ("3P") and a short/narrow row
      const items: PositionedTextItem[] = [
        mkItem(0, 'Moulded case circuit breakers 3P 4P version', 40, 260, 100, 108),
        mkItem(1, 'Short note', 40, 90, 114, 122),
        mkItem(2, '2. RANGE', 40, 100, 142.3, 150.3),
        mkItem(3, 'In (A)', 40, 75, 156, 164),
        mkItem(4, '3P', 140, 155, 156, 164),
        mkItem(5, '100', 40, 62, 170, 178),
        mkItem(6, '4 202 05', 135, 170, 170, 178),
      ];

      const tables = reconstructPageTables({ page: 1, width: 595, height: 842, rotation: 0, items });
      expect(tables).toHaveLength(1);
      const allText = tables[0]!.rows.flatMap((r) => r.cells.map((c) => c.text)).join(' ');
      expect(allText).toContain('Moulded case circuit breakers');
      expect(allText).toContain('4 202 05');
    });

    it('recognizes a 4th-row column header (In (A) | 3P | 4P) after a 3-row title/family/group stack and stops at commercial data rows', () => {
      const mkItem = (
        index: number,
        text: string,
        x1: number,
        x2: number,
        top: number,
        bottom: number,
        fontSize = 6.7,
      ): PositionedTextItem => ({
        index,
        text,
        x: x1,
        y: 842 - bottom,
        width: x2 - x1,
        height: bottom - top,
        top,
        bottom,
        bbox: [x1, 842 - bottom, x2, 842 - top],
        fontSize,
        fontName: 'Helvetica',
        rotation: 0,
      direction: 'ltr',
      hasEol: false,
      });

      // Exact P1-T2 structure: R00 section heading, R01 family heading, R02 25 kA / 36 kA group, R03 In (A) | 3P | 4P | 3P | 4P, R04+ commercial data
      const items: PositionedTextItem[] = [
        mkItem(0, '2. RANG', 37, 73, 440, 449, 9),
        mkItem(1, 'E', 73, 79, 440, 449, 9),
        mkItem(2, 'Circuit breakers', 37, 93, 455, 464, 9),
        mkItem(3, '25 kA', 100, 120, 470, 477, 6.7),
        mkItem(4, '36 kA', 165, 185, 470, 477, 6.7),
        mkItem(5, 'In (A)', 40, 62, 482, 489, 6.7),
        mkItem(6, '3P', 85, 94, 482, 489, 6.7),
        mkItem(7, '4P', 120, 129, 482, 489, 6.7),
        mkItem(8, '3P', 155, 164, 482, 489, 6.7),
        mkItem(9, '4P', 190, 199, 482, 489, 6.7),
        mkItem(10, '100', 40, 55, 495, 502, 6.7),
        mkItem(11, '4 202 05', 80, 105, 495, 502, 6.7),
        mkItem(12, '4 202 15', 115, 140, 495, 502, 6.7),
        mkItem(13, '4 202 35', 150, 175, 495, 502, 6.7),
        mkItem(14, '4 202 45', 185, 210, 495, 502, 6.7),
        // Later numeric data row containing header-like words ("current", "type")
        mkItem(15, '160', 40, 55, 507, 514, 6.7),
        mkItem(16, '4 202 07', 80, 105, 507, 514, 6.7),
        mkItem(17, '4 202 17', 115, 140, 507, 514, 6.7),
        mkItem(18, 'current type', 150, 195, 507, 514, 6.7),
      ];

      const tables = reconstructPageTables({ page: 1, width: 595, height: 842, rotation: 0, items });
      expect(tables).toHaveLength(1);
      const t = tables[0]!;
      expect(t.headerRowIndices).toContain(3);
      expect(t.rows[3]!.isHeaderCandidate).toBe(true);
      expect(t.rows[4]!.isHeaderCandidate).toBe(false);
      expect(t.rows[5]!.isHeaderCandidate).toBe(false);
    });

    it('does not promote a commercial data row with numeric current and SKU-like cells or a P1-T3 style header', () => {
      const mkItem = (
        index: number,
        text: string,
        x1: number,
        x2: number,
        top: number,
        bottom: number,
        fontSize = 7,
      ): PositionedTextItem => ({
        index,
        text,
        x: x1,
        y: 842 - bottom,
        width: x2 - x1,
        height: bottom - top,
        top,
        bottom,
        bbox: [x1, 842 - bottom, x2, 842 - top],
        fontSize,
        fontName: 'Helvetica',
        rotation: 0,
      direction: 'ltr',
      hasEol: false,
      });

      const items: PositionedTextItem[] = [
        mkItem(0, 'Switches', 40, 80, 100, 109, 9),
        mkItem(1, 'In (A)', 40, 62, 114, 121, 7),
        mkItem(2, '3P', 90, 100, 114, 121, 7),
        mkItem(3, '4P', 130, 140, 114, 121, 7),
        mkItem(4, '250', 40, 55, 127, 134, 7),
        mkItem(5, '4 202 99', 85, 110, 127, 134, 7),
        mkItem(6, '4 203 00', 125, 150, 127, 134, 7),
        mkItem(7, '250', 40, 55, 139, 146, 7),
        mkItem(8, 'current rating 3P', 85, 155, 139, 146, 7),
      ];

      const tables = reconstructPageTables({ page: 1, width: 595, height: 842, rotation: 0, items });
      expect(tables).toHaveLength(1);
      const t = tables[0]!;
      expect(t.headerRowIndices).toEqual([0, 1]);
      expect(t.rows[2]!.isHeaderCandidate).toBe(false);
      expect(t.rows[3]!.isHeaderCandidate).toBe(false);
    });
  });

  describe('Phase 2.98 — Paired-SKU Splitting & Standalone Catalog-Code Column Boundaries', () => {
    const mkItem = (
      index: number,
      text: string,
      x1: number,
      x2: number,
      top: number,
      bottom: number,
      fontSize = 7,
      overrides: Partial<PdfTextItem> = {},
    ): PdfTextItem => ({
      index,
      text,
      x: x1,
      y: 842 - bottom,
      width: x2 - x1,
      height: bottom - top,
      top,
      bottom,
      bbox: [x1, 842 - bottom, x2, 842 - top],
      fontSize,
      fontName: 'Helvetica',
      rotation: 0,
      direction: 'ltr',
      hasEol: false,
      ...overrides,
    });

    it('splits wide coalesced paired 6-digit catalog SKUs while rejecting malformed, numeric, and wide prose items', () => {
      const items: PdfTextItem[] = [
        mkItem(0, '420 040 420 050', 67.41, 130.99, 485, 492), // valid wide paired SKU (63.58 pt)
        mkItem(1, '420 040 420 050', 67.41, 105.0, 495, 502),  // too narrow (37.59 pt) -> reject split
        mkItem(2, '420 040 420', 67.41, 130.99, 505, 512),      // malformed (3-3 + 3) -> reject split
        mkItem(3, '16 25 40 63 80', 67.41, 140.0, 515, 522),    // ordinary numeric text -> reject split
        mkItem(4, 'Thermal adjustable from 0,8 to 1 In', 136, 260, 525, 532), // wide prose -> reject split
        mkItem(5, '420 040 420 050', 67.41, 130.99, 535, 542, 7, { rotation: 90 }), // rotated -> reject split
      ];

      const split = splitPairedSkuTextItems(items);
      expect(split).toHaveLength(7);
      expect(split[0]!.text).toBe('420 040');
      expect(split[0]!.bbox[0]).toBeCloseTo(67.41, 2);
      expect(split[0]!.bbox[2]).toBeLessThan(98);
      expect(split[1]!.text).toBe('420 050');
      expect(split[1]!.bbox[0]).toBeGreaterThan(100);
      expect(split[1]!.bbox[2]).toBeCloseTo(130.99, 2);
      expect(split[0]!.index).toBe(0);
      expect(split[1]!.index).toBe(0);

      // Unchanged items
      expect(split.slice(2).map((i) => i.text)).toEqual([
        '420 040 420 050',
        '420 040 420',
        '16 25 40 63 80',
        'Thermal adjustable from 0,8 to 1 In',
        '420 040 420 050',
      ]);
    });

    it('preserves 4-column Pack | 3P | 4P | In(A) boundaries across 4.7-5.4 pt gutters and continues merging ordinary prose', () => {
      const items: PdfTextItem[] = [
        mkItem(0, 'Pack', 38.52, 52.18, 346, 353),
        mkItem(1, 'Cat.Nos', 87.94, 110.49, 346, 353),
        mkItem(2, 'MCCBs - fixed version', 136.06, 232.39, 346, 353),
        mkItem(3, '3P', 78.61, 85.80, 400, 407),
        mkItem(4, '4P', 112.66, 119.78, 400, 407),
        mkItem(5, 'In (A)', 136.06, 150.73, 400, 407),
        // Row 1: separate 3P, 4P, In(A) with 4.99 pt and 5.41 pt gutters
        mkItem(6, '1', 43.41, 47.30, 407, 414),
        mkItem(7, '420 000', 67.34, 96.93, 407, 414),
        mkItem(8, '420 010', 101.92, 130.65, 407, 414),
        mkItem(9, '16', 136.06, 144.78, 407, 414),
        // Row 2: coalesced 3P+4P item + In(A)
        mkItem(10, '1', 43.41, 47.30, 415, 422),
        mkItem(11, '420 040 420 050', 67.41, 130.98, 415, 422),
        mkItem(12, '25', 136.06, 144.96, 415, 422),
        // Row 3: ordinary prose fragments separated by 4.0 pt must still merge
        mkItem(13, '16 A', 136.06, 152.0, 423, 430),
        mkItem(14, 'and 25 A', 156.0, 190.0, 423, 430),
      ];

      const tables = reconstructPageTables({ page: 28, width: 595.28, height: 841.89, rotation: 0, items });
      expect(tables).toHaveLength(1);
      const t = tables[0]!;
      expect(t.columns).toHaveLength(4);

      const headerRow = t.rows.find((r) => r.cells.some((c) => c.text === '3P'))!;
      expect(headerRow.cells.find((c) => c.columnIndex === 1)?.text).toBe('3P');
      expect(headerRow.cells.find((c) => c.columnIndex === 2)?.text).toBe('4P');
      expect(headerRow.cells.find((c) => c.columnIndex === 3)?.text).toBe('In (A)');

      const row1 = t.rows.find((r) => r.cells.some((c) => c.text === '420 000'))!;
      expect(row1.cells.find((c) => c.columnIndex === 0)?.text).toBe('1');
      expect(row1.cells.find((c) => c.columnIndex === 1)?.text).toBe('420 000');
      expect(row1.cells.find((c) => c.columnIndex === 2)?.text).toBe('420 010');
      expect(row1.cells.find((c) => c.columnIndex === 3)?.text).toBe('16');

      const row2 = t.rows.find((r) => r.cells.some((c) => c.text === '420 040'))!;
      expect(row2.cells.find((c) => c.columnIndex === 1)?.text).toBe('420 040');
      expect(row2.cells.find((c) => c.columnIndex === 2)?.text).toBe('420 050');
      expect(row2.cells.find((c) => c.columnIndex === 3)?.text).toBe('25');

      const proseRow = t.rows.find((r) => r.cells.some((c) => c.text.includes('16 A')))!;
      expect(proseRow.cells.find((c) => c.columnIndex === 3)?.text).toBe('16 A and 25 A');
    });
  });
});