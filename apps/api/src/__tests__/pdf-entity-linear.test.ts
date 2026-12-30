import { describe, expect, it } from 'vitest';
import {
  assembleLinearContinuations,
  type LinearAssemblerInput,
  type LinearInputCell,
  type LinearInputRow,
} from '../services/extract/pdf-entity-linear.js';
import type { ColumnClassification } from '../services/extract/pdf-table-classifier.js';
import type { TableColumnBoundary } from '../services/extract/pdf-tables-geometry.js';

function makeCol(index: number, left: number, right: number): TableColumnBoundary {
  return {
    index,
    minX: left + 2,
    maxX: right - 2,
    boundaryLeft: left,
    boundaryRight: right,
  };
}

function makeColClass(
  columnIndex: number,
  role: ColumnClassification['role'],
  headerText = ''
): ColumnClassification {
  return {
    tableIndex: 0,
    columnIndex,
    headerText,
    headerItemIndices: [],
    role,
    attributeKey: null,
    variantModifiers: [],
    confidence: 0.9,
    isAmbiguous: false,
    evidence: [],
    warnings: [],
    dataCellSummary: {
      totalCells: 1,
      populatedCells: 1,
      sampleValues: [],
    },
  };
}

function makeCell(
  columnIndex: number,
  text: string,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  cellId?: string,
  itemIndices: number[] = []
): LinearInputCell {
  return {
    columnIndex,
    cellId,
    text,
    bbox: [x1, y1, x2, y2],
    colSpan: 1,
    itemIndices,
  };
}

function makeRow(
  rowIndex: number,
  role: LinearInputRow['role'],
  cells: LinearInputCell[],
  y1: number,
  y2: number,
  overrides: Partial<LinearInputRow> = {}
): LinearInputRow {
  const rawText = cells
    .map((c) => c.text.trim())
    .filter(Boolean)
    .join(' | ');
  const x1 = cells.length > 0 ? Math.min(...cells.map((c) => c.bbox?.[0] ?? 50)) : 50;
  const x2 = cells.length > 0 ? Math.max(...cells.map((c) => c.bbox?.[2] ?? 500)) : 500;
  return {
    rowId: `T1-R${rowIndex}`,
    rowIndex,
    tableId: 'T1',
    sectionId: 'S1',
    role,
    rawText,
    bbox: [x1, y1, x2, y2],
    cells,
    ...overrides,
  };
}

const STANDARD_COLS: TableColumnBoundary[] = [
  makeCol(0, 40, 120),  // SKU
  makeCol(1, 130, 420), // Description
  makeCol(2, 430, 540), // Specification
];

const STANDARD_COL_CLASS: ColumnClassification[] = [
  makeColClass(0, 'sku', 'Cat. No.'),
  makeColClass(1, 'unknown', 'Description'),
  makeColClass(2, 'specification', 'Rating'),
];

describe('LinearContinuationAssembler (Module A)', () => {
  describe('Positive Cases', () => {
    it('1. attaches a valid continuation directly beneath a single product anchor (Legrand-22-T2-R5 -> R6) and rejects trailing R7 Shunt releases', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 22,
        tableIndex: 2,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(
            5,
            'data',
            [
              makeCell(0, '421 048', 45, 500, 100, 512, 'R5-C0', [10]),
              makeCell(1, 'Signalling contact plugged-in / drawn-out (for DPX', 135, 500, 415, 512, 'R5-C1', [11]),
            ],
            500,
            512,
            { rowId: 'Legrand-22-T2-R5' }
          ),
          makeRow(
            6,
            'unknown',
            [makeCell(1, 'plug-in version)', 135, 486, 220, 498, 'R6-C1', [12])],
            486,
            498,
            { rowId: 'Legrand-22-T2-R6' }
          ),
          makeRow(
            7,
            'unknown',
            [makeCell(1, 'Shunt releases', 135, 472, 230, 484, 'R7-C1', [13])],
            472,
            484,
            { rowId: 'Legrand-22-T2-R7' }
          ),
        ],
      };

      const res = assembleLinearContinuations(input);
      expect(res.entities).toHaveLength(1);
      const entity = res.entities[0]!;
      expect(entity.explicitSku).toBe('421 048');
      expect(entity.assemblyStatus).toBe('multi_row_assembled');
      expect(entity.acceptedContinuations).toHaveLength(1);
      expect(entity.acceptedContinuations[0]!.rowId).toBe('Legrand-22-T2-R6');
      expect(entity.rejectedCandidates.some((r) => r.rowId === 'Legrand-22-T2-R7' && r.reasonCode === 'SUBHEADER_OR_CATEGORY_TITLE')).toBe(true);
      expect(entity.assembledDescription).toContain('Signalling contact plugged-in / drawn-out (for DPX\nplug-in version)');
      // Raw anchor cells preserved losslessly
      expect(entity.rawAnchorCells[1]!.text).toBe('Signalling contact plugged-in / drawn-out (for DPX');
    });

    it('2. attaches a 2-line multiline description with compatible geometry', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [
            makeCell(0, '140G-H-RMX', 45, 600, 115, 612, 'R0-C0', [1]),
            makeCell(1, 'Rotary operating mechanism with', 135, 600, 380, 612, 'R0-C1', [2]),
          ], 600, 612),
          makeRow(1, 'unknown', [
            makeCell(1, 'external handle and', 135, 586, 280, 598, 'R1-C1', [3]),
          ], 586, 598),
          makeRow(2, 'unknown', [
            makeCell(1, 'adjustable shaft.', 135, 572, 260, 584, 'R2-C1', [4]),
          ], 572, 584),
        ],
      };

      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(2);
      expect(res.entities[0]!.assembledDescription).toBe(
        '140G-H-RMX | Rotary operating mechanism with\nexternal handle and\nadjustable shaft.'
      );
    });

    it('3. attaches a technical attribute in a compatible specification column', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [
            makeCell(0, 'PDG1X3T125', 45, 600, 115, 612),
            makeCell(1, 'Standard terminal kit', 135, 600, 300, 612),
          ], 600, 612),
          makeRow(1, 'unknown', [
            makeCell(2, '125 A / 600 V', 435, 586, 520, 598),
          ], 586, 598),
        ],
      };

      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(1);
      expect(res.entities[0]!.acceptedContinuations[0]!.evidence.associationType).toBe('technical_attribute');
      expect(res.entities[0]!.assembledAttributes[0]!.text).toBe('125 A / 600 V');
    });

    it('4. attaches a valid continuation fragmented across non-SKU cells', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [
            makeCell(0, '194R-S1', 45, 600, 110, 612),
            makeCell(1, 'Operating shaft assembly', 135, 600, 310, 612),
          ], 600, 612),
          makeRow(1, 'unknown', [
            makeCell(1, 'steel rod', 135, 586, 210, 598),
            makeCell(2, '305 mm', 435, 586, 500, 598),
          ], 586, 598),
        ],
      };

      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(1);
      expect(res.entities[0]!.acceptedContinuations[0]!.evidence.associationType).toBe('fragmented_text_continuation');
    });

    it('5. attaches a valid bullet attribute with clear anchor association', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 90,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [
            makeCell(0, '140G-K-NVM12B', 45, 600, 118, 612),
            makeCell(1, 'Variable depth mechanism', 135, 600, 320, 612),
          ], 600, 612),
          makeRow(1, 'unknown', [
            makeCell(1, '• Includes NFPA 79 internal defeat mechanism', 135, 586, 410, 598),
          ], 586, 598),
        ],
      };

      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(1);
      expect(res.entities[0]!.acceptedContinuations[0]!.evidence.associationType).toBe('bullet_continuation');
    });

    it('6. preserves full provenance and structured evidence without fabricated confidence scores', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 22,
        tableIndex: 2,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(5, 'data', [
            makeCell(0, '421 048', 45, 500, 100, 512, 'C-SKU', [100]),
            makeCell(1, 'Contact (for', 135, 500, 250, 512, 'C-DESC', [101]),
          ], 500, 512, { rowId: 'R5' }),
          makeRow(6, 'unknown', [
            makeCell(1, 'plug-in)', 135, 486, 200, 498, 'C-CONT', [102]),
          ], 486, 498, { rowId: 'R6' }),
        ],
      };

      const res = assembleLinearContinuations(input);
      const ev = res.entities[0]!.acceptedContinuations[0]!.evidence;
      expect(ev.anchorRowId).toBe('R5');
      expect(ev.sourceRowId).toBe('R6');
      expect(ev.tableId).toBe('T1');
      expect(ev.sectionId).toBe('S1');
      expect(ev.sourceCellIds).toEqual(['C-CONT']);
      expect(ev.provenanceLocator.itemIndices).toEqual([102]);
      expect(ev.guardsEvaluated.length).toBeGreaterThanOrEqual(8);
      expect((ev as unknown as Record<string, unknown>).confidence).toBeUndefined();
    });
  });

  describe('Negative Cases (7–24)', () => {
    it('7. rejects subcategory title immediately after product anchor', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 22,
        tableIndex: 2,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(5, 'data', [
            makeCell(0, '421 059', 45, 500, 100, 512),
            makeCell(1, 'For plug-in and draw-out version', 135, 500, 350, 512),
          ], 500, 512),
          makeRow(6, 'unknown', [
            makeCell(1, 'Rotary handles', 135, 486, 240, 498),
          ], 486, 498),
          makeRow(7, 'data', [
            makeCell(0, '421 000', 45, 470, 100, 482),
            makeCell(1, 'Standard handle', 135, 470, 260, 482),
          ], 470, 482),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('SUBHEADER_OR_CATEGORY_TITLE');
    });

    it('8. rejects mid-table column header', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T3',
        page: 29,
        tableIndex: 3,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(5, 'data', [
            makeCell(0, 'PDG1XDINM3P', 45, 500, 115, 512),
            makeCell(1, 'Metal DIN rail adapter', 135, 500, 300, 512),
          ], 500, 512),
          makeRow(6, 'unknown', [
            makeCell(1, 'Description', 135, 486, 220, 498),
            makeCell(2, 'Catalog Number', 435, 486, 530, 498),
          ], 486, 498),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('MID_TABLE_COLUMN_HEADER');
    });

    it('9. rejects footnote', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 26,
        tableIndex: 2,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, 'PDG1X3T125', 45, 500, 115, 512)], 500, 512),
          makeRow(1, 'footnote', [makeCell(1, '* Certified to UL 489.', 135, 486, 320, 498)], 486, 498),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('FOOTNOTE_OR_NOTE_PROSE');
    });

    it('10. rejects application note even when role is unknown', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 26,
        tableIndex: 2,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, 'PDG1X3T125', 45, 500, 115, 512)], 500, 512),
          makeRow(1, 'unknown', [
            makeCell(1, 'Control wire tabs can be installed with terminals listed above.', 135, 486, 410, 498),
          ], 486, 498),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('FOOTNOTE_OR_NOTE_PROSE');
    });

    it('11. terminates immediately on intervening SKU and never attaches retrospectively', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '140G-H-RMX', 45, 600, 115, 612), makeCell(1, 'Handle A', 135, 600, 250, 612)], 600, 612),
          makeRow(1, 'data', [makeCell(0, '140G-K-RMX', 45, 586, 115, 598), makeCell(1, 'Handle B (with', 135, 586, 260, 598)], 586, 598),
          makeRow(2, 'unknown', [makeCell(1, 'extra shaft)', 135, 572, 240, 584)], 572, 584),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[1]!.acceptedContinuations).toHaveLength(1);
      expect(res.entities[1]!.acceptedContinuations[0]!.rowId).toBe('T1-R2');
    });

    it('12. rejects cross-table association attempt', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '140G-H-RMX', 45, 600, 115, 612)], 600, 612, { tableId: 'T1' }),
          makeRow(1, 'unknown', [makeCell(1, 'extra text', 135, 586, 240, 598)], 586, 598, { tableId: 'T2' }),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('CROSS_TABLE_BOUNDARY');
    });

    it('13. rejects cross-section association attempt', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '140G-H-RMX', 45, 600, 115, 612)], 600, 612, { sectionId: 'S1' }),
          makeRow(1, 'unknown', [makeCell(1, 'extra text', 135, 586, 240, 598)], 586, 598, { sectionId: 'S2' }),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('CROSS_SECTION_BOUNDARY');
    });

    it('14. rejects incompatible column geometry (X-bounds outside target column)', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '140G-H-RMX', 45, 600, 115, 612)], 600, 612),
          makeRow(1, 'unknown', [makeCell(1, 'misaligned text', 450, 586, 535, 598)], 586, 598),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('INCOMPATIBLE_COLUMN_GEOMETRY');
    });

    it('15. rejects missing geometry (null or [0,0,0,0] bbox)', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '140G-H-RMX', 45, 600, 115, 612)], 600, 612),
          makeRow(1, 'unknown', [makeCell(1, 'no bbox text', 135, 586, 250, 598)], 586, 598, { bbox: [0, 0, 0, 0] }),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('MISSING_OR_UNRELIABLE_GEOMETRY');
    });

    it('16. rejects when multiple eligible anchors are equidistant', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, 'SKU-100A', 45, 600, 115, 612), makeCell(1, 'Breaker 1', 135, 600, 250, 612)], 600, 612),
          makeRow(1, 'unknown', [makeCell(1, 'Optional thermal magnetic trip unit rating block', 135, 586, 380, 598)], 586, 598),
          makeRow(2, 'data', [makeCell(0, 'SKU-200B', 45, 572, 115, 584), makeCell(1, 'Breaker 2', 135, 572, 250, 584)], 572, 584),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('MULTIPLE_ELIGIBLE_ANCHORS');
      expect(res.entities[0]!.conflicts[0]!.candidateAnchorIds).toEqual(['T1-R0', 'T1-R2']);
    });

    it('17. rejects shared cell spanning multiple SKU rows', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 90,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '140G-G-NVM12B', 45, 600, 115, 612), makeCell(1, 'Black', 135, 600, 200, 612)], 600, 612),
          makeRow(1, 'unknown', [makeCell(2, '12 in. (305 mm)', 435, 586, 530, 598)], 586, 598),
          makeRow(2, 'data', [makeCell(0, '140G-G-NVM12R', 45, 572, 115, 584), makeCell(1, 'Red/yellow', 135, 572, 220, 584)], 572, 584),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('SHARED_GROUP_CELL_AMBIGUITY');
    });

    it('18. rejects ambiguous vertically centered Rockwell shared-group frame list (G, I)', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 90,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(4, 'data', [makeCell(0, '140G-G-NVM12R', 45, 600, 115, 612)], 600, 612),
          makeRow(5, 'unknown', [makeCell(2, 'G, I', 435, 586, 480, 598)], 586, 598),
          makeRow(6, 'data', [makeCell(0, '140G-G-NVM21B', 45, 572, 115, 584)], 572, 584),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('SHARED_GROUP_CELL_AMBIGUITY');
    });

    it('19. rejects empty row', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '140G-H-RMX', 45, 600, 115, 612)], 600, 612),
          makeRow(1, 'unknown', [makeCell(1, '   ', 135, 586, 200, 598)], 586, 598),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('EMPTY_ROW');
    });

    it('20. rejects repeated header', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '140G-H-RMX', 45, 600, 115, 612)], 600, 612),
          makeRow(1, 'table_header', [makeCell(1, 'Description', 135, 586, 230, 598)], 586, 598, { isHeaderCandidate: true }),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('HEADER_OR_HEADING_ROW');
    });

    it('21. rejects product family heading (banner / section_heading)', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 90,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '140G-N-NVM21R', 45, 600, 115, 612)], 600, 612),
          makeRow(1, 'banner', [makeCell(1, 'Variable Depth Rotary Components', 135, 586, 380, 598)], 586, 598),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('HEADER_OR_HEADING_ROW');
    });

    it('22. rejects narrative paragraph', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '140G-H-RMX', 45, 600, 115, 612)], 600, 612),
          makeRow(1, 'unknown', [
            makeCell(
              1,
              'All molded case circuit breakers in this series are tested to international standards and must be installed by qualified personnel in accordance with local electrical codes.',
              135,
              586,
              415,
              598
            ),
          ], 586, 598),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('NARRATIVE_PARAGRAPH');
    });

    it('23. rejects specification row from a matrix table (both via row pattern and isMatrixTable flag)', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T2',
        page: 36,
        tableIndex: 2,
        isMatrixTable: true,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(17, 'data', [makeCell(0, '3VA5195-4ED31-0AA0', 45, 600, 118, 612)], 600, 612),
          makeRow(18, 'unknown', [makeCell(1, '3VA52 | 100 | 100 | 1000 | --', 135, 586, 400, 598)], 586, 598),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.assemblyStatus).toBe('single_row');

      // Also when isMatrixTable is omitted, matrix dash row is rejected
      const res2 = assembleLinearContinuations({ ...input, isMatrixTable: false });
      expect(res2.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res2.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('MATRIX_VARIANT_ROW');
    });

    it('24. rejects unknown row role when placed in incompatible/unsupported column or outside anchor window', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: [
          makeColClass(0, 'sku', 'Cat. No.'),
          makeColClass(1, 'illustration', 'Diagram'),
          makeColClass(2, 'specification', 'Rating'),
        ],
        rows: [
          makeRow(0, 'data', [makeCell(0, '140G-H-RMX', 45, 600, 115, 612)], 600, 612),
          makeRow(1, 'unknown', [makeCell(1, 'DB116440', 135, 586, 220, 598)], 586, 598),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('INCOMPATIBLE_COLUMN_GEOMETRY');
    });
  });

  describe('Adversarial Tests (10 Guard-Bypass Attempts)', () => {
    it('ADV-1: rejects category label phrased like a technical specification (Motor operators 24 to 230 V)', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 22,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(26, 'data', [makeCell(0, '421 009', 45, 600, 100, 612), makeCell(1, 'Profalux for vari-depth handle', 135, 600, 350, 612)], 600, 612),
          makeRow(28, 'unknown', [makeCell(1, 'Motor operators 24 to 230 V', 135, 586, 330, 598)], 586, 598),
          makeRow(29, 'data', [makeCell(0, '421 060', 45, 572, 100, 584), makeCell(1, 'Side motor operator', 135, 572, 280, 584)], 572, 584),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('SUBHEADER_OR_CATEGORY_TITLE');
    });

    it('ADV-2: rejects mid-table header with unfamiliar/mixed column wording', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, 'PDG1X3T125', 45, 600, 115, 612)], 600, 612),
          makeRow(1, 'unknown', [
            makeCell(1, 'Body Type', 135, 586, 220, 598),
            makeCell(2, 'Frame Size', 435, 586, 520, 598),
          ], 586, 598),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('MID_TABLE_COLUMN_HEADER');
    });

    it('ADV-3: rejects footnote containing SKU-like strings', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 90,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '194R-S1', 45, 600, 110, 612)], 600, 612),
          makeRow(1, 'unknown', [
            makeCell(1, 'Note: Replaces 140G-K-NVM12B when paired with 194R-S2.', 135, 586, 410, 598),
          ], 586, 598),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('FOOTNOTE_OR_NOTE_PROSE');
    });

    it('ADV-4: rejects shared cell with geometry slightly perturbed between two sibling SKUs', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 90,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '140G-M-NVM12B', 45, 600, 115, 612)], 600, 612),
          makeRow(1, 'unknown', [makeCell(2, '12 in. (305mm)', 435, 587, 525, 599)], 587, 599),
          makeRow(2, 'data', [makeCell(0, '140G-M-NVM12R', 45, 570, 115, 582)], 570, 582),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('SHARED_GROUP_CELL_AMBIGUITY');
    });

    it('ADV-5: handles two adjacent product anchors with description between them without cross-leaking', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, 'SKU-A100', 45, 600, 115, 612), makeCell(1, 'Device A', 135, 600, 230, 612)], 600, 612),
          makeRow(1, 'unknown', [makeCell(1, '24 VDC auxiliary relay', 135, 586, 300, 598)], 586, 598),
          makeRow(2, 'data', [makeCell(0, 'SKU-B200', 45, 572, 115, 584), makeCell(1, 'Device B', 135, 572, 230, 584)], 572, 584),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('MULTIPLE_ELIGIBLE_ANCHORS');
      expect(res.entities[1]!.acceptedContinuations).toHaveLength(0);
    });

    it('ADV-6: isolates identical catalogue code appearing in different sections', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '140G-H-RMX', 45, 600, 115, 612), makeCell(1, 'Section 1 item (for', 135, 600, 280, 612)], 600, 612, { sectionId: 'S1' }),
          makeRow(1, 'unknown', [makeCell(1, 'Frame H)', 135, 586, 210, 598)], 586, 598, { sectionId: 'S1' }),
          makeRow(2, 'data', [makeCell(0, '140G-H-RMX', 45, 560, 115, 572), makeCell(1, 'Section 2 item', 135, 560, 260, 572)], 560, 572, { sectionId: 'S2' }),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities).toHaveLength(2);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(1);
      expect(res.entities[0]!.acceptedContinuations[0]!.evidence.sectionId).toBe('S1');
      expect(res.entities[1]!.acceptedContinuations).toHaveLength(0);
    });

    it('ADV-7: fails closed when tableId or sectionId is missing', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '140G-H-RMX', 45, 600, 115, 612)], 600, 612, { sectionId: null }),
          makeRow(1, 'unknown', [makeCell(1, 'continuation', 135, 586, 250, 598)], 586, 598, { sectionId: null }),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('MISSING_BOUNDARY_INFO');
      expect(res.entities[0]!.assemblyStatus).toBe('unresolved_conflicts');
    });

    it('ADV-8: rejects cell overlapping multiple column boundaries into SKU column', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '140G-H-RMX', 45, 600, 115, 612)], 600, 612),
          makeRow(1, 'unknown', [makeCell(1, 'spans into SKU col', 90, 586, 260, 598)], 586, 598),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('CELL_OVERLAPS_MULTIPLE_COLUMNS');
    });

    it('ADV-9: rejects fragment containing rating values between two SKUs', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '3VA5195-4ED31-0AA0', 45, 600, 118, 612)], 600, 612),
          makeRow(1, 'unknown', [makeCell(2, '100 A', 435, 586, 490, 598)], 586, 598),
          makeRow(2, 'data', [makeCell(0, '3VA5195-4EC31-0AA0', 45, 572, 118, 584)], 572, 584),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('SHARED_GROUP_CELL_AMBIGUITY');
    });

    it('ADV-10: rejects continuation text containing another plausible product code', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 10,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [makeCell(0, '140G-H-RMX', 45, 600, 115, 612)], 600, 612),
          makeRow(1, 'unknown', [makeCell(1, 'Compatible with 140G-K-NVM21B kit', 135, 586, 360, 598)], 586, 598),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('CONTINUATION_CONTAINS_PRODUCT_CODE');
    });
  });

  describe('Source-Grounded Benchmark Regression Fixtures (Phase 2.12.1 Audited Cases)', () => {
    it('Eaton Page 29 Table 3: Base Mounting Hardware and Description | Catalog Number must NOT attach to PDG1XDINM3P', () => {
      const input: LinearAssemblerInput = {
        tableId: 'Eaton-29-T3',
        page: 29,
        tableIndex: 3,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(5, 'data', [
            makeCell(1, 'Metal DIN rail adapter, three-pole', 135, 500, 350, 512),
            makeCell(0, 'PDG1XDINM3P', 45, 500, 115, 512),
          ], 500, 512, { rowId: 'Eaton-29-T3-R5', tableId: 'Eaton-29-T3' }),
          makeRow(6, 'unknown', [
            makeCell(1, 'Base Mounting Hardware', 135, 486, 290, 498),
          ], 486, 498, { rowId: 'Eaton-29-T3-R6', tableId: 'Eaton-29-T3' }),
          makeRow(7, 'unknown', [
            makeCell(1, 'Description', 135, 472, 220, 484),
            makeCell(2, 'Catalog Number', 435, 472, 530, 484),
          ], 472, 484, { rowId: 'Eaton-29-T3-R7', tableId: 'Eaton-29-T3' }),
          makeRow(8, 'data', [
            makeCell(1, 'Single-pole metric', 135, 458, 260, 470),
            makeCell(0, '8703C80G11', 45, 458, 115, 470),
          ], 458, 470, { rowId: 'Eaton-29-T3-R8', tableId: 'Eaton-29-T3' }),
        ],
      };

      const res = assembleLinearContinuations(input);
      const pdg = res.entities.find((e) => e.anchorIdentity === 'Eaton-29-T3-R5')!;
      expect(pdg.acceptedContinuations).toHaveLength(0);
      expect(pdg.rejectedCandidates.some((r) => r.rowId === 'Eaton-29-T3-R6')).toBe(true);
    });

    it('Legrand Page 22: rejects all 8 audited subcategory/spec headers while attaching 421 048 -> plug-in version)', () => {
      const headersToReject = [
        'Rotary handles',
        'Locking accessories',
        'Motor-driven handles',
        'Motor operators 24 to 230 V',
        'Shunt releases',
        'Undervoltage releases',
        'Locking accessory',
        'Communication interface',
      ];

      for (const title of headersToReject) {
        const input: LinearAssemblerInput = {
          tableId: 'Legrand-22-T1',
          page: 22,
          tableIndex: 1,
          columns: STANDARD_COLS,
          columnClassifications: STANDARD_COL_CLASS,
          rows: [
            makeRow(0, 'data', [
              makeCell(0, '421 017', 45, 500, 100, 512),
              makeCell(1, '380-480 VA/ =', 135, 500, 250, 512),
            ], 500, 512, { tableId: 'Legrand-22-T1' }),
            makeRow(1, 'unknown', [
              makeCell(1, title, 135, 486, 300, 498),
            ], 486, 498, { tableId: 'Legrand-22-T1' }),
            makeRow(2, 'data', [
              makeCell(0, '421 018', 45, 472, 100, 484),
              makeCell(1, '12 VA/ =', 135, 472, 220, 484),
            ], 472, 484, { tableId: 'Legrand-22-T1' }),
          ],
        };
        const res = assembleLinearContinuations(input);
        expect(res.entities[0]!.acceptedContinuations, `Header "${title}" should not attach`).toHaveLength(0);
      }
    });

    it('Rockwell Page 90 Table 1: vertically shared cells spanning sibling SKUs remain unresolved', () => {
      const input: LinearAssemblerInput = {
        tableId: 'Rockwell-90-T1',
        page: 90,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(2, 'data', [makeCell(0, '140G-G-NVM12B', 45, 600, 115, 612), makeCell(1, 'Black', 135, 600, 200, 612)], 600, 612, { tableId: 'Rockwell-90-T1' }),
          makeRow(3, 'unknown', [makeCell(2, '12 in. (305 mm)', 435, 586, 530, 598)], 586, 598, { tableId: 'Rockwell-90-T1' }),
          makeRow(4, 'data', [makeCell(0, '140G-G-NVM12R', 45, 572, 115, 584), makeCell(1, 'Red/yellow', 135, 572, 220, 584)], 572, 584, { tableId: 'Rockwell-90-T1' }),
          makeRow(5, 'unknown', [makeCell(2, 'G, I', 435, 558, 480, 570)], 558, 570, { tableId: 'Rockwell-90-T1' }),
          makeRow(6, 'data', [makeCell(0, '140G-G-NVM21B', 45, 544, 115, 556), makeCell(1, 'Black', 135, 544, 200, 556)], 544, 556, { tableId: 'Rockwell-90-T1' }),
        ],
      };

      const res = assembleLinearContinuations(input);
      expect(res.entities.every((e) => e.acceptedContinuations.length === 0)).toBe(true);
      expect(res.unresolvedFragments.some((f) => f.rowIndex === 3 && f.reasonCode === 'SHARED_GROUP_CELL_AMBIGUITY')).toBe(true);
      expect(res.unresolvedFragments.some((f) => f.rowIndex === 5 && f.reasonCode === 'SHARED_GROUP_CELL_AMBIGUITY')).toBe(true);
    });
  });

  describe('Phase 2.12.4 Surgical Coverage Remediation Regressions', () => {
    it('REG-A: recovers Legrand Page 22 T1 R10 -> R11 ("3 without" -> "earth leakage module") with full provenance', () => {
      const input: LinearAssemblerInput = {
        tableId: 'Legrand-22-T1',
        page: 22,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(10, 'data', [
            makeCell(0, '421 000', 45, 465, 100, 473, 'R10-C0', [20]),
            makeCell(1, 'Standard handle for thermal magnetic DPX3 without', 135, 465, 410, 473, 'R10-C1', [21]),
          ], 465, 473, { rowId: 'Legrand-22-T1-R10', tableId: 'Legrand-22-T1' }),
          makeRow(11, 'unknown', [
            makeCell(1, 'earth leakage module', 135, 457, 250, 465, 'R11-C1', [22]),
          ], 457, 465, { rowId: 'Legrand-22-T1-R11', tableId: 'Legrand-22-T1' }),
          makeRow(12, 'data', [
            makeCell(0, '421 001', 45, 449, 100, 457, 'R12-C0', [23]),
            makeCell(1, 'Standard handle for electronic DPX3 and/or with', 135, 449, 410, 457, 'R12-C1', [24]),
          ], 449, 457, { rowId: 'Legrand-22-T1-R12', tableId: 'Legrand-22-T1' }),
        ],
      };

      const res = assembleLinearContinuations(input);
      const r10 = res.entities.find((e) => e.anchorIdentity === 'Legrand-22-T1-R10')!;
      expect(r10.explicitSku).toBe('421 000');
      expect(r10.assemblyStatus).toBe('multi_row_assembled');
      expect(r10.acceptedContinuations).toHaveLength(1);
      expect(r10.acceptedContinuations[0]!.rowId).toBe('Legrand-22-T1-R11');
      expect(r10.acceptedContinuations[0]!.evidence.ruleId).toBe('LINEAR_DESC_WRAP_V1');
      expect(r10.acceptedContinuations[0]!.evidence.provenanceLocator.cellIds).toEqual(['R11-C1']);
      expect(r10.rawAnchorCells[1]!.text).toBe('Standard handle for thermal magnetic DPX3 without');
    });

    it('REG-B: recovers Legrand Page 22 T1 R14 -> R15 ("for thermal magnetic" -> "DPX3 without earth leakage module")', () => {
      const input: LinearAssemblerInput = {
        tableId: 'Legrand-22-T1',
        page: 22,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(14, 'data', [
            makeCell(0, '421 002', 45, 433, 100, 441, 'R14-C0', [30]),
            makeCell(1, 'Handle for emergency use for thermal magnetic', 135, 433, 410, 441, 'R14-C1', [31]),
          ], 433, 441, { rowId: 'Legrand-22-T1-R14', tableId: 'Legrand-22-T1' }),
          makeRow(15, 'unknown', [
            makeCell(1, 'DPX3 without earth leakage module', 135, 425, 320, 433, 'R15-C1', [32]),
          ], 425, 433, { rowId: 'Legrand-22-T1-R15', tableId: 'Legrand-22-T1' }),
          makeRow(16, 'data', [
            makeCell(0, '421 003', 45, 417, 100, 425, 'R16-C0', [33]),
            makeCell(1, 'Handle for emergency use for electronic DPX3 and/', 135, 417, 410, 425, 'R16-C1', [34]),
          ], 417, 425, { rowId: 'Legrand-22-T1-R16', tableId: 'Legrand-22-T1' }),
        ],
      };

      const res = assembleLinearContinuations(input);
      const r14 = res.entities.find((e) => e.anchorIdentity === 'Legrand-22-T1-R14')!;
      expect(r14.explicitSku).toBe('421 002');
      expect(r14.assemblyStatus).toBe('multi_row_assembled');
      expect(r14.acceptedContinuations).toHaveLength(1);
      expect(r14.acceptedContinuations[0]!.rowId).toBe('Legrand-22-T1-R15');
      expect(r14.acceptedContinuations[0]!.evidence.ruleId).toBe('LINEAR_DESC_WRAP_V1');
      expect(r14.acceptedContinuations[0]!.evidence.provenanceLocator.cellIds).toEqual(['R15-C1']);
      expect(r14.rawAnchorCells[1]!.text).toBe('Handle for emergency use for thermal magnetic');
    });

    it('ADV-2.12.4-1: rejects "without" in footnotes or application notes even if anchor ends with "without"', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 22,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [
            makeCell(0, '421 000', 45, 500, 100, 512),
            makeCell(1, 'Standard handle without', 135, 500, 300, 512),
          ], 500, 512),
          makeRow(1, 'unknown', [
            makeCell(1, 'Note: Do not operate without protective cover.', 135, 486, 380, 498),
          ], 486, 498),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('FOOTNOTE_OR_NOTE_PROSE');
    });

    it('ADV-2.12.4-2: rejects "without" in unrelated narrative or mid-table header', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 22,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [
            makeCell(0, '421 000', 45, 500, 100, 512),
            makeCell(1, 'Standard handle', 135, 500, 260, 512),
          ], 500, 512),
          makeRow(1, 'unknown', [
            makeCell(1, 'Description', 135, 486, 220, 498),
            makeCell(2, 'Catalog Number', 435, 486, 530, 498),
          ], 486, 498),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('MID_TABLE_COLUMN_HEADER');
    });

    it('ADV-2.12.4-3: preserves sibling-SKU shared-cell guard for specification/frame cells', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 90,
        tableIndex: 1,
        columns: STANDARD_COLS,
        columnClassifications: STANDARD_COL_CLASS,
        rows: [
          makeRow(0, 'data', [
            makeCell(0, '140G-G-NVM12B', 45, 600, 115, 612),
            makeCell(1, 'Black', 135, 600, 200, 612),
          ], 600, 612),
          makeRow(1, 'unknown', [
            makeCell(2, '12 in. (305 mm)', 435, 586, 530, 598),
          ], 586, 598),
          makeRow(2, 'data', [
            makeCell(0, '140G-G-NVM12R', 45, 572, 115, 584),
            makeCell(1, 'Red/yellow', 135, 572, 220, 584),
          ], 572, 584),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities[0]!.acceptedContinuations).toHaveLength(0);
      expect(res.entities[0]!.rejectedCandidates[0]!.reasonCode).toBe('SHARED_GROUP_CELL_AMBIGUITY');
    });
  });

  describe('Phase 2.16.2-R2-C: Wide SKU cell recovery (LEG-02, 03, 06, 08, 09)', () => {
    const LEG_COLS: TableColumnBoundary[] = [
      { index: 1, minX: 40, maxX: 55, boundaryLeft: 35, boundaryRight: 60 },
      { index: 2, minX: 65, maxX: 115, boundaryLeft: 60, boundaryRight: 120 },
      { index: 5, minX: 200, maxX: 320, boundaryLeft: 195, boundaryRight: 325 },
      { index: 7, minX: 330, maxX: 370, boundaryLeft: 325, boundaryRight: 375 },
    ];
    const mkLegCol = (columnIndex: number, headerText: string, role: ColumnClassification['role']): ColumnClassification => ({
      tableIndex: 1,
      columnIndex,
      headerText,
      headerItemIndices: [],
      role,
      attributeKey: role === 'sku' ? 'sku' : null,
      variantModifiers: [],
      confidence: 0.9,
      isAmbiguous: false,
      evidence: [],
      warnings: [],
      dataCellSummary: { totalCells: 2, populatedCells: 2, sampleValues: [] },
    });
    const LEG_CLASS: ColumnClassification[] = [
      mkLegCol(1, 'Pack', 'specification'),
      mkLegCol(2, '3P', 'sku'),
      mkLegCol(5, '4P', 'unknown'),
      mkLegCol(7, 'In (A)', 'unknown'),
    ];

    it('recovers colSpan=3 Legrand 4P SKUs (LEG-02, LEG-03) and rejects spanning headers and arbitrary numbers', () => {
      const input: LinearAssemblerInput = {
        tableId: 'P19-T1',
        page: 19,
        tableIndex: 1,
        columns: LEG_COLS,
        columnClassifications: LEG_CLASS,
        rows: [
          makeRow(0, 'banner', [{ ...makeCell(1, 'DPX3 250 Thermal-Magnetic', 40, 620, 370, 632), colSpan: 4 }], 620, 632, { rowId: 'P19-T1-R0' }),
          makeRow(31, 'data', [
            makeCell(1, '1', 40, 274, 48, 282),
            makeCell(2, '420 635 420 645', 67, 274, 131, 282),
            { ...makeCell(5, '420 382', 200, 274, 240, 282), colSpan: 3, cellId: 'P19-T1-R31-C5' },
            makeCell(7, '40', 330, 274, 345, 282),
          ], 274, 282, { rowId: 'P19-T1-R31' }),
          makeRow(34, 'data', [
            makeCell(1, '1', 40, 250, 48, 258),
            makeCell(2, '420 639 420 649', 67, 250, 131, 258),
            { ...makeCell(5, '420 389', 200, 250, 240, 258), colSpan: 3, cellId: 'P19-T1-R34-C5' },
            makeCell(7, '250', 330, 250, 345, 258),
          ], 250, 258, { rowId: 'P19-T1-R34' }),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities).toHaveLength(2);
      expect(res.entities[0]!.explicitSku).toBe('420 382');
      expect(res.entities[0]!.skuColumnIndex).toBe(5);
      expect(res.entities[0]!.skuCellId).toBe('P19-T1-R31-C5');
      expect(res.entities[1]!.explicitSku).toBe('420 389');
      expect(res.entities[1]!.skuColumnIndex).toBe(5);
      expect(res.entities.some((e) => e.explicitSku === '40' || e.explicitSku === '250')).toBe(false);
    });

    it('recovers colSpan=3 4P SKUs alongside colSpan=1 3P siblings (LEG-06, LEG-08, LEG-09) without duplicates', () => {
      const input: LinearAssemblerInput = {
        tableId: 'P18-T1',
        page: 18,
        tableIndex: 1,
        columns: LEG_COLS,
        columnClassifications: LEG_CLASS,
        rows: [
          makeRow(23, 'data', [
            makeCell(2, '420 267', 67, 290, 100, 298, 'P18-T1-R23-C2'),
            { ...makeCell(5, '420 257', 200, 290, 240, 298), colSpan: 3, cellId: 'P18-T1-R23-C5' },
            makeCell(7, '160', 330, 290, 345, 298),
          ], 290, 298, { rowId: 'P18-T1-R23' }),
          makeRow(27, 'data', [
            makeCell(2, '420 605', 67, 274, 100, 282, 'P18-T1-R27-C2'),
            { ...makeCell(5, '420 285', 200, 274, 240, 282), colSpan: 3, cellId: 'P18-T1-R27-C5' },
            makeCell(7, '100', 330, 274, 345, 282),
          ], 274, 282, { rowId: 'P18-T1-R27' }),
          makeRow(29, 'data', [
            makeCell(2, '420 369', 67, 258, 100, 266, 'P18-T1-R29-C2'),
            { ...makeCell(5, '420 359', 200, 258, 240, 266), colSpan: 3, cellId: 'P18-T1-R29-C5' },
            makeCell(7, '250', 330, 258, 345, 266),
          ], 258, 266, { rowId: 'P18-T1-R29' }),
        ],
      };
      const res = assembleLinearContinuations(input);
      expect(res.entities).toHaveLength(3);
      expect(res.entities[0]!.explicitSku).toBe('420 267');
      expect(res.entities[0]!.additionalSkus).toEqual([{ sku: '420 257', skuColumnIndex: 5, skuCellId: 'P18-T1-R23-C5' }]);
      expect(res.entities[1]!.explicitSku).toBe('420 605');
      expect(res.entities[1]!.additionalSkus).toEqual([{ sku: '420 285', skuColumnIndex: 5, skuCellId: 'P18-T1-R27-C5' }]);
      expect(res.entities[2]!.explicitSku).toBe('420 369');
      expect(res.entities[2]!.additionalSkus).toEqual([{ sku: '420 359', skuColumnIndex: 5, skuCellId: 'P18-T1-R29-C5' }]);
    });

    it('recognizes seven-digit 1-3-2 spaced Legrand SKUs while rejecting malformed variants', () => {
      const input: LinearAssemblerInput = {
        tableId: 'LEG-TS-P1-T0',
        page: 1,
        tableIndex: 0,
        columns: [
          makeCol(0, 50, 120),
          makeCol(1, 130, 260),
        ],
        columnClassifications: [
          makeColClass(0, 'sku', 'Reference(s)'),
          makeColClass(1, 'unknown', 'Description'),
        ],
        rows: [
          makeRow(0, 'section_heading', [
            makeCell(0, 'Reference(s)', 50, 700, 120, 710),
            makeCell(1, 'Description', 130, 700, 260, 710),
          ], 700, 710, { rowId: 'LEG-TS-P1-T0-R0' }),
          makeRow(1, 'data', [
            makeCell(0, '4 202 05', 50, 680, 120, 690, 'R1-C0'),
            makeCell(1, 'DPX3 250 3P 100A', 130, 680, 260, 690, 'R1-C1'),
          ], 680, 690, { rowId: 'LEG-TS-P1-T0-R1' }),
          makeRow(2, 'data', [
            makeCell(0, '4 202 15', 50, 665, 120, 675, 'R2-C0'),
            makeCell(1, 'DPX3 250 3P 160A', 130, 665, 260, 675, 'R2-C1'),
          ], 665, 675, { rowId: 'LEG-TS-P1-T0-R2' }),
          makeRow(3, 'data', [
            makeCell(0, '4 202 35', 50, 650, 120, 660, 'R3-C0'),
            makeCell(1, 'DPX3 250 4P 100A', 130, 650, 260, 660, 'R3-C1'),
          ], 650, 660, { rowId: 'LEG-TS-P1-T0-R3' }),
          makeRow(4, 'data', [
            makeCell(0, '420 267', 50, 635, 120, 645, 'R4-C0'),
            makeCell(1, 'DPX3 250 3P 250A', 130, 635, 260, 645, 'R4-C1'),
          ], 635, 645, { rowId: 'LEG-TS-P1-T0-R4' }),
          // Malformed / non-SKU rows that must be rejected
          makeRow(5, 'data', [
            makeCell(0, '4 202 5', 50, 620, 120, 630, 'R5-C0'),
            makeCell(1, 'Incomplete digit group', 130, 620, 260, 630, 'R5-C1'),
          ], 620, 630, { rowId: 'LEG-TS-P1-T0-R5' }),
          makeRow(6, 'data', [
            makeCell(0, '4 202 05 1', 50, 605, 120, 615, 'R6-C0'),
            makeCell(1, 'Extra digit group', 130, 605, 260, 615, 'R6-C1'),
          ], 605, 615, { rowId: 'LEG-TS-P1-T0-R6' }),
          makeRow(7, 'data', [
            makeCell(0, '4 202 A5', 50, 590, 120, 600, 'R7-C0'),
            makeCell(1, 'Alphabetic fragment', 130, 590, 260, 600, 'R7-C1'),
          ], 590, 600, { rowId: 'LEG-TS-P1-T0-R7' }),
          makeRow(8, 'data', [
            makeCell(0, 'Type 4 202 05', 50, 575, 120, 585, 'R8-C0'),
            makeCell(1, 'Arbitrary text with numbers', 130, 575, 260, 585, 'R8-C1'),
          ], 575, 585, { rowId: 'LEG-TS-P1-T0-R8' }),
          makeRow(9, 'data', [
            makeCell(0, '4  202  05', 50, 560, 120, 570, 'R9-C0'),
            makeCell(1, 'Malformed double spacing', 130, 560, 260, 570, 'R9-C1'),
          ], 560, 570, { rowId: 'LEG-TS-P1-T0-R9' }),
        ],
      };

      const res = assembleLinearContinuations(input);
      expect(res.entities.map((e) => e.explicitSku).filter(Boolean)).toEqual([
        '4 202 05',
        '4 202 15',
        '4 202 35',
        '420 267',
      ]);
      expect(res.entities.slice(4).every((e) => e.explicitSku === null)).toBe(true);
    });

    it('Phase 3.14: stops continuation at Fixing plates and page-crossref category headings while preserving legitimate wrapped words', () => {
      const input: LinearAssemblerInput = {
        tableId: 'T1',
        page: 29,
        tableIndex: 0,
        isMatrixTable: false,
        columns: [
          makeCol(0, 40, 55),
          makeCol(1, 60, 100),
          makeCol(2, 100, 215),
          makeCol(3, 215, 270),
        ],
        columnClassifications: [
          makeColClass(0, 'unknown', 'Pack'),
          makeColClass(1, 'sku', 'Cat.Nos'),
          makeColClass(2, 'unknown', 'Equipment'),
          makeColClass(3, 'unknown', ''),
        ],
        rows: [
          makeRow(44, 'data', [
            makeCell(0, '1', 43, 10, 47, 18, 'R44-C0'),
            makeCell(1, '421 051', 68, 10, 96, 18, 'R44-C1'),
            makeCell(2, 'For DPX 160 4P', 102, 10, 162, 18, 'R44-C2'),
          ], 10, 18, { rowId: 'P29-T1-R44' }),
          makeRow(45, 'unknown', [
            makeCell(2, 'Fixing plates', 102, 25, 158, 34, 'P29-T1-R45'),
          ], 25, 34, { rowId: 'P29-T1-R45' }),
          makeRow(46, 'unknown', [
            makeCell(2, 'For fixing DPX 160 on 2', 102, 40, 196, 48, 'P29-T1-R46'),
            makeCell(3, 'rail or on plate', 216, 40, 265, 48, 'P29-T1-R46b'),
          ], 40, 48, { rowId: 'P29-T1-R46' }),
          makeRow(49, 'data', [
            makeCell(1, '421 068', 68, 60, 97, 68, 'R49-C1'),
            makeCell(2, 'For DPX3 160 3P/4P with side mounting motor', 102, 60, 214, 68, 'R49-C2'),
          ], 60, 68, { rowId: 'P29-T1-R49' }),
          makeRow(50, 'unknown', [
            makeCell(2, 'operator', 102, 69, 133, 77, 'P29-T1-R50'),
          ], 69, 77, { rowId: 'P29-T1-R50' }),
          makeRow(51, 'unknown', [
            makeCell(2, 'XL3 mounting accessories', 102, 82, 214, 91, 'P29-T1-R51'),
            makeCell(3, '(p. 46-53)', 219, 82, 255, 90, 'P29-T1-R51b'),
          ], 82, 91, { rowId: 'P29-T1-R51' }),
        ],
      };

      const res = assembleLinearContinuations(input);
      const p421051 = res.entities.find((e) => e.explicitSku === '421 051')!;
      expect(p421051.acceptedContinuations).toHaveLength(0);
      expect(p421051.assembledDescription).not.toContain('Fixing plates');

      const p421068 = res.entities.find((e) => e.explicitSku === '421 068')!;
      expect(p421068.acceptedContinuations.map((c) => c.rawText)).toEqual(['operator']);
      expect(p421068.assembledDescription).not.toContain('XL3 mounting accessories');

      // Legitimate continuation ending in non-crossref parentheses is still accepted
      const parenInput: LinearAssemblerInput = {
        ...input,
        rows: [
          makeRow(0, 'data', [
            makeCell(1, '420 000', 68, 10, 96, 18, 'P0-C1'),
            makeCell(2, 'DPX3 160 thermal-magnetic MCCB', 102, 10, 214, 18, 'P0-C2'),
          ], 10, 18, { rowId: 'P0-R0' }),
          makeRow(1, 'unknown', [
            makeCell(2, 'Switches (fixed version)', 102, 19, 214, 27, 'P0-R1'),
          ], 19, 27, { rowId: 'P0-R1' }),
        ],
      };
      const parenRes = assembleLinearContinuations(parenInput);
      expect(parenRes.entities[0]!.acceptedContinuations.map((c) => c.rawText)).toEqual([
        'Switches (fixed version)',
      ]);
    });
  });
});
