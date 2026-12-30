import fs from 'fs';
import { describe, expect, it } from 'vitest';
import {
  isValidCommercialMatrixSku,
  resolveMatrixVariants,
  type MatrixInputCell,
  type MatrixInputRow,
  type MatrixResolverInput,
  type MatrixResolverOutput,
} from '../services/extract/pdf-entity-matrix.js';
import {
  classifyTableColumns,
  type ColumnClassification,
} from '../services/extract/pdf-table-classifier.js';
import { segmentTableRows } from '../services/extract/pdf-table-sections.js';
import type { TableColumnBoundary } from '../services/extract/pdf-tables-geometry.js';

function makeCol(index: number, left: number, right: number): TableColumnBoundary {
  return { index, minX: left + 2, maxX: right - 2, boundaryLeft: left, boundaryRight: right };
}

function makeColClass(
  columnIndex: number,
  role: ColumnClassification['role'],
  headerText = '',
  attributeKey: string | null = null
): ColumnClassification {
  return {
    tableIndex: 0,
    columnIndex,
    headerText,
    headerItemIndices: [],
    role,
    attributeKey,
    variantModifiers: [],
    confidence: 0.9,
    isAmbiguous: false,
    evidence: [],
    warnings: [],
    dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] },
  };
}

function makeCell(columnIndex: number, text: string, cellId?: string): MatrixInputCell {
  return { columnIndex, cellId, text, bbox: [columnIndex * 100 + 10, 500, columnIndex * 100 + 90, 512], itemIndices: [columnIndex] };
}

function makeRow(
  rowIndex: number,
  role: MatrixInputRow['role'],
  cells: MatrixInputCell[],
  overrides: Partial<MatrixInputRow> = {}
): MatrixInputRow {
  const rawText = cells.map((c) => c.text.trim()).filter(Boolean).join(' | ');
  return {
    rowId: `T1-R${rowIndex}`,
    rowIndex,
    tableId: 'T1',
    sectionId: 'S1',
    role,
    rawText,
    bbox: [10, 500 - rowIndex * 14, 500, 512 - rowIndex * 14],
    cells,
    ...overrides,
  };
}

function assertInvariants(input: MatrixResolverInput, output: MatrixResolverOutput): void {
  const accountedRowIds = new Set<string>();
  for (const a of output.acceptedAssociations) {
    expect(a.explicitSku.trim().length).toBeGreaterThan(0);
    expect(a.familyAnchor.anchorId.trim().length).toBeGreaterThan(0);
    expect(a.provenance.tableId).toBe(input.tableId);
    accountedRowIds.add(a.rowId);
  }
  for (const p of output.provisionalRecords) {
    expect(p.explicitSku).toBeNull();
    expect(p.provisionalStatus).toBe('SKU_LESS_MATRIX_ROW');
    expect(accountedRowIds.has(p.rowId)).toBe(false);
    accountedRowIds.add(p.rowId);
  }
  for (const rej of output.rejectedRecords) {
    expect(accountedRowIds.has(rej.rowId)).toBe(false);
    accountedRowIds.add(rej.rowId);
  }
  for (const unres of output.unresolvedRecords) {
    expect(accountedRowIds.has(unres.rowId)).toBe(false);
    accountedRowIds.add(unres.rowId);
  }
  // Every input row receives an explicit outcome, no row disappears
  for (const r of input.rows) {
    expect(accountedRowIds.has(r.rowId), `Row ${r.rowId} disappeared`).toBe(true);
  }
  expect(accountedRowIds.size).toBe(input.rows.length);
}

const COLS: TableColumnBoundary[] = [
  makeCol(0, 10, 100),
  makeCol(1, 110, 250),
  makeCol(2, 260, 400),
];

const STD_COL_CLASS: ColumnClassification[] = [
  makeColClass(0, 'specification', 'Amps', 'rated_current'),
  makeColClass(1, 'sku', 'N (25kA)'),
  makeColClass(2, 'sku', 'S (35kA)'),
];

describe('MatrixVariantResolver (Module B — Isolated)', () => {
  it('1. extracts explicit SKU-column variants with multi-SKU rows and preserves raw cells & provenance', () => {
    const input: MatrixResolverInput = {
      tableId: 'ABB-81-T1',
      page: 81,
      tableIndex: 1,
      columns: COLS,
      columnClassifications: STD_COL_CLASS,
      rows: [
        makeRow(0, 'banner', [makeCell(0, 'Tmax XT1 125A Frame TMF')], { tableId: 'ABB-81-T1', isHeaderCandidate: true }),
        makeRow(1, 'table_header', [makeCell(0, 'Amps'), makeCell(1, 'N (25kA)'), makeCell(2, 'S (35kA)')], { tableId: 'ABB-81-T1', isHeaderCandidate: true }),
        makeRow(2, 'data', [makeCell(0, '15', 'R2-C0'), makeCell(1, 'XT1N015AFF000XXX', 'R2-C1'), makeCell(2, 'XT1S015AFF000XXX', 'R2-C2')], { tableId: 'ABB-81-T1' }),
      ],
    };

    const res = resolveMatrixVariants(input);
    assertInvariants(input, res);
    expect(res.acceptedAssociations).toHaveLength(2);
    expect(res.acceptedAssociations[0]!.explicitSku).toBe('XT1N015AFF000XXX');
    expect(res.acceptedAssociations[0]!.columnModifier).toBe('N (25kA)');
    expect(res.acceptedAssociations[0]!.rowRatings).toEqual({ rated_current: '15' });
    expect(res.acceptedAssociations[0]!.familyAnchor.seriesText).toBe('Tmax XT1 125A Frame TMF');
    expect(res.acceptedAssociations[1]!.explicitSku).toBe('XT1S015AFF000XXX');
    expect(res.acceptedAssociations[1]!.columnModifier).toBe('S (35kA)');
    expect(res.acceptedAssociations[0]!.rawCells[1]!.text).toBe('XT1N015AFF000XXX');
  });

  it('2. permits unknown-column fallback at exact thresholds (5 cells, 0.80 ratio, median <= 2 tokens)', () => {
    const input: MatrixResolverInput = {
      tableId: 'T1',
      page: 36,
      tableIndex: 2,
      columns: COLS,
      columnClassifications: [
        makeColClass(0, 'specification', 'In (A)', 'rated_current'),
        makeColClass(1, 'unknown', 'Order Col'),
      ],
      rows: [
        makeRow(0, 'banner', [makeCell(0, '3VA51 TM210 FTFM')], { isHeaderCandidate: true }),
        makeRow(1, 'data', [makeCell(0, '15'), makeCell(1, '3VA5195-4ED31-0AA0')]),
        makeRow(2, 'data', [makeCell(0, '20'), makeCell(1, '3VA5120-4ED31-0AA0')]),
        makeRow(3, 'data', [makeCell(0, '25'), makeCell(1, '3VA5125-4ED31-0AA0')]),
        makeRow(4, 'data', [makeCell(0, '30'), makeCell(1, '3VA5130-4ED31-0AA0')]),
        makeRow(5, 'data', [makeCell(0, '35'), makeCell(1, 'placeholder')]), // 4/5 = 0.80 exactly
      ],
    };

    const res = resolveMatrixVariants(input);
    assertInvariants(input, res);
    expect(res.acceptedAssociations).toHaveLength(4);
    expect(res.unresolvedRecords.some((u) => u.rowId === 'T1-R5' && u.reasonCode === 'NO_VALID_SKU_IN_SKU_COLUMN')).toBe(true);
  });

  it('3. rejects unknown-column fallback below each threshold (<5 cells, <0.80 ratio, >2 median tokens, or when explicit sku col exists)', () => {
    // 3a. < 5 populated cells (4 cells)
    const smallRes = resolveMatrixVariants({
      tableId: 'T1', page: 1, tableIndex: 1, columns: COLS,
      columnClassifications: [makeColClass(0, 'unknown', 'Col')],
      rows: [
        makeRow(0, 'banner', [makeCell(0, 'Series A')], { isHeaderCandidate: true }),
        makeRow(1, 'data', [makeCell(0, '3VA5195-4ED31-0AA0')]),
        makeRow(2, 'data', [makeCell(0, '3VA5120-4ED31-0AA0')]),
        makeRow(3, 'data', [makeCell(0, '3VA5125-4ED31-0AA0')]),
        makeRow(4, 'data', [makeCell(0, '3VA5130-4ED31-0AA0')]),
      ],
    });
    expect(smallRes.acceptedAssociations).toHaveLength(0);

    // 3b. < 0.80 ratio (3/5 = 0.60, mixed SKU/reference column)
    const mixedRes = resolveMatrixVariants({
      tableId: 'T1', page: 1, tableIndex: 1, columns: COLS,
      columnClassifications: [makeColClass(0, 'unknown', 'Mixed')],
      rows: [
        makeRow(0, 'banner', [makeCell(0, 'Series A')], { isHeaderCandidate: true }),
        makeRow(1, 'data', [makeCell(0, '3VA5195-4ED31-0AA0')]),
        makeRow(2, 'data', [makeCell(0, '3VA5120-4ED31-0AA0')]),
        makeRow(3, 'data', [makeCell(0, '3VA5125-4ED31-0AA0')]),
        makeRow(4, 'data', [makeCell(0, 'Ref-Note-A')]),
        makeRow(5, 'data', [makeCell(0, 'Ref-Note-B')]),
      ],
    });
    expect(mixedRes.acceptedAssociations).toHaveLength(0);

    // 3c. medianTokens > 2
    const proseRes = resolveMatrixVariants({
      tableId: 'T1', page: 1, tableIndex: 1, columns: COLS,
      columnClassifications: [makeColClass(0, 'unknown', 'Desc')],
      rows: [
        makeRow(0, 'banner', [makeCell(0, 'Series A')], { isHeaderCandidate: true }),
        makeRow(1, 'data', [makeCell(0, '3VA5195-4ED31-0AA0 thermal breaker')]),
        makeRow(2, 'data', [makeCell(0, '3VA5120-4ED31-0AA0 thermal breaker')]),
        makeRow(3, 'data', [makeCell(0, '3VA5125-4ED31-0AA0 thermal breaker')]),
        makeRow(4, 'data', [makeCell(0, '3VA5130-4ED31-0AA0 thermal breaker')]),
        makeRow(5, 'data', [makeCell(0, '3VA5135-4ED31-0AA0 thermal breaker')]),
      ],
    });
    expect(proseRes.acceptedAssociations).toHaveLength(0);

    // 3d. Explicit sku col exists -> unknown col never promoted
    const explicitExistsRes = resolveMatrixVariants({
      tableId: 'T1', page: 1, tableIndex: 1, columns: COLS,
      columnClassifications: [makeColClass(0, 'sku', 'Cat.No.'), makeColClass(1, 'unknown', 'Ref')],
      rows: [
        makeRow(0, 'banner', [makeCell(0, 'Series A')], { isHeaderCandidate: true }),
        makeRow(1, 'data', [makeCell(0, 'EZC100B3015'), makeCell(1, '3VA5195-4ED31-0AA0')]),
        makeRow(2, 'data', [makeCell(0, 'EZC100B3020'), makeCell(1, '3VA5120-4ED31-0AA0')]),
        makeRow(3, 'data', [makeCell(0, 'EZC100B3025'), makeCell(1, '3VA5125-4ED31-0AA0')]),
        makeRow(4, 'data', [makeCell(0, 'EZC100B3030'), makeCell(1, '3VA5130-4ED31-0AA0')]),
        makeRow(5, 'data', [makeCell(0, 'EZC100B3040'), makeCell(1, '3VA5135-4ED31-0AA0')]),
      ],
    });
    expect(explicitExistsRes.acceptedAssociations).toHaveLength(5);
    expect(explicitExistsRes.acceptedAssociations.every((a) => a.explicitSku.startsWith('EZC'))).toBe(true);
  });

  it('4. never treats standards (NFPA79-compliant), illustration refs (DB16442), frame labels (XT1N-D), units, or trip-units (TM210) as SKUs', () => {
    const input: MatrixResolverInput = {
      tableId: 'T1', page: 1, tableIndex: 1, columns: COLS,
      columnClassifications: [
        makeColClass(0, 'sku', 'Cat. No.'),
        makeColClass(1, 'illustration', 'Drawing'),
        makeColClass(2, 'unknown', 'Description'),
      ],
      rows: [
        makeRow(0, 'banner', [makeCell(0, 'Tmax XT1D Frame')], { isHeaderCandidate: true }),
        makeRow(1, 'data', [makeCell(0, 'XT1N-D'), makeCell(1, 'DB16442'), makeCell(2, 'NFPA79-compliant 250VDC TM210')]),
        makeRow(2, 'data', [makeCell(0, '12-in'), makeCell(1, 'DB16443'), makeCell(2, 'XT1NU3125DFF000XXX')]),
      ],
    };

    const res = resolveMatrixVariants(input);
    assertInvariants(input, res);
    expect(res.acceptedAssociations).toHaveLength(0);
    expect(res.unresolvedRecords).toHaveLength(2);
  });

  it('5. handles sequential multiple family anchors and rejects header-like family names', () => {
    const input: MatrixResolverInput = {
      tableId: 'T1', page: 36, tableIndex: 2, columns: COLS,
      columnClassifications: STD_COL_CLASS,
      rows: [
        makeRow(0, 'table_header', [makeCell(0, 'Rating | 3P 3t')], { isHeaderCandidate: true }),
        makeRow(1, 'data', [makeCell(0, '15'), makeCell(1, 'EZC100B3015')]), // No valid family anchor yet!
        makeRow(2, 'section_heading', [makeCell(0, '3VA51 TM210 FTFM')]),
        makeRow(3, 'data', [makeCell(0, '20'), makeCell(1, '3VA5120-4ED31-0AA0')]),
        makeRow(4, 'section_heading', [makeCell(0, '3VA52 TM230 FTAM')]),
        makeRow(5, 'data', [makeCell(0, '100'), makeCell(1, '3VA5210-4ED31-0AA0')]),
      ],
    };

    const res = resolveMatrixVariants(input);
    assertInvariants(input, res);
    expect(res.unresolvedRecords.some((u) => u.rowId === 'T1-R1' && u.reasonCode === 'MISSING_IN_TABLE_FAMILY_ANCHOR')).toBe(true);
    expect(res.acceptedAssociations).toHaveLength(2);
    expect(res.acceptedAssociations[0]!.familyAnchor.seriesText).toBe('3VA51 TM210 FTFM');
    expect(res.acceptedAssociations[1]!.familyAnchor.seriesText).toBe('3VA52 TM230 FTAM');
  });

  it('6. fails closed with AMBIGUOUS_PARENT on conflicting family declarations', () => {
    const input: MatrixResolverInput = {
      tableId: 'T1', page: 1, tableIndex: 1, columns: COLS,
      columnClassifications: STD_COL_CLASS,
      rows: [
        makeRow(0, 'banner', [makeCell(0, 'EasyPact EZC100B'), makeCell(1, 'EasyPact EZC100F')], { isHeaderCandidate: true }),
        makeRow(1, 'data', [makeCell(0, '15'), makeCell(1, 'EZC100B3015')]),
      ],
    };

    const res = resolveMatrixVariants(input);
    assertInvariants(input, res);
    expect(res.acceptedAssociations).toHaveLength(0);
    expect(res.unresolvedRecords[0]!.reasonCode).toBe('AMBIGUOUS_PARENT');
  });

  it('7. enforces table and section boundaries strictly', () => {
    const input: MatrixResolverInput = {
      tableId: 'T1', page: 73, tableIndex: 1, columns: COLS,
      columnClassifications: STD_COL_CLASS,
      rows: [
        makeRow(0, 'banner', [makeCell(0, 'EasyPact EZC100B')], { sectionId: 'S1', isHeaderCandidate: true }),
        makeRow(1, 'data', [makeCell(0, '15'), makeCell(1, 'EZC100B3015')], { sectionId: 'S2' }), // Different section without anchor!
        makeRow(2, 'data', [makeCell(0, '20'), makeCell(1, 'EZC100B3020')], { tableId: 'T2', sectionId: 'S1' }), // Wrong table!
        makeRow(3, 'data', [makeCell(0, '25'), makeCell(1, 'EZC100B3025')], { sectionId: null }), // Missing boundary!
      ],
    };

    const res = resolveMatrixVariants(input);
    assertInvariants(input, res);
    expect(res.acceptedAssociations).toHaveLength(0);
    expect(res.unresolvedRecords.find((u) => u.rowId === 'T1-R1')!.reasonCode).toBe('MISSING_IN_TABLE_FAMILY_ANCHOR');
    expect(res.unresolvedRecords.find((u) => u.rowId === 'T1-R2')!.reasonCode).toBe('CROSS_TABLE_BOUNDARY');
    expect(res.unresolvedRecords.find((u) => u.rowId === 'T1-R3')!.reasonCode).toBe('MISSING_BOUNDARY_INFO');
  });

  it('8. rejects captions, bullet notes, footnotes, and preserves legitimate product rows with explanatory prose and uncertain rows', () => {
    const input: MatrixResolverInput = {
      tableId: 'T1', page: 26, tableIndex: 1, columns: COLS,
      columnClassifications: [
        makeColClass(0, 'specification', 'Amps', 'rated_current'),
        makeColClass(1, 'sku', 'Catalog Number'),
        makeColClass(2, 'unknown', 'Description'),
      ],
      rows: [
        makeRow(0, 'unknown', [makeCell(1, 'PDG1X3T125')]), // Pre-header caption!
        makeRow(1, 'banner', [makeCell(0, 'Terminal Kits Frame 1')], { isHeaderCandidate: true }),
        makeRow(2, 'table_header', [makeCell(0, 'Amps'), makeCell(1, 'Catalog Number'), makeCell(2, 'Description')], { isHeaderCandidate: true }),
        makeRow(3, 'data', [makeCell(0, '125'), makeCell(1, 'PDG1X3T125'), makeCell(2, 'Includes terminal shield and mounting screws for panelboard use.')]),
        makeRow(4, 'data', [makeCell(0, '•'), makeCell(2, '• G, H, I frame use 194R-S1 or 194R-S2.')]), // Bullet note with SKU-like strings!
        makeRow(5, 'footnote', [makeCell(2, 'Note: See page 90 for details.')]),
        makeRow(6, 'unknown', [makeCell(2, 'Ambiguous unclassified fragment')]),
      ],
    };

    const res = resolveMatrixVariants(input);
    assertInvariants(input, res);
    expect(res.acceptedAssociations).toHaveLength(1);
    expect(res.acceptedAssociations[0]!.explicitSku).toBe('PDG1X3T125');
    expect(res.rejectedRecords.some((r) => r.rowId === 'T1-R0' && r.reasonCode === 'STRUCTURAL_FILTER_CAPTION')).toBe(true);
    expect(res.rejectedRecords.some((r) => r.rowId === 'T1-R4' && r.reasonCode === 'STRUCTURAL_FILTER_BULLET_OR_FOOTNOTE')).toBe(true);
    expect(res.rejectedRecords.some((r) => r.rowId === 'T1-R5' && r.reasonCode === 'STRUCTURAL_FILTER_BULLET_OR_FOOTNOTE')).toBe(true);
    expect(res.unresolvedRecords.some((u) => u.rowId === 'T1-R6' && u.reasonCode === 'UNCERTAIN_ROW_CLASSIFICATION')).toBe(true);
  });

  it('9. emits SKU-less rating rows as provisional records with explicitSku=null and deterministic output', () => {
    const input: MatrixResolverInput = {
      tableId: 'Siemens-36-T2', page: 36, tableIndex: 2, columns: COLS,
      columnClassifications: STD_COL_CLASS,
      rows: [
        makeRow(0, 'banner', [makeCell(0, '3VA52 TM210 FTFM')], { tableId: 'Siemens-36-T2', isHeaderCandidate: true }),
        makeRow(18, 'unknown', [makeCell(0, '100'), makeCell(1, '--')], { tableId: 'Siemens-36-T2' }),
      ],
    };

    const res1 = resolveMatrixVariants(input);
    const res2 = resolveMatrixVariants(input);
    assertInvariants(input, res1);
    expect(res1).toEqual(res2);
    expect(res1.acceptedAssociations).toHaveLength(0);
    expect(res1.provisionalRecords).toHaveLength(1);
    expect(res1.provisionalRecords[0]!.explicitSku).toBeNull();
    expect(res1.provisionalRecords[0]!.provisionalStatus).toBe('SKU_LESS_MATRIX_ROW');
    expect(res1.provisionalRecords[0]!.rowRatings).toEqual({ rated_current: '100' });
  });

  const dispPath = 'C:/Users/dell/AppData/Local/Temp/CatalogOS-EntityBuilder-2.13.3/candidate_disposition_357.json';
  const benchPath = 'C:/Users/dell/AppData/Local/Temp/CatalogOS-GeometryBenchmark-2.4.0/benchmark_results.json';
  const itIfFixtures = fs.existsSync(dispPath) && fs.existsSync(benchPath) ? it : it.skip;

  itIfFixtures('10. reproduces Phase 2.13.3 357-candidate dispositions (explaining Siemens-37-T3 in-table anchor requirement)', () => {
    const dispData = JSON.parse(fs.readFileSync(dispPath, 'utf8'));
    const benchData = JSON.parse(fs.readFileSync(benchPath, 'utf8'));
    const rowOutcomeMap = new Map<string, string>();

    for (const p of benchData) {
      const pageKey = `${p.mfr}-${p.page}`;
      p.tables.forEach((t: any, tIdx: number) => {
        const tableNum = tIdx + 1;
        const tableId = `${pageKey}-T${tableNum}`;
        const primaryHeaderIndices = new Set<number>(
          t.rows.filter((r: any) => r.isHeaderCandidate).map((r: any) => r.rowIndex)
        );
        const adaptedTable: any = {
          tableIndex: tableNum,
          page: p.page,
          headerRowIndices: Array.from(primaryHeaderIndices),
          columns: t.columns.map((c: any, i: number) => ({
            index: i, minX: c.left, maxX: c.right, boundaryLeft: c.left, boundaryRight: c.right,
          })),
          rows: t.rows.map((r: any) => ({
            rowIndex: r.rowIndex,
            top: r.top ?? 0,
            bottom: r.bottom ?? 0,
            bbox: r.bbox ?? [0, 0, 0, 0],
            cells: r.cells.map((c: any) => ({
              columnIndex: c.columnIndex ?? c.col,
              text: c.text,
              bbox: c.bbox ?? [0, 0, 0, 0],
              top: c.top ?? 0,
              bottom: c.bottom ?? 0,
              itemIndices: c.itemIndices ?? [],
              fontSize: c.fontSize ?? 8,
              colSpan: c.colSpan ?? 1,
            })),
          })),
          bbox: t.bbox ?? [0, 0, 0, 0],
        };

        const colClass = classifyTableColumns(adaptedTable);
        const seg = segmentTableRows(adaptedTable, colClass);

        const inputRows: MatrixInputRow[] = adaptedTable.rows.map((r: any) => {
          const cr = seg.classifiedRows.find((x: any) => x.rowIndex === r.rowIndex);
          const rawText = (r.cells || []).map((c: any) => c.text).filter(Boolean).join(' | ');
          return {
            rowId: `${tableId}-R${r.rowIndex}`,
            rowIndex: r.rowIndex,
            tableId,
            sectionId: `${tableId}-S0`,
            role: cr?.rowType ?? 'unknown',
            isHeaderCandidate: primaryHeaderIndices.has(r.rowIndex),
            rawText,
            bbox: r.bbox,
            cells: r.cells,
          };
        });

        const out = resolveMatrixVariants({
          tableId,
          page: p.page,
          tableIndex: tableNum,
          columns: adaptedTable.columns,
          columnClassifications: colClass.columns,
          rows: inputRows,
        });

        for (const a of out.acceptedAssociations) rowOutcomeMap.set(a.rowId, 'MATRIX_ASSOCIATION_ACCEPTED');
        for (const pr of out.provisionalRecords) rowOutcomeMap.set(pr.rowId, 'PROVISIONAL_SKU_LESS_UNRESOLVED');
        for (const rj of out.rejectedRecords) rowOutcomeMap.set(rj.rowId, 'REJECTED');
        for (const un of out.unresolvedRecords) rowOutcomeMap.set(un.rowId, 'UNRESOLVED');
      });
    }

    let exactMatches = 0;
    const differences: Array<{ rowId: string; expected: string; actual: string | undefined }> = [];

    for (const d of dispData.dispositions) {
      const actual = rowOutcomeMap.get(d.rowId);
      if (d.finalDisposition === actual) {
        exactMatches++;
      } else {
        differences.push({ rowId: d.rowId, expected: d.finalDisposition, actual });
      }
    }

    // Verify all differences are strictly explained by:
    // 1) Siemens-37-T3 (23 rows), Eaton-28-T4 (9 rows), Eaton-28-T5 (9 rows), Schneider-72-T2 (13 rows): lack an in-table MatrixFamilyAnchor -> UNRESOLVED under strict Section 5/9 invariant
    // 2) Rockwell-30-T1 (4 rows): only 4 populated SKU cells (<5 threshold) in unknown column -> UNRESOLVED under Section 4 fallback threshold
    // 3) Eaton-28-T3 (2 rows): ROUTED_TO_MODULE_A in router; inside Module B standalone it emits single-SKU under Handle Mechanisms anchor
    for (const diff of differences) {
      const isMissingAnchorTable =
        (diff.rowId.startsWith('Siemens-37-T3-') || diff.rowId.startsWith('Eaton-28-T4-') || diff.rowId.startsWith('Eaton-28-T5-') || diff.rowId.startsWith('Schneider-72-T2-') || diff.rowId.startsWith('Rockwell-30-T1-')) &&
        diff.actual === 'UNRESOLVED';
      const isEaton28T3 = diff.rowId.startsWith('Eaton-28-T3-') && diff.expected === 'ROUTED_TO_MODULE_A';
      expect(isMissingAnchorTable || isEaton28T3, `Unexpected disposition diff on ${diff.rowId}: expected=${diff.expected}, actual=${diff.actual}`).toBe(true);
    }
    expect(exactMatches).toBeGreaterThanOrEqual(290);
  });

  it('Phase 2.16.2-R2-C (ROC-05): recovers colSpan=2 3P SKU via unknown_fallback alongside explicit sku cols without duplicating', () => {
    const mkCol = (columnIndex: number, headerText: string, role: ColumnClassification['role']): ColumnClassification => ({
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
      dataCellSummary: { totalCells: 5, populatedCells: 5, sampleValues: [] },
    });
    const cols = [
      mkCol(0, 'In [A]', 'specification'),
      mkCol(4, '3 Poles', 'unknown'),
      mkCol(6, '4 Poles', 'sku'),
      mkCol(7, '3 Poles', 'unknown'),
      mkCol(9, '4 Poles', 'sku'),
    ];
    const mkMRow = (rowIndex: number, role: MatrixInputRow['role'], cells: Array<{ col: number; span: number; text: string; cellId?: string }>): MatrixInputRow => ({
      rowId: `P20-T1-R${rowIndex}`,
      rowIndex,
      tableId: 'P20-T1',
      sectionId: 'P20-T1-S0',
      role,
      isHeaderCandidate: role === 'banner',
      rawText: cells.map((c) => c.text).join(' | '),
      bbox: [50, 100 + rowIndex * 15, 500, 112 + rowIndex * 15],
      cells: cells.map((c) => ({
        columnIndex: c.col,
        cellId: c.cellId ?? `P20-T1-R${rowIndex}-C${c.col}`,
        text: c.text,
        bbox: [50 + c.col * 40, 100 + rowIndex * 15, 50 + (c.col + c.span) * 40, 112 + rowIndex * 15],
        colSpan: c.span,
      })),
    });
    const rows: MatrixInputRow[] = [
      mkMRow(0, 'banner', [{ col: 0, span: 4, text: '140G Molded Case Circuit Breakers' }]),
      mkMRow(5, 'data', [
        { col: 0, span: 1, text: '15' },
        { col: 4, span: 2, text: '140G-G2C3-C15' },
        { col: 6, span: 1, text: '140G-G2C4-C15' },
        { col: 7, span: 2, text: '140G-G3C3-C15' },
        { col: 9, span: 1, text: '140G-G3C4-C15' },
      ]),
      mkMRow(6, 'data', [
        { col: 0, span: 1, text: '16' },
        { col: 4, span: 2, text: '140G-G2C3-C16' },
        { col: 6, span: 1, text: '140G-G2C4-C16' },
        { col: 7, span: 2, text: '140G-G3C3-C16' },
        { col: 9, span: 1, text: '140G-G3C4-C16' },
      ]),
      mkMRow(7, 'data', [
        { col: 0, span: 1, text: '20' },
        { col: 4, span: 2, text: '140G-G2C3-C20' },
        { col: 6, span: 1, text: '140G-G2C4-C20' },
        { col: 7, span: 2, text: '140G-G3C3-C20' },
        { col: 9, span: 1, text: '140G-G3C4-C20' },
      ]),
      mkMRow(8, 'data', [
        { col: 0, span: 1, text: '25' },
        { col: 4, span: 2, text: '140G-G2C3-C25' },
        { col: 6, span: 1, text: '140G-G2C4-C25' },
        { col: 7, span: 2, text: '140G-G3C3-C25' },
        { col: 9, span: 1, text: '140G-G3C4-C25' },
      ]),
      mkMRow(20, 'data', [
        { col: 0, span: 1, text: '100' },
        { col: 4, span: 2, text: '140G-G2C3-D10', cellId: 'P20-T1-R20-C4' },
        { col: 6, span: 1, text: '140G-G2C4-D10', cellId: 'P20-T1-R20-C6' },
        { col: 7, span: 2, text: '140G-G3C3-D10', cellId: 'P20-T1-R20-C7' },
        { col: 9, span: 1, text: '140G-G3C4-D10', cellId: 'P20-T1-R20-C9' },
      ]),
    ];
    const out = resolveMatrixVariants({
      tableId: 'P20-T1',
      page: 20,
      tableIndex: 1,
      columns: cols.map((c) => ({ index: c.columnIndex, minX: 50 + c.columnIndex * 40, maxX: 90 + c.columnIndex * 40, boundaryLeft: 45 + c.columnIndex * 40, boundaryRight: 95 + c.columnIndex * 40 })),
      columnClassifications: cols,
      rows,
    });
    const r20 = out.acceptedAssociations.filter((a) => a.rowId === 'P20-T1-R20');
    expect(r20.map((a) => a.explicitSku)).toEqual([
      '140G-G2C3-D10',
      '140G-G2C4-D10',
      '140G-G3C3-D10',
      '140G-G3C4-D10',
    ]);
    expect(new Set(r20.map((a) => a.evidence.skuColumnIndex))).toEqual(new Set([4, 6, 7, 9]));
  });

  it('Phase 2.16.2-R2-D (ABB-06): accepts KXT1EDINRCSELPL in verified sku col, rejects DIN50022/EN60947 and mixed-case prose', () => {
    const mkCol = (columnIndex: number, headerText: string, role: ColumnClassification['role']): ColumnClassification => ({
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
    const cols = [
      mkCol(1, 'Size', 'specification'),
      mkCol(2, 'Type', 'sku'), // Even if misclassified as sku, DIN50022 must be rejected
      mkCol(4, 'U.S. Ordering Code', 'sku'),
    ];
    const rows: MatrixInputRow[] = [
      {
        rowId: 'P127-T1-R0',
        rowIndex: 0,
        tableId: 'P127-T1',
        sectionId: 'P127-T1-S2',
        role: 'banner',
        isHeaderCandidate: true,
        rawText: 'DIN rail kit',
        bbox: [50, 500, 400, 512],
        cells: [{ columnIndex: 1, cellId: 'R0-C1', text: 'DIN rail kit', bbox: [50, 500, 400, 512], colSpan: 1 }],
      },
      {
        rowId: 'P127-T1-R16',
        rowIndex: 16,
        tableId: 'P127-T1',
        sectionId: 'P127-T1-S2',
        role: 'data',
        rawText: 'XT1 | KIT DIN50022 | KXT1EDINRCSELPL',
        bbox: [50, 360, 400, 372],
        cells: [
          { columnIndex: 1, cellId: 'P127-T1-R16-C1', text: 'XT1', bbox: [50, 360, 100, 372], colSpan: 1 },
          { columnIndex: 2, cellId: 'P127-T1-R16-C2', text: 'KIT DIN50022 Circuit1Breaker EN60947', bbox: [120, 360, 260, 372], colSpan: 1 },
          { columnIndex: 4, cellId: 'P127-T1-R16-C4', text: 'KXT1EDINRCSELPL', bbox: [280, 360, 390, 372], colSpan: 1 },
        ],
      },
    ];
    const out = resolveMatrixVariants({
      tableId: 'P127-T1',
      page: 127,
      tableIndex: 1,
      columns: cols.map((c) => ({ index: c.columnIndex, minX: 50 + c.columnIndex * 60, maxX: 100 + c.columnIndex * 60, boundaryLeft: 45 + c.columnIndex * 60, boundaryRight: 105 + c.columnIndex * 60 })),
      columnClassifications: cols,
      rows,
    });
    expect(out.acceptedAssociations.map((a) => a.explicitSku)).toEqual(['KXT1EDINRCSELPL']);
    expect(out.acceptedAssociations[0]!.evidence.skuColumnIndex).toBe(4);
    expect(isValidCommercialMatrixSku('KXT1EDINRCSELPL', false)).toBe(false);
    expect(isValidCommercialMatrixSku('KXT1EDINRCSELPL', true)).toBe(true);
    expect(isValidCommercialMatrixSku('DIN50022', true)).toBe(false);
    expect(isValidCommercialMatrixSku('EN60947', true)).toBe(false);
    expect(isValidCommercialMatrixSku('Circuit1Breaker', true)).toBe(false);
  });

  it('Phase 2.16.2-R2-D (EAT-02): recovers ORPL60A400 from stacked Catalog/Number header with Fixed Rating Plug parent', () => {
    const table: any = {
      tableIndex: 1,
      page: 322,
      headerRowIndices: [0],
      columns: [
        { index: 0, minX: 50, maxX: 100, boundaryLeft: 45, boundaryRight: 105 },
        { index: 1, minX: 110, maxX: 180, boundaryLeft: 105, boundaryRight: 185 },
        { index: 4, minX: 250, maxX: 300, boundaryLeft: 245, boundaryRight: 305 },
        { index: 5, minX: 310, maxX: 400, boundaryLeft: 305, boundaryRight: 405 },
      ],
      rows: [
        {
          rowIndex: 0,
          cells: [
            { columnIndex: 0, text: 'Ampere', bbox: [50, 700, 100, 710], top: 82, bottom: 92, itemIndices: [0], fontSize: 8, colSpan: 1 },
            { columnIndex: 1, text: 'LSI', bbox: [110, 700, 180, 710], top: 82, bottom: 92, itemIndices: [1], fontSize: 8, colSpan: 1 },
            { columnIndex: 4, text: '', bbox: [250, 700, 300, 710], top: 82, bottom: 92, itemIndices: [], fontSize: 8, colSpan: 1 },
            { columnIndex: 5, text: 'Fixed Rating Plug', bbox: [310, 700, 400, 710], top: 82, bottom: 92, itemIndices: [2], fontSize: 8, colSpan: 1 },
          ],
        },
        {
          rowIndex: 1,
          cells: [
            { columnIndex: 0, text: 'Rating', bbox: [50, 688, 100, 698], top: 94, bottom: 104, itemIndices: [3], fontSize: 8, colSpan: 1 },
            { columnIndex: 1, text: 'Catalog', bbox: [110, 688, 180, 698], top: 94, bottom: 104, itemIndices: [4], fontSize: 8, colSpan: 1 },
            { columnIndex: 4, text: 'Ampere', bbox: [250, 688, 300, 698], top: 94, bottom: 104, itemIndices: [5], fontSize: 8, colSpan: 1 },
            { columnIndex: 5, text: 'Catalog', bbox: [310, 688, 400, 698], top: 94, bottom: 104, itemIndices: [6], fontSize: 8, colSpan: 1 },
          ],
        },
        {
          rowIndex: 2,
          cells: [
            { columnIndex: 0, text: 'at 40 °C', bbox: [50, 676, 100, 686], top: 106, bottom: 116, itemIndices: [7], fontSize: 8, colSpan: 1 },
            { columnIndex: 1, text: 'Number', bbox: [110, 676, 180, 686], top: 106, bottom: 116, itemIndices: [8], fontSize: 8, colSpan: 1 },
            { columnIndex: 4, text: 'Rating', bbox: [250, 676, 300, 686], top: 106, bottom: 116, itemIndices: [9], fontSize: 8, colSpan: 1 },
            { columnIndex: 5, text: 'Number', bbox: [310, 676, 400, 686], top: 106, bottom: 116, itemIndices: [10], fontSize: 8, colSpan: 1 },
          ],
        },
        {
          rowIndex: 3,
          cells: [
            { columnIndex: 0, text: 'Three-Pole Standard Interrupting Capacity 600 Vac', bbox: [50, 660, 400, 670], top: 122, bottom: 132, itemIndices: [11], fontSize: 8, colSpan: 4 },
          ],
        },
        {
          rowIndex: 23,
          cells: [
            { columnIndex: 0, text: '400', bbox: [50, 310, 100, 320], top: 472, bottom: 482, itemIndices: [118], fontSize: 8, colSpan: 1 },
            { columnIndex: 1, text: '--', bbox: [110, 310, 180, 320], top: 472, bottom: 482, itemIndices: [], fontSize: 8, colSpan: 1 },
            { columnIndex: 4, text: '400', bbox: [250, 310, 300, 320], top: 472, bottom: 482, itemIndices: [119], fontSize: 8, colSpan: 1 },
            { columnIndex: 5, text: 'ORPL60A400', bbox: [310, 310, 400, 320], top: 472, bottom: 482, itemIndices: [120], fontSize: 8, colSpan: 1 },
          ],
        },
      ],
      bbox: [50, 310, 400, 710],
    };
    const colClass = classifyTableColumns(table);
    expect(colClass.columns.find((c) => c.columnIndex === 1)!.role).toBe('sku');
    expect(colClass.columns.find((c) => c.columnIndex === 5)!.role).toBe('sku');
    const out = resolveMatrixVariants({
      tableId: 'P322-T1',
      page: 322,
      tableIndex: 1,
      columns: table.columns,
      columnClassifications: colClass.columns,
      rows: [
        { rowId: 'P322-T1-R3', rowIndex: 3, tableId: 'P322-T1', sectionId: 'P322-T1-S0', role: 'banner', isHeaderCandidate: true, rawText: 'Three-Pole Standard Interrupting Capacity 600 Vac', cells: table.rows[3].cells },
        {
          rowId: 'P322-T1-R23',
          rowIndex: 23,
          tableId: 'P322-T1',
          sectionId: 'P322-T1-S0',
          role: 'data',
          rawText: '400 | -- | 400 | ORPL60A400',
          cells: table.rows[4].cells.map((c: any) => ({ ...c, cellId: `P322-T1-R23-C${c.columnIndex}-I${c.itemIndices[0] ?? 0}` })),
        },
      ],
    });
    expect(out.acceptedAssociations.map((a) => a.explicitSku)).toEqual(['ORPL60A400']);
    expect(out.acceptedAssociations[0]!.evidence.skuColumnIndex).toBe(5);
  });

  it('recognizes seven-digit 1-3-2 spaced Legrand SKUs and preserves existing 3-2/3-3 formats while rejecting malformed variants', () => {
    expect(isValidCommercialMatrixSku('4 202 05')).toBe(true);
    expect(isValidCommercialMatrixSku('4 202 15')).toBe(true);
    expect(isValidCommercialMatrixSku('4 202 35')).toBe(true);
    expect(isValidCommercialMatrixSku('420 000')).toBe(true);
    expect(isValidCommercialMatrixSku('420 00')).toBe(true);

    expect(isValidCommercialMatrixSku('4 202 5')).toBe(false);
    expect(isValidCommercialMatrixSku('4 20 05')).toBe(false);
    expect(isValidCommercialMatrixSku('4 202 05 123')).toBe(false);
    expect(isValidCommercialMatrixSku('4 202 A5')).toBe(false);
    expect(isValidCommercialMatrixSku('Type 4 202 05')).toBe(false);
    expect(isValidCommercialMatrixSku('4-202-05')).toBe(false);
    expect(isValidCommercialMatrixSku('4 / 202 / 05')).toBe(false);
  });

  it('Phase 2.53: accepts descriptive table-title row as matrix family anchor when followed by column header with explicit SKU columns', () => {
    const input: MatrixResolverInput = {
      tableId: 'P1-T3',
      page: 1,
      tableIndex: 3,
      columns: [makeCol(0, 0, 100), makeCol(1, 100, 200), makeCol(2, 200, 300)],
      columnClassifications: [
        makeColClass(0, 'specification', 'Switches In (A)', 'current'),
        makeColClass(1, 'sku', '3P', 'sku'),
        makeColClass(2, 'sku', '4P', 'sku'),
      ],
      rows: [
        {
          rowId: 'P1-T3-R0',
          rowIndex: 0,
          tableId: 'P1-T3',
          sectionId: 'P1-T3-S0',
          role: 'table_header',
          isHeaderCandidate: true,
          rawText: 'Switches',
          cells: [makeCell(0, 'Switches'), makeCell(1, ''), makeCell(2, '')],
        },
        {
          rowId: 'P1-T3-R1',
          rowIndex: 1,
          tableId: 'P1-T3',
          sectionId: 'P1-T3-S0',
          role: 'table_header',
          isHeaderCandidate: true,
          rawText: 'In (A) | 3P | 4P',
          cells: [makeCell(0, 'In (A)'), makeCell(1, '3P'), makeCell(2, '4P')],
        },
        {
          rowId: 'P1-T3-R2',
          rowIndex: 2,
          tableId: 'P1-T3',
          sectionId: 'P1-T3-S0',
          role: 'data',
          isHeaderCandidate: false,
          rawText: '250 | 4 202 99 | 4 203 00',
          cells: [makeCell(0, '250'), makeCell(1, '4 202 99'), makeCell(2, '4 203 00')],
        },
      ],
    };

    const out = resolveMatrixVariants(input);
    expect(out.familyAnchors).toHaveLength(1);
    expect(out.familyAnchors[0]!.seriesText).toBe('Switches');
    expect(out.acceptedAssociations.map((a) => a.explicitSku)).toEqual(['4 202 99', '4 203 00']);
    expect(out.acceptedAssociations.map((a) => a.evidence.skuColumnIndex)).toEqual([1, 2]);
    expect(out.acceptedAssociations.every((a) => a.rowRatings['current'] === '250')).toBe(true);
    expect(out.unresolvedRecords).toHaveLength(0);
  });

  it('Phase 2.53 negative controls: fails closed on missing title, generic header, unrelated banner, missing explicit SKU cols, and numeric title', () => {
    const baseCols = [
      makeColClass(0, 'specification', 'In (A)', 'current'),
      makeColClass(1, 'sku', '3P', 'sku'),
      makeColClass(2, 'sku', '4P', 'sku'),
    ];
    const mkInput = (rows: MatrixInputRow[], cols = baseCols, tableId = 'P1-T3'): MatrixResolverInput => ({
      tableId,
      page: 1,
      tableIndex: 3,
      columns: [makeCol(0, 0, 100), makeCol(1, 100, 200), makeCol(2, 200, 300)],
      columnClassifications: cols,
      rows,
    });
    const hdrRow = (idx: number): MatrixInputRow => ({
      rowId: `P1-T3-R${idx}`,
      rowIndex: idx,
      tableId: 'P1-T3',
      sectionId: 'P1-T3-S0',
      role: 'table_header',
      isHeaderCandidate: true,
      rawText: 'In (A) | 3P | 4P',
      cells: [makeCell(0, 'In (A)'), makeCell(1, '3P'), makeCell(2, '4P')],
    });
    const dataRow = (idx: number): MatrixInputRow => ({
      rowId: `P1-T3-R${idx}`,
      rowIndex: idx,
      tableId: 'P1-T3',
      sectionId: 'P1-T3-S0',
      role: 'data',
      isHeaderCandidate: false,
      rawText: '250 | 4 202 99 | 4 203 00',
      cells: [makeCell(0, '250'), makeCell(1, '4 202 99'), makeCell(2, '4 203 00')],
    });

    // 1. No descriptive title row
    const noTitleOut = resolveMatrixVariants(mkInput([hdrRow(0), dataRow(1)]));
    expect(noTitleOut.acceptedAssociations).toHaveLength(0);
    expect(noTitleOut.unresolvedRecords[0]?.reasonCode).toBe('MISSING_IN_TABLE_FAMILY_ANCHOR');

    // 2. Generic / non-descriptive header
    const genericTitle: MatrixInputRow = {
      rowId: 'P1-T3-R0',
      rowIndex: 0,
      tableId: 'P1-T3',
      sectionId: 'P1-T3-S0',
      role: 'table_header',
      isHeaderCandidate: true,
      rawText: 'Reference(s)',
      cells: [makeCell(0, 'Reference(s)'), makeCell(1, ''), makeCell(2, '')],
    };
    const genericOut = resolveMatrixVariants(mkInput([genericTitle, hdrRow(1), dataRow(2)]));
    expect(genericOut.acceptedAssociations).toHaveLength(0);
    expect(genericOut.unresolvedRecords[0]?.reasonCode).toBe('MISSING_IN_TABLE_FAMILY_ANCHOR');

    // 3. Unrelated page banner (different tableId)
    const crossTableBanner: MatrixInputRow = {
      rowId: 'P1-T0-R0',
      rowIndex: 0,
      tableId: 'P1-T0',
      sectionId: 'P1-T0-S0',
      role: 'banner',
      isHeaderCandidate: true,
      rawText: 'Unrelated Page Banner',
      cells: [makeCell(0, 'Unrelated Page Banner')],
    };
    const bannerOut = resolveMatrixVariants(mkInput([crossTableBanner, hdrRow(1), dataRow(2)]));
    expect(bannerOut.acceptedAssociations).toHaveLength(0);
    expect(bannerOut.unresolvedRecords.some((u) => u.reasonCode === 'MISSING_IN_TABLE_FAMILY_ANCHOR')).toBe(true);

    // 4. Ambiguous / non-explicit SKU columns
    const unknownCols = [
      makeColClass(0, 'specification', 'Switches In (A)', 'current'),
      makeColClass(1, 'unknown', '3P', null),
      makeColClass(2, 'unknown', '4P', null),
    ];
    const switchesTitle: MatrixInputRow = {
      rowId: 'P1-T3-R0',
      rowIndex: 0,
      tableId: 'P1-T3',
      sectionId: 'P1-T3-S0',
      role: 'table_header',
      isHeaderCandidate: true,
      rawText: 'Switches',
      cells: [makeCell(0, 'Switches'), makeCell(1, ''), makeCell(2, '')],
    };
    const noExplicitSkuOut = resolveMatrixVariants(mkInput([switchesTitle, hdrRow(1), dataRow(2)], unknownCols));
    expect(noExplicitSkuOut.acceptedAssociations).toHaveLength(0);
    expect(noExplicitSkuOut.unresolvedRecords[0]?.reasonCode).toBe('MISSING_IN_TABLE_FAMILY_ANCHOR');

    // 5. Numeric-only title row
    const numericTitle: MatrixInputRow = {
      rowId: 'P1-T3-R0',
      rowIndex: 0,
      tableId: 'P1-T3',
      sectionId: 'P1-T3-S0',
      role: 'table_header',
      isHeaderCandidate: true,
      rawText: '250',
      cells: [makeCell(0, '250'), makeCell(1, ''), makeCell(2, '')],
    };
    const numericOut = resolveMatrixVariants(mkInput([numericTitle, hdrRow(1), dataRow(2)]));
    expect(numericOut.acceptedAssociations).toHaveLength(0);
    expect(numericOut.unresolvedRecords[0]?.reasonCode).toBe('MISSING_IN_TABLE_FAMILY_ANCHOR');
  });

  it('Phase 2.67: promotes leading single-cell descriptive heading (Circuit breakers) in P1-T2 stack and resolves all 24 SKUs', () => {
    const p1t2Cols: ColumnClassification[] = [
      makeColClass(0, 'specification', '2. RANG In (A)', 'current'),
      makeColClass(1, 'sku', 'E 3P', 'sku'),
      makeColClass(2, 'unknown', '25 kA', null),
      makeColClass(3, 'sku', '25 kA 4P', 'sku'),
      makeColClass(4, 'sku', '36 kA 3P', 'sku'),
      makeColClass(5, 'sku', '36 kA 4P', 'sku'),
    ];
    const mkRow = (
      rowIndex: number,
      role: MatrixInputRow['role'],
      isHeaderCandidate: boolean,
      texts: string[],
    ): MatrixInputRow => ({
      rowId: `P1-T2-R${rowIndex}`,
      rowIndex,
      tableId: 'P1-T2',
      sectionId: 'P1-T2-S0',
      role,
      isHeaderCandidate,
      rawText: texts.filter(Boolean).join(' '),
      cells: texts.map((t, ci) => makeCell(ci, t)),
    });

    const rows: MatrixInputRow[] = [
      mkRow(0, 'table_header', true, ['2. RANG', 'E', '', '', '', '']),
      mkRow(1, 'unknown', false, ['Circuit breakers', '', '', '', '', '']),
      mkRow(2, 'table_header', true, ['', '', '25 kA', '', '36 kA', '']),
      mkRow(3, 'table_header', true, ['In (A)', '3P', '', '4P', '3P', '4P']),
      mkRow(4, 'data', false, ['100', '4 202 05', '', '4 202 15', '4 202 35', '4 202 45']),
      mkRow(5, 'data', false, ['160', '4 202 07', '', '4 202 17', '4 202 37', '4 202 47']),
      mkRow(6, 'data', false, ['200', '4 202 08', '', '4 202 18', '4 202 38', '4 202 48']),
      mkRow(7, 'data', false, ['250', '4 202 09', '', '4 202 19', '4 202 39', '4 202 49']),
      mkRow(8, 'unknown', false, ['', '', '50 kA', '', '', '']),
      mkRow(9, 'unknown', false, ['In (A)', '3P', '', '4P', '', '']),
      mkRow(10, 'data', false, ['100', '4 202 65', '', '4 202 75', '', '']),
      mkRow(11, 'data', false, ['160', '4 202 67', '', '4 202 77', '', '']),
      mkRow(12, 'data', false, ['200', '4 202 68', '', '4 202 78', '', '']),
      mkRow(13, 'data', false, ['250', '4 202 69', '', '4 202 79', '', '']),
    ];

    const out = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows,
    });

    expect(out.familyAnchors).toHaveLength(1);
    expect(out.familyAnchors[0]?.rowId).toBe('P1-T2-R1');
    expect(out.familyAnchors[0]?.seriesText).toBe('Circuit breakers');
    expect(out.acceptedAssociations).toHaveLength(24);
    const skus = out.acceptedAssociations.map((a) => a.explicitSku);
    expect(new Set(skus).size).toBe(24);
    expect(skus).toContain('4 202 05');
    expect(skus).toContain('4 202 49');
    expect(skus).toContain('4 202 65');
    expect(skus).toContain('4 202 79');
  });

  it('Phase 2.67: rejects marketing/prose banners, post-data headings, and missing-anchor tables', () => {
    const cols: ColumnClassification[] = [
      makeColClass(0, 'specification', 'In (A)', 'current'),
      makeColClass(1, 'sku', '3P', 'sku'),
      makeColClass(2, 'sku', '4P', 'sku'),
    ];
    const mkRow = (rowIndex: number, role: MatrixInputRow['role'], isHdr: boolean, texts: string[]): MatrixInputRow => ({
      rowId: `T-R${rowIndex}`,
      rowIndex,
      tableId: 'T',
      sectionId: 'T-S0',
      role,
      isHeaderCandidate: isHdr,
      rawText: texts.filter(Boolean).join(' '),
      cells: texts.map((t, ci) => makeCell(ci, t)),
    });

    // 1. Marketing/prose single-cell banner must not become an anchor
    const marketingOut = resolveMatrixVariants({
      tableId: 'T',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'unknown', false, ['Offering a new solution for industrial flow installations.', '', '']),
        mkRow(1, 'table_header', true, ['In (A)', '3P', '4P']),
        mkRow(2, 'data', false, ['100', '4 202 05', '4 202 15']),
      ],
    });
    expect(marketingOut.familyAnchors).toHaveLength(0);
    expect(marketingOut.acceptedAssociations).toHaveLength(0);
    expect(marketingOut.unresolvedRecords.some((r) => r.reasonCode === 'MISSING_IN_TABLE_FAMILY_ANCHOR')).toBe(true);

    // 2. Descriptive heading appearing AFTER the first product row must not retroactively become an anchor
    const postDataOut = resolveMatrixVariants({
      tableId: 'T',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'table_header', true, ['In (A)', '3P', '4P']),
        mkRow(1, 'data', false, ['100', '4 202 05', '4 202 15']),
        mkRow(2, 'unknown', false, ['Circuit breakers', '', '']),
        mkRow(3, 'table_header', true, ['In (A)', '3P', '4P']),
        mkRow(4, 'data', false, ['160', '4 202 07', '4 202 17']),
      ],
    });
    expect(postDataOut.familyAnchors).toHaveLength(0);
    expect(postDataOut.acceptedAssociations).toHaveLength(0);
    expect(postDataOut.unresolvedRecords.filter((r) => r.reasonCode === 'MISSING_IN_TABLE_FAMILY_ANCHOR')).toHaveLength(2);
  });

  it('Phase 2.69: inherits valid anchor across consecutive repeated-header section (P1-T2 S0 -> S1) and preserves 24 SKUs', () => {
    const p1t2Cols: ColumnClassification[] = [
      makeColClass(0, 'specification', '2. RANG In (A)', 'current'),
      makeColClass(1, 'sku', 'E 3P', 'sku'),
      makeColClass(2, 'unknown', '25 kA', null),
      makeColClass(3, 'sku', '25 kA 4P', 'sku'),
      makeColClass(4, 'sku', '36 kA 3P', 'sku'),
      makeColClass(5, 'sku', '36 kA 4P', 'sku'),
    ];
    const mkRow = (
      rowIndex: number,
      sectionId: string,
      role: MatrixInputRow['role'],
      isHeaderCandidate: boolean,
      texts: string[],
    ): MatrixInputRow => ({
      rowId: `P1-T2-R${rowIndex}`,
      rowIndex,
      tableId: 'P1-T2',
      sectionId,
      role,
      isHeaderCandidate,
      rawText: texts.filter(Boolean).join(' '),
      cells: texts.map((t, ci) => makeCell(ci, t)),
    });

    const rows: MatrixInputRow[] = [
      mkRow(0, 'P1-T2-S0', 'table_header', true, ['2. RANG', 'E', '', '', '', '']),
      mkRow(1, 'P1-T2-S0', 'unknown', false, ['Circuit breakers', '', '', '', '', '']),
      mkRow(2, 'P1-T2-S0', 'table_header', true, ['', '', '25 kA', '', '36 kA', '']),
      mkRow(3, 'P1-T2-S0', 'table_header', true, ['In (A)', '3P', '', '4P', '3P', '4P']),
      mkRow(4, 'P1-T2-S0', 'data', false, ['100', '4 202 05', '', '4 202 15', '4 202 35', '4 202 45']),
      mkRow(5, 'P1-T2-S0', 'data', false, ['160', '4 202 07', '', '4 202 17', '4 202 37', '4 202 47']),
      mkRow(6, 'P1-T2-S0', 'data', false, ['200', '4 202 08', '', '4 202 18', '4 202 38', '4 202 48']),
      mkRow(7, 'P1-T2-S0', 'data', false, ['250', '4 202 09', '', '4 202 19', '4 202 39', '4 202 49']),
      mkRow(8, 'P1-T2-S0', 'unknown', false, ['', '', '50 kA', '', '', '']),
      // S1 begins with repeated table_header (isHeaderCandidate = false)
      mkRow(9, 'P1-T2-S1', 'table_header', false, ['In (A)', '3P', '', '4P', '', '']),
      mkRow(10, 'P1-T2-S1', 'data', false, ['100', '4 202 65', '', '4 202 75', '', '']),
      mkRow(11, 'P1-T2-S1', 'data', false, ['160', '4 202 67', '', '4 202 77', '', '']),
      mkRow(12, 'P1-T2-S1', 'data', false, ['200', '4 202 68', '', '4 202 78', '', '']),
      mkRow(13, 'P1-T2-S1', 'data', false, ['250', '4 202 69', '', '4 202 79', '', '']),
    ];

    const out = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows,
    });

    expect(out.familyAnchors).toHaveLength(1);
    expect(out.acceptedAssociations).toHaveLength(24);
    const s1Assocs = out.acceptedAssociations.filter((a) => a.provenance.sectionId === 'P1-T2-S1');
    expect(s1Assocs).toHaveLength(8);
    for (const a of s1Assocs) {
      expect(a.familyAnchor.rowId).toBe('P1-T2-R1');
      expect(a.familyAnchor.seriesText).toBe('Circuit breakers');
      expect(a.evidence.familyAnchorRowId).toBe('P1-T2-R1');
    }
    expect(new Set(out.acceptedAssociations.map((a) => a.explicitSku)).size).toBe(24);
  });

  it('Phase 2.69: blocks cross-section inheritance on section_heading, banner, non-subset SKU cols, missing/conflicting prior anchor, non-consecutive sections, and preserves own new anchor', () => {
    const baseCols: ColumnClassification[] = [
      makeColClass(0, 'specification', 'In (A)', 'current'),
      makeColClass(1, 'sku', '3P', 'sku'),
      makeColClass(2, 'sku', '4P', 'sku'),
    ];
    const mkRow = (
      rowIndex: number,
      sectionId: string,
      role: MatrixInputRow['role'],
      isHeaderCandidate: boolean,
      texts: string[],
    ): MatrixInputRow => ({
      rowId: `T-R${rowIndex}`,
      rowIndex,
      tableId: 'T',
      sectionId,
      role,
      isHeaderCandidate,
      rawText: texts.filter(Boolean).join(' '),
      cells: texts.map((t, ci) => makeCell(ci, t)),
    });

    // 1. Section beginning with section_heading or banner must not inherit
    const secHeadingOut = resolveMatrixVariants({
      tableId: 'T',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: baseCols,
      rows: [
        mkRow(0, 'T-S0', 'banner', true, ['Circuit breakers', '', '']),
        mkRow(1, 'T-S0', 'data', false, ['100', '4 202 05', '4 202 15']),
        mkRow(2, 'T-S1', 'section_heading', false, ['In (A)', '3P', '4P']),
        mkRow(3, 'T-S1', 'data', false, ['160', '4 202 07', '4 202 17']),
      ],
    });
    expect(secHeadingOut.acceptedAssociations).toHaveLength(2);
    expect(secHeadingOut.unresolvedRecords.some((r) => r.rowId === 'T-R3' && r.reasonCode === 'MISSING_IN_TABLE_FAMILY_ANCHOR')).toBe(true);

    const bannerBlockOut = resolveMatrixVariants({
      tableId: 'T',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: baseCols,
      rows: [
        mkRow(0, 'T-S0', 'banner', true, ['Circuit breakers', '', '']),
        mkRow(1, 'T-S0', 'data', false, ['100', '4 202 05', '4 202 15']),
        mkRow(2, 'T-S1', 'banner', false, ['In (A)', '3P', '4P']),
        mkRow(3, 'T-S1', 'data', false, ['160', '4 202 07', '4 202 17']),
      ],
    });
    expect(bannerBlockOut.acceptedAssociations).toHaveLength(2);
    expect(bannerBlockOut.unresolvedRecords.some((r) => r.rowId === 'T-R3' && r.reasonCode === 'MISSING_IN_TABLE_FAMILY_ANCHOR')).toBe(true);

    // 2. Non-subset SKU columns in S1 (e.g., extra unknown_fallback SKU column at col 3) must not inherit
    const shiftedCols: ColumnClassification[] = [
      makeColClass(0, 'specification', 'In (A)', 'current'),
      makeColClass(1, 'sku', '3P', 'sku'),
      makeColClass(2, 'sku', '4P', 'sku'),
      makeColClass(3, 'unknown', 'Extra', null),
    ];
    const mkShiftedRow = (rowIndex: number, skuText: string, ratingText: string): MatrixInputRow => ({
      rowId: `T-R${rowIndex}`,
      rowIndex,
      tableId: 'T',
      sectionId: 'T-S1',
      role: 'data',
      isHeaderCandidate: false,
      rawText: `${ratingText} ${skuText}`,
      cells: [
        makeCell(0, ratingText),
        makeCell(1, ''),
        makeCell(2, ''),
        { ...makeCell(3, skuText), colSpan: 2 },
      ],
    });
    const shiftedOut = resolveMatrixVariants({
      tableId: 'T',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: shiftedCols,
      rows: [
        mkRow(0, 'T-S0', 'banner', true, ['Circuit breakers', '', '', '']),
        mkRow(1, 'T-S0', 'data', false, ['100', '4 202 05', '', '']),
        mkRow(2, 'T-S1', 'table_header', false, ['In (A)', '3P', '4P', 'Extra']),
        mkShiftedRow(3, 'EZC100B3015', '160'),
        mkShiftedRow(4, 'EZC100B3020', '200'),
        mkShiftedRow(5, 'EZC100B3025', '250'),
        mkShiftedRow(6, 'EZC100B3030', '300'),
        mkShiftedRow(7, 'EZC100B3040', '400'),
      ],
    });
    expect(shiftedOut.acceptedAssociations).toHaveLength(1);
    expect(shiftedOut.unresolvedRecords.some((r) => r.rowId === 'T-R3' && r.reasonCode === 'MISSING_IN_TABLE_FAMILY_ANCHOR')).toBe(true);

    // 3. Preceding section without valid anchor or with conflicting anchors must not inherit
    const noPriorOut = resolveMatrixVariants({
      tableId: 'T',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: baseCols,
      rows: [
        mkRow(0, 'T-S0', 'table_header', true, ['In (A)', '3P', '4P']),
        mkRow(1, 'T-S0', 'data', false, ['100', '4 202 05', '4 202 15']),
        mkRow(2, 'T-S1', 'table_header', false, ['In (A)', '3P', '4P']),
        mkRow(3, 'T-S1', 'data', false, ['160', '4 202 07', '4 202 17']),
      ],
    });
    expect(noPriorOut.acceptedAssociations).toHaveLength(0);
    expect(noPriorOut.unresolvedRecords.filter((r) => r.reasonCode === 'MISSING_IN_TABLE_FAMILY_ANCHOR')).toHaveLength(2);

    const conflictPriorOut = resolveMatrixVariants({
      tableId: 'T',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: baseCols,
      rows: [
        mkRow(0, 'T-S0', 'banner', true, ['', 'EasyPact', '3VA1']),
        mkRow(1, 'T-S0', 'data', false, ['100', '4 202 05', '4 202 15']),
        mkRow(2, 'T-S1', 'table_header', false, ['In (A)', '3P', '4P']),
        mkRow(3, 'T-S1', 'data', false, ['160', '4 202 07', '4 202 17']),
      ],
    });
    expect(conflictPriorOut.acceptedAssociations).toHaveLength(0);
    expect(conflictPriorOut.unresolvedRecords.some((r) => r.rowId === 'T-R3' && r.reasonCode === 'MISSING_IN_TABLE_FAMILY_ANCHOR')).toBe(true);

    // 4. Non-consecutive sections (S0 -> S2) must not inherit
    const nonConsecOut = resolveMatrixVariants({
      tableId: 'T',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: baseCols,
      rows: [
        mkRow(0, 'T-S0', 'banner', true, ['Circuit breakers', '', '']),
        mkRow(1, 'T-S0', 'data', false, ['100', '4 202 05', '4 202 15']),
        mkRow(2, 'T-S2', 'table_header', false, ['In (A)', '3P', '4P']),
        mkRow(3, 'T-S2', 'data', false, ['160', '4 202 07', '4 202 17']),
      ],
    });
    expect(nonConsecOut.acceptedAssociations).toHaveLength(2);
    expect(nonConsecOut.unresolvedRecords.some((r) => r.rowId === 'T-R3' && r.reasonCode === 'MISSING_IN_TABLE_FAMILY_ANCHOR')).toBe(true);

    // 5. Valid new independent anchor in S1 is not overwritten by inherited anchor
    const ownAnchorOut = resolveMatrixVariants({
      tableId: 'T',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: baseCols,
      rows: [
        mkRow(0, 'T-S0', 'banner', true, ['Circuit breakers', '', '']),
        mkRow(1, 'T-S0', 'data', false, ['100', '4 202 05', '4 202 15']),
        mkRow(2, 'T-S1', 'banner', true, ['Trip-free switches', '', '']),
        mkRow(3, 'T-S1', 'table_header', false, ['In (A)', '3P', '4P']),
        mkRow(4, 'T-S1', 'data', false, ['250', '4 202 99', '4 203 00']),
      ],
    });
    expect(ownAnchorOut.acceptedAssociations).toHaveLength(4);
    const s1Own = ownAnchorOut.acceptedAssociations.filter((a) => a.provenance.sectionId === 'T-S1');
    expect(s1Own).toHaveLength(2);
    expect(s1Own[0]?.familyAnchor.seriesText).toBe('Trip-free switches');
  });

  it('Phase 2.71: validates external inheritedSectionContext and exports explicit sectionContext', () => {
    const p1t2Cols: ColumnClassification[] = [
      makeColClass(0, 'specification', '2. RANG In (A)', 'current'),
      makeColClass(1, 'sku', 'E 3P', 'sku'),
      makeColClass(2, 'unknown', '25 kA', null),
      makeColClass(3, 'sku', '25 kA 4P', 'sku'),
      makeColClass(4, 'sku', '36 kA 3P', 'sku'),
      makeColClass(5, 'sku', '36 kA 4P', 'sku'),
    ];
    const mkRow = (
      rowIndex: number,
      sectionId: string,
      role: MatrixInputRow['role'],
      isHeaderCandidate: boolean,
      texts: string[],
    ): MatrixInputRow => ({
      rowId: `P1-T2-R${rowIndex}`,
      rowIndex,
      tableId: 'P1-T2',
      sectionId,
      role,
      isHeaderCandidate,
      rawText: texts.filter(Boolean).join(' '),
      cells: texts.map((t, ci) => makeCell(ci, t)),
    });

    const s0Out = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows: [
        mkRow(0, 'P1-T2-S0', 'table_header', true, ['2. RANG', 'E', '', '', '', '']),
        mkRow(1, 'P1-T2-S0', 'unknown', false, ['Circuit breakers', '', '', '', '', '']),
        mkRow(2, 'P1-T2-S0', 'table_header', true, ['', '', '25 kA', '', '36 kA', '']),
        mkRow(3, 'P1-T2-S0', 'table_header', true, ['In (A)', '3P', '', '4P', '3P', '4P']),
        mkRow(4, 'P1-T2-S0', 'data', false, ['100', '4 202 05', '', '4 202 15', '4 202 35', '4 202 45']),
      ],
    });
    expect(s0Out.sectionContext).toBeTruthy();
    expect(s0Out.sectionContext?.anchorOrigin).toBe('independent');
    expect(s0Out.sectionContext?.familyAnchor.rowId).toBe('P1-T2-R1');

    // Valid external context -> S1 inherits P1-T2-R1
    const s1Rows = [
      mkRow(9, 'P1-T2-S1', 'table_header', false, ['In (A)', '3P', '', '4P', '', '']),
      mkRow(10, 'P1-T2-S1', 'data', false, ['100', '4 202 65', '', '4 202 75', '', '']),
    ];
    const s1Out = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows: s1Rows,
      inheritedSectionContext: s0Out.sectionContext,
    });
    expect(s1Out.acceptedAssociations).toHaveLength(2);
    expect(s1Out.acceptedAssociations[0]?.familyAnchor.rowId).toBe('P1-T2-R1');
    expect(s1Out.sectionContext?.anchorOrigin).toBe('inherited');

    // Other tableId rejected
    const wrongTableOut = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows: s1Rows,
      inheritedSectionContext: { ...s0Out.sectionContext!, tableId: 'OTHER-T' },
    });
    expect(wrongTableOut.acceptedAssociations).toHaveLength(0);
    expect(wrongTableOut.unresolvedRecords[0]?.reasonCode).toBe('MISSING_IN_TABLE_FAMILY_ANCHOR');

    // Non-consecutive section rejected
    const nonConsecOut = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows: [
        mkRow(9, 'P1-T2-S2', 'table_header', false, ['In (A)', '3P', '', '4P', '', '']),
        mkRow(10, 'P1-T2-S2', 'data', false, ['100', '4 202 65', '', '4 202 75', '', '']),
      ],
      inheritedSectionContext: s0Out.sectionContext,
    });
    expect(nonConsecOut.acceptedAssociations).toHaveLength(0);

    // Conflict context rejected
    const conflictCtxOut = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows: s1Rows,
      inheritedSectionContext: { ...s0Out.sectionContext!, hadConflict: true },
    });
    expect(conflictCtxOut.acceptedAssociations).toHaveLength(0);
  });

  it('Phase 2.77: associates horizontal 25 kA / 36 kA group headers and trailing 50 kA group heading while failing closed on ambiguous/missing kA headers', () => {
    const p1t2Cols: ColumnClassification[] = [
      makeColClass(0, 'specification', '2. RANG In (A)', 'current'),
      makeColClass(1, 'sku', 'E 3P', 'sku'),
      makeColClass(2, 'unknown', '25 kA', null),
      makeColClass(3, 'sku', '25 kA 4P', 'sku'),
      makeColClass(4, 'sku', '36 kA 3P', 'sku'),
      makeColClass(5, 'sku', '36 kA 4P', 'sku'),
    ];
    const mkRow = (
      rowIndex: number,
      sectionId: string,
      role: MatrixInputRow['role'],
      isHeaderCandidate: boolean,
      texts: string[],
    ): MatrixInputRow => ({
      rowId: `P1-T2-R${rowIndex}`,
      rowIndex,
      tableId: 'P1-T2',
      sectionId,
      role,
      isHeaderCandidate,
      rawText: texts.filter(Boolean).join(' '),
      cells: texts.map((t, ci) => makeCell(ci, t)),
    });

    const s0Out = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows: [
        mkRow(0, 'P1-T2-S0', 'table_header', true, ['2. RANG', 'E', '', '', '', '']),
        mkRow(1, 'P1-T2-S0', 'unknown', false, ['Circuit breakers', '', '', '', '', '']),
        mkRow(2, 'P1-T2-S0', 'table_header', true, ['', '', '25 kA', '', '36 kA', '']),
        mkRow(3, 'P1-T2-S0', 'table_header', true, ['In (A)', '3P', '', '4P', '3P', '4P']),
        mkRow(4, 'P1-T2-S0', 'data', false, ['100', '4 202 05', '', '4 202 15', '4 202 35', '4 202 45']),
        mkRow(8, 'P1-T2-S0', 'unknown', false, ['', '', '50 kA', '', '', '']),
      ],
    });
    const s0BySku = new Map(s0Out.acceptedAssociations.map((a) => [a.explicitSku, a]));
    expect(s0BySku.get('4 202 05')?.breakingCapacity?.rawText).toBe('25 kA');
    expect(s0BySku.get('4 202 15')?.breakingCapacity?.rawText).toBe('25 kA');
    expect(s0BySku.get('4 202 35')?.breakingCapacity?.rawText).toBe('36 kA');
    expect(s0BySku.get('4 202 45')?.breakingCapacity?.rawText).toBe('36 kA');
    expect(s0Out.sectionContext?.trailingGroupHeading?.rawText).toBe('50 kA');

    // S1 inherits 50 kA without leaking 25/36 kA
    const s1Out = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows: [
        mkRow(9, 'P1-T2-S1', 'table_header', false, ['In (A)', '3P', '', '4P', '', '']),
        mkRow(10, 'P1-T2-S1', 'data', false, ['100', '4 202 65', '', '4 202 75', '', '']),
      ],
      inheritedSectionContext: s0Out.sectionContext,
    });
    expect(s1Out.acceptedAssociations.map((a) => a.breakingCapacity?.rawText)).toEqual(['50 kA', '50 kA']);
    expect(s1Out.sectionContext?.trailingGroupHeading).toBeNull();

    // Conflicting kA header rows fail closed (no breakingCapacity emitted)
    const conflictKaOut = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows: [
        mkRow(0, 'P1-T2-S0', 'banner', true, ['Circuit breakers', '', '', '', '', '']),
        mkRow(1, 'P1-T2-S0', 'table_header', true, ['', '', '25 kA', '', '36 kA', '']),
        mkRow(2, 'P1-T2-S0', 'table_header', true, ['', '', '50 kA', '', '70 kA', '']),
        mkRow(3, 'P1-T2-S0', 'data', false, ['100', '4 202 05', '', '4 202 15', '4 202 35', '4 202 45']),
      ],
    });
    expect(conflictKaOut.acceptedAssociations).toHaveLength(4);
    expect(conflictKaOut.acceptedAssociations.every((a) => !a.breakingCapacity)).toBe(true);
  });

  it('Phase 2.80 (Test A): does not inherit trailing kA heading when next section lacks a repeated table header', () => {
    const p1t2Cols: ColumnClassification[] = [
      makeColClass(0, 'specification', '2. RANG In (A)', 'current'),
      makeColClass(1, 'sku', 'E 3P', 'sku'),
      makeColClass(2, 'unknown', '25 kA', null),
      makeColClass(3, 'sku', '25 kA 4P', 'sku'),
      makeColClass(4, 'sku', '36 kA 3P', 'sku'),
      makeColClass(5, 'sku', '36 kA 4P', 'sku'),
    ];
    const mkRow = (
      rowIndex: number,
      sectionId: string,
      role: MatrixInputRow['role'],
      isHeaderCandidate: boolean,
      texts: string[],
    ): MatrixInputRow => ({
      rowId: `P1-T2-R${rowIndex}`,
      rowIndex,
      tableId: 'P1-T2',
      sectionId,
      role,
      isHeaderCandidate,
      rawText: texts.filter(Boolean).join(' '),
      cells: texts.map((t, ci) => makeCell(ci, t)),
    });

    const s0Out = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows: [
        mkRow(0, 'P1-T2-S0', 'table_header', true, ['2. RANG', 'E', '', '', '', '']),
        mkRow(1, 'P1-T2-S0', 'unknown', false, ['Circuit breakers', '', '', '', '', '']),
        mkRow(2, 'P1-T2-S0', 'table_header', true, ['', '', '25 kA', '', '36 kA', '']),
        mkRow(3, 'P1-T2-S0', 'table_header', true, ['In (A)', '3P', '', '4P', '3P', '4P']),
        mkRow(4, 'P1-T2-S0', 'data', false, ['100', '4 202 05', '', '4 202 15', '4 202 35', '4 202 45']),
        mkRow(8, 'P1-T2-S0', 'unknown', false, ['', '', '50 kA', '', '', '']),
      ],
    });
    const s0BySku = new Map(s0Out.acceptedAssociations.map((a) => [a.explicitSku, a]));
    expect(s0BySku.get('4 202 05')?.breakingCapacity?.rawText).toBe('25 kA');
    expect(s0BySku.get('4 202 35')?.breakingCapacity?.rawText).toBe('36 kA');
    expect(s0Out.sectionContext?.trailingGroupHeading?.rawText).toBe('50 kA');

    // S1 starts directly with data rows and NO repeated table header
    const s1Out = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows: [
        mkRow(9, 'P1-T2-S1', 'data', false, ['100', '4 202 65', '', '4 202 75', '', '']),
      ],
      inheritedSectionContext: s0Out.sectionContext,
    });
    expect(s1Out.acceptedAssociations).toHaveLength(0);
    expect(s1Out.acceptedAssociations.every((a) => !a.breakingCapacity)).toBe(true);
  });

  it('Phase 2.80 (Test B): does not inherit trailing kA heading without a valid inherited family anchor or when S1 has its own family anchor', () => {
    const p1t2Cols: ColumnClassification[] = [
      makeColClass(0, 'specification', '2. RANG In (A)', 'current'),
      makeColClass(1, 'sku', 'E 3P', 'sku'),
      makeColClass(2, 'unknown', '25 kA', null),
      makeColClass(3, 'sku', '25 kA 4P', 'sku'),
      makeColClass(4, 'sku', '36 kA 3P', 'sku'),
      makeColClass(5, 'sku', '36 kA 4P', 'sku'),
    ];
    const mkRow = (
      rowIndex: number,
      sectionId: string,
      role: MatrixInputRow['role'],
      isHeaderCandidate: boolean,
      texts: string[],
    ): MatrixInputRow => ({
      rowId: `P1-T2-R${rowIndex}`,
      rowIndex,
      tableId: 'P1-T2',
      sectionId,
      role,
      isHeaderCandidate,
      rawText: texts.filter(Boolean).join(' '),
      cells: texts.map((t, ci) => makeCell(ci, t)),
    });

    // Subcase 1: Previous section S0 has no valid family anchor
    const noAnchorS0 = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows: [
        mkRow(0, 'P1-T2-S0', 'table_header', true, ['In (A)', '3P', '', '4P', '', '']),
        mkRow(1, 'P1-T2-S0', 'data', false, ['100', '4 202 05', '', '4 202 15', '', '']),
        mkRow(2, 'P1-T2-S0', 'unknown', false, ['', '', '50 kA', '', '', '']),
      ],
    });
    expect(noAnchorS0.sectionContext?.familyAnchor ?? null).toBeNull();
    const noAnchorS1 = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows: [
        mkRow(3, 'P1-T2-S1', 'table_header', false, ['In (A)', '3P', '', '4P', '', '']),
        mkRow(4, 'P1-T2-S1', 'data', false, ['100', '4 202 65', '', '4 202 75', '', '']),
      ],
      inheritedSectionContext: noAnchorS0.sectionContext,
    });
    expect(noAnchorS1.acceptedAssociations).toHaveLength(0);
    expect(noAnchorS1.acceptedAssociations.every((a) => !a.breakingCapacity)).toBe(true);

    // Subcase 2: S0 has valid anchor + trailing 50 kA, but S1 has its own independent family anchor
    const validS0 = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows: [
        mkRow(0, 'P1-T2-S0', 'table_header', true, ['2. RANG', 'E', '', '', '', '']),
        mkRow(1, 'P1-T2-S0', 'unknown', false, ['Circuit breakers', '', '', '', '', '']),
        mkRow(2, 'P1-T2-S0', 'table_header', true, ['', '', '25 kA', '', '36 kA', '']),
        mkRow(3, 'P1-T2-S0', 'table_header', true, ['In (A)', '3P', '', '4P', '3P', '4P']),
        mkRow(4, 'P1-T2-S0', 'data', false, ['100', '4 202 05', '', '4 202 15', '4 202 35', '4 202 45']),
        mkRow(8, 'P1-T2-S0', 'unknown', false, ['', '', '50 kA', '', '', '']),
      ],
    });
    expect(validS0.sectionContext?.trailingGroupHeading?.rawText).toBe('50 kA');

    const ownAnchorS1 = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows: [
        mkRow(9, 'P1-T2-S1', 'banner', true, ['Switches', '', '', '', '', '']),
        mkRow(10, 'P1-T2-S1', 'table_header', false, ['In (A)', '3P', '', '4P', '', '']),
        mkRow(11, 'P1-T2-S1', 'data', false, ['100', '4 202 65', '', '4 202 75', '', '']),
      ],
      inheritedSectionContext: validS0.sectionContext,
    });
    expect(ownAnchorS1.acceptedAssociations).toHaveLength(2);
    expect(ownAnchorS1.acceptedAssociations.every((a) => !a.breakingCapacity)).toBe(true);
  });

  it('Phase 2.80 (Test C): fails closed on malformed or unsupported kA headings while preserving valid 25 kA control', () => {
    const p1t2Cols: ColumnClassification[] = [
      makeColClass(0, 'specification', 'In (A)', 'current'),
      makeColClass(1, 'sku', '3P', 'sku'),
      makeColClass(2, 'unknown', 'Group', null),
      makeColClass(3, 'sku', '4P', 'sku'),
      makeColClass(4, 'sku', '3P alt', 'sku'),
      makeColClass(5, 'sku', '4P alt', 'sku'),
    ];
    const mkRow = (
      rowIndex: number,
      sectionId: string,
      role: MatrixInputRow['role'],
      isHeaderCandidate: boolean,
      texts: string[],
    ): MatrixInputRow => ({
      rowId: `P1-T2-R${rowIndex}`,
      rowIndex,
      tableId: 'P1-T2',
      sectionId,
      role,
      isHeaderCandidate,
      rawText: texts.filter(Boolean).join(' '),
      cells: texts.map((t, ci) => makeCell(ci, t)),
    });

    for (const malformed of ['~25 kA', '25 kA / 36 kA', '25 MVA']) {
      const horizOut = resolveMatrixVariants({
        tableId: 'P1-T2',
        page: 1,
        tableIndex: 2,
        columns: [],
        columnClassifications: p1t2Cols,
        rows: [
          mkRow(0, 'P1-T2-S0', 'banner', true, ['Circuit breakers', '', '', '', '', '']),
          mkRow(1, 'P1-T2-S0', 'table_header', true, ['', '', malformed, '', malformed, '']),
          mkRow(2, 'P1-T2-S0', 'table_header', true, ['In (A)', '3P', '', '4P', '3P', '4P']),
          mkRow(3, 'P1-T2-S0', 'data', false, ['100', '4 202 05', '', '4 202 15', '4 202 35', '4 202 45']),
          mkRow(4, 'P1-T2-S0', 'unknown', false, ['', '', malformed, '', '', '']),
        ],
      });
      expect(horizOut.acceptedAssociations).toHaveLength(4);
      expect(horizOut.acceptedAssociations.every((a) => !a.breakingCapacity)).toBe(true);
      expect(horizOut.sectionContext?.trailingGroupHeading).toBeNull();
    }

    // Positive control: valid 25 kA and 36 kA headings still associate properly
    const validOut = resolveMatrixVariants({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: p1t2Cols,
      rows: [
        mkRow(0, 'P1-T2-S0', 'banner', true, ['Circuit breakers', '', '', '', '', '']),
        mkRow(1, 'P1-T2-S0', 'table_header', true, ['', '', '25 kA', '', '36 kA', '']),
        mkRow(2, 'P1-T2-S0', 'table_header', true, ['In (A)', '3P', '', '4P', '3P', '4P']),
        mkRow(3, 'P1-T2-S0', 'data', false, ['100', '4 202 05', '', '4 202 15', '4 202 35', '4 202 45']),
      ],
    });
    const validBySku = new Map(validOut.acceptedAssociations.map((a) => [a.explicitSku, a]));
    expect(validBySku.get('4 202 05')?.breakingCapacity?.rawText).toBe('25 kA');
    expect(validBySku.get('4 202 35')?.breakingCapacity?.rawText).toBe('36 kA');
  });

  it('Phase 2.98: resolves descriptive family anchor from mixed table_header row (Pack | Cat.Nos | MCCBs with energy metering) and fails closed on generic-only headers', () => {
    const cols: ColumnClassification[] = [
      makeColClass(0, 'unknown', 'Pack', null),
      makeColClass(1, 'sku', 'Cat.Nos', 'sku'),
      makeColClass(2, 'sku', 'Cat.Nos', 'sku'),
      makeColClass(3, 'specification', 'In (A)', 'current'),
    ];
    const mkRow = (
      rowIndex: number,
      role: MatrixInputRow['role'],
      isHeaderCandidate: boolean,
      texts: string[],
    ): MatrixInputRow => ({
      rowIndex,
      rowId: `P32-T0-R${rowIndex}`,
      tableId: 'P32-T0',
      sectionId: 'P32-T0-S0',
      role,
      isHeaderCandidate,
      rawText: texts.filter(Boolean).join(' | '),
      cells: texts.map((t, ci) => makeCell(ci, t)),
    });

    const out = resolveMatrixVariants({
      tableId: 'P32-T0',
      page: 32,
      tableIndex: 0,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'table_header', true, ['Pack', 'Cat.Nos', '', 'MCCBs with energy metering']),
        mkRow(1, 'unknown', false, ['', '3P', '4P', 'In (A)']),
        mkRow(2, 'data', false, ['1', '420 402', '420 412', '40']),
      ],
    });
    expect(out.acceptedAssociations).toHaveLength(2);
    expect(out.familyAnchors).toHaveLength(1);
    expect(out.familyAnchors[0]!.seriesText).toBe('MCCBs with energy metering');

    // Negative control: generic-only header row must fail closed with MISSING_IN_TABLE_FAMILY_ANCHOR
    const genericOnlyOut = resolveMatrixVariants({
      tableId: 'P32-T0',
      page: 32,
      tableIndex: 0,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'table_header', true, ['Pack', 'Cat.Nos', '', 'In (A)']),
        mkRow(1, 'data', false, ['1', '420 402', '420 412', '40']),
      ],
    });
    expect(genericOnlyOut.acceptedAssociations).toHaveLength(0);
    expect(genericOnlyOut.unresolvedRecords[0]?.reasonCode).toBe('MISSING_IN_TABLE_FAMILY_ANCHOR');
  });

  it('Phase 3.02: inherits verified preceding-table banner on same page only when section lacks its own anchor', () => {
    const cols: ColumnClassification[] = [
      makeColClass(0, 'specification', 'Rating', 'current'),
      makeColClass(1, 'sku', '3P 3t', 'sku'),
    ];
    const mkRow = (
      rowIndex: number,
      role: MatrixInputRow['role'],
      isHeaderCandidate: boolean,
      texts: string[],
    ): MatrixInputRow => ({
      rowIndex,
      rowId: `P73-T1-R${rowIndex}`,
      tableId: 'P73-T1',
      sectionId: 'P73-T1-S0',
      role,
      isHeaderCandidate,
      rawText: texts.filter(Boolean).join(' | '),
      cells: texts.map((t, ci) => makeCell(ci, t)),
    });

    // 1. P73-T1 lacks in-table anchor -> inherits P73-T0 trailing banner
    const inheritedOut = resolveMatrixVariants({
      tableId: 'P73-T1',
      page: 73,
      tableIndex: 1,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'table_header', true, ['Rating', '3P 3t']),
        mkRow(1, 'data', false, ['15 A', 'EZC100F3015']),
        mkRow(2, 'data', false, ['16 A', 'EZC100F3016']),
      ],
      precedingTableBanner: {
        text: 'EasyPact EZC100/125F 3P 10 kA 400/415 V With thermal magnetic trip unit',
        page: 73,
        sourceTableId: 'P73-T0',
        row: 11,
      },
    });
    expect(inheritedOut.acceptedAssociations).toHaveLength(2);
    expect(inheritedOut.familyAnchors[0]?.seriesText).toContain('EasyPact EZC100/125F');

    // 2. Table with its own family anchor must NOT use precedingTableBanner
    const ownAnchorOut = resolveMatrixVariants({
      tableId: 'P73-T1',
      page: 73,
      tableIndex: 1,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'banner', false, ['EasyPact EZC100/125N 3P 15 kA 400/415 V']),
        mkRow(1, 'table_header', true, ['Rating', '3P 3t']),
        mkRow(2, 'data', false, ['15 A', 'EZC100N3015']),
      ],
      precedingTableBanner: {
        text: 'EasyPact EZC100/125F 3P 10 kA 400/415 V',
        page: 73,
        sourceTableId: 'P73-T0',
        row: 11,
      },
    });
    expect(ownAnchorOut.acceptedAssociations).toHaveLength(1);
    expect(ownAnchorOut.familyAnchors).toHaveLength(1);
    expect(ownAnchorOut.familyAnchors[0]?.seriesText).toBe('EasyPact EZC100/125N 3P 15 kA 400/415 V');

    // 3. Cross-page precedingTableBanner must fail closed
    const crossPageOut = resolveMatrixVariants({
      tableId: 'P73-T1',
      page: 73,
      tableIndex: 1,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkRow(0, 'table_header', true, ['Rating', '3P 3t']),
        mkRow(1, 'data', false, ['15 A', 'EZC100F3015']),
      ],
      precedingTableBanner: {
        text: 'EasyPact EZC100/125F 3P 10 kA 400/415 V',
        page: 72,
        sourceTableId: 'P72-T0',
        row: 10,
      },
    });
    expect(crossPageOut.acceptedAssociations).toHaveLength(0);
    expect(crossPageOut.unresolvedRecords[0]?.reasonCode).toBe('MISSING_IN_TABLE_FAMILY_ANCHOR');
  });

  it('Phase 3.05: accepts single terminal footnote asterisk only in verified SKU columns on strong base SKUs, rejecting wildcards, repeated/embedded asterisks, and unverified columns', () => {
    // Accepted in verified SKU column
    expect(isValidCommercialMatrixSku('140G-J2H3-D25*', true)).toBe(true);
    expect(isValidCommercialMatrixSku('140G-J2H4-D25*', true)).toBe(true);
    expect(isValidCommercialMatrixSku('140G-J2H3-D25', true)).toBe(true);
    expect(isValidCommercialMatrixSku('140G-J2H4-D25', true)).toBe(true);

    // Rejected in unverified SKU column
    expect(isValidCommercialMatrixSku('140G-J2H3-D25*', false)).toBe(false);
    expect(isValidCommercialMatrixSku('140G-J2H4-D25*', false)).toBe(false);

    // Wildcards, repeated trailing asterisks, embedded asterisks, and weak bases rejected even in verified columns
    expect(isValidCommercialMatrixSku('140G-*', true)).toBe(false);
    expect(isValidCommercialMatrixSku('EZC*', true)).toBe(false);
    expect(isValidCommercialMatrixSku('140G-J2H3-D25**', true)).toBe(false);
    expect(isValidCommercialMatrixSku('140G-J2H3-*', true)).toBe(false);
    expect(isValidCommercialMatrixSku('140G-J2H3*-D25', true)).toBe(false);
    expect(isValidCommercialMatrixSku('140G*J2H3-D25', true)).toBe(false);
  });
});
