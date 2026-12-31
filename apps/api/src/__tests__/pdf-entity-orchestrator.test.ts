import fs from 'fs';
import { describe, expect, it, vi } from 'vitest';
import {
  orchestrateEntityAssembly,
  routeSectionForAssembly,
  type EntityAssemblyOrchestratorOutput,
  type OrchestratorInput,
  type OrchestratorInputCell,
  type OrchestratorInputRow,
} from '../services/extract/pdf-entity-orchestrator.js';
import { assembleLinearContinuations } from '../services/extract/pdf-entity-linear.js';
import { resolveMatrixVariants } from '../services/extract/pdf-entity-matrix.js';
import { classifyTableColumns, type ColumnClassification } from '../services/extract/pdf-table-classifier.js';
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

function makeCell(columnIndex: number, text: string, x1?: number, x2?: number, cellId?: string): OrchestratorInputCell {
  const left = x1 ?? columnIndex * 120 + 10;
  const right = x2 ?? columnIndex * 120 + 110;
  return { columnIndex, cellId, text, bbox: [left, 500, right, 512], colSpan: 1, itemIndices: [columnIndex] };
}

function makeRow(
  rowIndex: number,
  role: OrchestratorInputRow['role'],
  cells: OrchestratorInputCell[],
  overrides: Partial<OrchestratorInputRow> = {}
): OrchestratorInputRow {
  const rawText = cells.map((c) => c.text.trim()).filter(Boolean).join(' | ');
  const y1 = 500 - rowIndex * 14;
  const y2 = y1 + 12;
  const x1 = cells.length > 0 ? Math.min(...cells.map((c) => c.bbox?.[0] ?? 10)) : 10;
  const x2 = cells.length > 0 ? Math.max(...cells.map((c) => c.bbox?.[2] ?? 400)) : 400;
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

function assertAccountingInvariants(input: OrchestratorInput, out: EntityAssemblyOrchestratorOutput): void {
  expect(out.metrics.inputRowCount).toBe(input.rows.length);
  expect(out.metrics.totalPrimaryOutcomeCount).toBe(input.rows.length);
  expect(out.rowOutcomes).toHaveLength(input.rows.length);

  // Every accepted association has valid provenance and stays in table
  for (const a of out.acceptedAssociations) {
    expect(a.provenance.tableId).toBe(input.tableId);
    expect(a.provenance.sectionId.length).toBeGreaterThan(0);
    expect(a.provenance.rowId.length).toBeGreaterThan(0);
  }
}

const LINEAR_COLS = [makeCol(0, 10, 110), makeCol(1, 120, 420)];
const LINEAR_COL_CLASS = [makeColClass(0, 'sku', 'Cat. No.'), makeColClass(1, 'unknown', 'Description')];

const MATRIX_COLS = [makeCol(0, 10, 110), makeCol(1, 120, 230), makeCol(2, 240, 350)];
const MATRIX_COL_CLASS = [
  makeColClass(0, 'specification', 'Amps', 'rated_current'),
  makeColClass(1, 'sku', 'N (25kA)'),
  makeColClass(2, 'sku', 'S (35kA)'),
];

describe('TableAssemblyRouter (Section 6 Adversarial Tests)', () => {
  it('routes clear linear, clear matrix, passthrough, and mixed tables deterministically', () => {
    const linearRows = [
      makeRow(0, 'data', [makeCell(0, '421 048', 15, 100), makeCell(1, 'Contact (for', 125, 400)]),
      makeRow(1, 'unknown', [makeCell(1, 'plug-in version)', 125, 240)]),
    ];
    expect(routeSectionForAssembly('T1', 'S1', linearRows, LINEAR_COL_CLASS).route).toBe('MODULE_A_LINEAR');

    const matrixRows = [
      makeRow(0, 'banner', [makeCell(0, 'Tmax XT1 Frame')], { isHeaderCandidate: true }),
      makeRow(1, 'data', [makeCell(0, '15'), makeCell(1, 'XT1N015AFF000XXX'), makeCell(2, 'XT1S015AFF000XXX')]),
    ];
    expect(routeSectionForAssembly('T1', 'S1', matrixRows, MATRIX_COL_CLASS).route).toBe('MODULE_B_MATRIX');

    const passthroughRows = [
      makeRow(0, 'data', [makeCell(0, '1SDA001'), makeCell(1, 'Breaker 100A')]),
      makeRow(1, 'data', [makeCell(0, '1SDA002'), makeCell(1, 'Breaker 125A')]),
    ];
    expect(routeSectionForAssembly('T1', 'S1', passthroughRows, LINEAR_COL_CLASS).route).toBe('PASSTHROUGH_ONLY');

    const mixedRows = [
      makeRow(0, 'banner', [makeCell(0, 'Tmax XT1 Frame')], { isHeaderCandidate: true }),
      makeRow(1, 'data', [makeCell(0, '15'), makeCell(1, 'XT1N015AFF000XXX'), makeCell(2, 'XT1S015AFF000XXX')]),
      makeRow(2, 'unknown', [makeCell(1, 'wrapped text line')]),
    ];
    expect(routeSectionForAssembly('T1', 'S1', mixedRows, MATRIX_COL_CLASS).route).toBe('MIXED_FAIL_CLOSED');
  });

  it('produces identical routing under reordered input rows', () => {
    const rows = [
      makeRow(0, 'data', [makeCell(0, '421 048', 15, 100), makeCell(1, 'Contact (for', 125, 400)]),
      makeRow(1, 'unknown', [makeCell(1, 'plug-in version)', 125, 240)]),
      makeRow(2, 'footnote', [makeCell(1, 'Note: UL listed.')]),
    ];
    const r1 = routeSectionForAssembly('T1', 'S1', rows, LINEAR_COL_CLASS);
    const r2 = routeSectionForAssembly('T1', 'S1', [rows[2]!, rows[1]!, rows[0]!], LINEAR_COL_CLASS);
    expect(r1.route).toBe(r2.route);
    expect(r1.route).toBe('MODULE_A_LINEAR');
  });

  it('handles empty, sparse, header-only, continuation-without-anchor, and matrix-without-family-anchor safely', () => {
    expect(routeSectionForAssembly('T1', 'S1', [], LINEAR_COL_CLASS).route).toBe('PASSTHROUGH_ONLY');

    const headerOnly = [makeRow(0, 'table_header', [makeCell(0, 'Cat. No.'), makeCell(1, 'Description')], { isHeaderCandidate: true })];
    expect(routeSectionForAssembly('T1', 'S1', headerOnly, LINEAR_COL_CLASS).route).toBe('PASSTHROUGH_ONLY');

    const contWithoutAnchor = [makeRow(0, 'unknown', [makeCell(1, 'orphan continuation text')])];
    expect(routeSectionForAssembly('T1', 'S1', contWithoutAnchor, LINEAR_COL_CLASS).route).toBe('PASSTHROUGH_ONLY');

    // Matrix multi-SKU columns without family banner still routes to MODULE_B_MATRIX (which then fails closed with MISSING_IN_TABLE_FAMILY_ANCHOR)
    const matrixNoAnchor = [makeRow(0, 'data', [makeCell(0, '15'), makeCell(1, 'XT1N015AFF000XXX'), makeCell(2, 'XT1S015AFF000XXX')])];
    expect(routeSectionForAssembly('T1', 'S1', matrixNoAnchor, MATRIX_COL_CLASS).route).toBe('MODULE_B_MATRIX');
  });
});

describe('EntityAssemblyOrchestrator (Section 7 Adversarial Tests)', () => {
  it('executes each of the four routes on mutually exclusive subsets without sequential fallback', () => {
    const spyA = vi.fn(assembleLinearContinuations);
    const spyB = vi.fn(resolveMatrixVariants);

    // 1. MODULE_A_LINEAR -> only Module A invoked
    const outA = orchestrateEntityAssembly({
      tableId: 'T1', page: 22, tableIndex: 1, columns: LINEAR_COLS, columnClassifications: LINEAR_COL_CLASS,
      rows: [
        makeRow(0, 'data', [makeCell(0, '421 048', 15, 100), makeCell(1, 'Contact (for', 125, 400)]),
        makeRow(1, 'unknown', [makeCell(1, 'plug-in version)', 125, 240)]),
      ],
    }, { runModuleA: spyA, runModuleB: spyB });
    assertAccountingInvariants({ tableId: 'T1', page: 22, tableIndex: 1, columns: LINEAR_COLS, columnClassifications: LINEAR_COL_CLASS, rows: outA.physicalRowsReceived }, outA);
    expect(spyA).toHaveBeenCalledTimes(1);
    expect(spyB).not.toHaveBeenCalled();
    expect(outA.acceptedAssociations).toHaveLength(1);
    expect(outA.acceptedAssociations[0]!.attribution).toBe('MODULE_A');

    spyA.mockClear();
    spyB.mockClear();

    // 2. MODULE_B_MATRIX -> only Module B invoked
    const outB = orchestrateEntityAssembly({
      tableId: 'T2', page: 81, tableIndex: 2, columns: MATRIX_COLS, columnClassifications: MATRIX_COL_CLASS,
      rows: [
        makeRow(0, 'banner', [makeCell(0, 'Tmax XT1 Frame')], { tableId: 'T2', isHeaderCandidate: true }),
        makeRow(1, 'data', [makeCell(0, '15'), makeCell(1, 'XT1N015AFF000XXX'), makeCell(2, 'XT1S015AFF000XXX')], { tableId: 'T2' }),
        makeRow(2, 'unknown', [makeCell(0, '20'), makeCell(1, '--'), makeCell(2, '--')], { tableId: 'T2' }),
      ],
    }, { runModuleA: spyA, runModuleB: spyB });
    expect(spyB).toHaveBeenCalledTimes(1);
    expect(spyA).not.toHaveBeenCalled();
    expect(outB.acceptedAssociations).toHaveLength(2);
    expect(outB.provisionalRecords).toHaveLength(1);
    expect(outB.provisionalRecords[0]!.explicitSku).toBeNull();

    spyA.mockClear();
    spyB.mockClear();

    // 3. PASSTHROUGH_ONLY & 4. MIXED_FAIL_CLOSED -> neither module invoked
    const outPass = orchestrateEntityAssembly({
      tableId: 'T3', page: 1, tableIndex: 3, columns: LINEAR_COLS, columnClassifications: LINEAR_COL_CLASS,
      rows: [makeRow(0, 'data', [makeCell(0, '1SDA001'), makeCell(1, 'Item')], { tableId: 'T3' })],
    }, { runModuleA: spyA, runModuleB: spyB });
    expect(spyA).not.toHaveBeenCalled();
    expect(spyB).not.toHaveBeenCalled();
    expect(outPass.rowOutcomes[0]!.disposition).toBe('ACCEPTED_ENTITY_ANCHOR');

    const outMixed = orchestrateEntityAssembly({
      tableId: 'T4', page: 1, tableIndex: 4, columns: MATRIX_COLS, columnClassifications: MATRIX_COL_CLASS,
      rows: [
        makeRow(0, 'banner', [makeCell(0, 'Tmax XT1 Frame')], { tableId: 'T4', isHeaderCandidate: true }),
        makeRow(1, 'data', [makeCell(0, '15'), makeCell(1, 'XT1N015AFF000XXX'), makeCell(2, 'XT1S015AFF000XXX')], { tableId: 'T4' }),
        makeRow(2, 'unknown', [makeCell(1, 'wrapped description')], { tableId: 'T4' }),
      ],
    }, { runModuleA: spyA, runModuleB: spyB });
    expect(spyA).not.toHaveBeenCalled();
    expect(spyB).not.toHaveBeenCalled();
    expect(outMixed.crossModuleConflicts).toHaveLength(3);
    expect(outMixed.rowOutcomes.every((o) => o.disposition === 'CONFLICT')).toBe(true);
  });

  it('fails closed on module exceptions, malformed output, and partial-output-then-exception without retaining partial associations', () => {
    const input: OrchestratorInput = {
      tableId: 'T1', page: 22, tableIndex: 1, columns: LINEAR_COLS, columnClassifications: LINEAR_COL_CLASS,
      rows: [
        makeRow(0, 'data', [makeCell(0, '421 048', 15, 100), makeCell(1, 'Contact (for', 125, 400)]),
        makeRow(1, 'unknown', [makeCell(1, 'plug-in version)', 125, 240)]),
      ],
    };

    // Exception thrown
    const throwOut = orchestrateEntityAssembly(input, {
      runModuleA: () => { throw new Error('Simulated crash'); },
    });
    assertAccountingInvariants(input, throwOut);
    expect(throwOut.acceptedAssociations).toHaveLength(0);
    expect(throwOut.acceptedEntities).toHaveLength(0);
    expect(throwOut.rowOutcomes.every((o) => o.disposition === 'CONFLICT')).toBe(true);

    // Malformed output (missing provenance / wrong tableId)
    const malformedOut = orchestrateEntityAssembly(input, {
      runModuleA: () => ({ tableId: 'T1', entities: null as unknown as [], unresolvedFragments: [], metrics: { candidateCount: 0, acceptedCount: 0, rejectedCount: 0, unresolvedCount: 0 } }),
    });
    assertAccountingInvariants(input, malformedOut);
    expect(malformedOut.acceptedAssociations).toHaveLength(0);
    expect(malformedOut.rowOutcomes.every((o) => o.disposition === 'CONFLICT')).toBe(true);

    // Partial output followed by exception in Module B
    const matrixInput: OrchestratorInput = {
      tableId: 'T2', page: 81, tableIndex: 2, columns: MATRIX_COLS, columnClassifications: MATRIX_COL_CLASS,
      rows: [
        makeRow(0, 'banner', [makeCell(0, 'Tmax XT1 Frame')], { tableId: 'T2', isHeaderCandidate: true }),
        makeRow(1, 'data', [makeCell(0, '15'), makeCell(1, 'XT1N015AFF000XXX'), makeCell(2, 'XT1S015AFF000XXX')], { tableId: 'T2' }),
      ],
    };
    const partialThrow = orchestrateEntityAssembly(matrixInput, {
      runModuleB: (inp) => {
        const partial = resolveMatrixVariants(inp);
        expect(partial.acceptedAssociations.length).toBeGreaterThan(0);
        throw new Error('Crash after partial computation');
      },
    });
    assertAccountingInvariants(matrixInput, partialThrow);
    expect(partialThrow.acceptedAssociations).toHaveLength(0);
    expect(partialThrow.rowOutcomes.every((o) => o.disposition === 'CONFLICT')).toBe(true);
  });

  it('catches duplicate rowIds, missing boundaries, cross-table leaks, missing provenance, and cross-section module leaks', () => {
    const input: OrchestratorInput = {
      tableId: 'T1', page: 10, tableIndex: 1, columns: LINEAR_COLS, columnClassifications: LINEAR_COL_CLASS,
      rows: [
        makeRow(0, 'data', [makeCell(0, 'SKU-1')], { rowId: 'DUP-1' }),
        makeRow(1, 'data', [makeCell(0, 'SKU-2')], { rowId: 'DUP-1' }),
        makeRow(2, 'data', [makeCell(0, 'SKU-3')], { rowId: 'NO-SEC', sectionId: null }),
        makeRow(3, 'data', [makeCell(0, 'SKU-4')], { rowId: 'WRONG-TBL', tableId: 'T99' }),
        makeRow(4, 'data', [makeCell(0, 'SKU-5')], { rowId: 'BAD-PROV', rowIndex: -1 }),
      ],
    };

    const res = orchestrateEntityAssembly(input);
    assertAccountingInvariants(input, res);
    expect(res.acceptedEntities).toHaveLength(0);
    expect(res.rowOutcomes.filter((o) => o.disposition === 'CONFLICT')).toHaveLength(3); // 2 DUP-1 + 1 WRONG-TBL
    expect(res.rowOutcomes.filter((o) => o.disposition === 'UNRESOLVED')).toHaveLength(2); // NO-SEC + BAD-PROV

    // Deterministic repeated execution
    const res2 = orchestrateEntityAssembly(input);
    expect(res).toEqual(res2);
  });

  it('rejects cross-section association attempts returned by an injected faulty module', () => {
    const input: OrchestratorInput = {
      tableId: 'T1', page: 10, tableIndex: 1, columns: LINEAR_COLS, columnClassifications: LINEAR_COL_CLASS,
      rows: [
        makeRow(0, 'data', [makeCell(0, '421 048', 15, 100), makeCell(1, 'Contact (for', 125, 400)], { sectionId: 'S1' }),
        makeRow(1, 'unknown', [makeCell(1, 'plug-in version)', 125, 240)], { sectionId: 'S1' }),
      ],
    };
    const faultyOut = orchestrateEntityAssembly(input, {
      runModuleA: (inp) => {
        const ok = assembleLinearContinuations(inp);
        ok.entities[0]!.acceptedContinuations[0]!.evidence.sectionId = 'S_OTHER'; // Tamper sectionId!
        return ok;
      },
    });
    assertAccountingInvariants(input, faultyOut);
    expect(faultyOut.acceptedAssociations).toHaveLength(0);
    expect(faultyOut.rowOutcomes.every((o) => o.disposition === 'CONFLICT')).toBe(true);
  });
});

describe('552-Row Benchmark Regression Comparison (Section 8 — Read-Only)', () => {
  const benchPath = 'C:/Users/dell/AppData/Local/Temp/CatalogOS-GeometryBenchmark-2.4.0/benchmark_results.json';
  const itIfBench = fs.existsSync(benchPath) ? it : it.skip;

  itIfBench('runs combined orchestrator across all 552 benchmark rows with exact 1:1 row accounting and zero conflicts', () => {
    const bench = JSON.parse(fs.readFileSync(benchPath, 'utf8'));
    const selectedPages = new Set([
      'Siemens-36', 'Siemens-37', 'Siemens-47',
      'Eaton-26', 'Eaton-28', 'Eaton-29',
      'Legrand-22', 'Rockwell-90', 'ABB-81', 'Schneider-73',
    ]);

    let totalRows = 0;
    let totalOutcomes = 0;
    let totalLinearAssocs = 0;
    let totalMatrixAssocs = 0;
    let totalProvisional = 0;
    let totalRejected = 0;
    let totalUnresolved = 0;
    let totalConflicts = 0;
    const routeRowCounts: Record<string, number> = {
      MODULE_A_LINEAR: 0,
      MODULE_B_MATRIX: 0,
      PASSTHROUGH_ONLY: 0,
      MIXED_FAIL_CLOSED: 0,
    };

    for (const p of bench) {
      const pageKey = `${p.mfr}-${p.page}`;
      if (!selectedPages.has(pageKey)) continue;

      p.tables.forEach((t: any, tIdx: number) => {
        const tableNum = tIdx + 1;
        const tableId = `${pageKey}-T${tableNum}`;
        const phi = new Set<number>(t.rows.filter((r: any) => r.isHeaderCandidate).map((r: any) => r.rowIndex));
        const adaptedTable: any = {
          tableIndex: tableNum,
          page: p.page,
          headerRowIndices: Array.from(phi),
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
              bbox: c.bbox && c.bbox[2] > c.bbox[0]
                ? c.bbox
                : [t.columns[c.columnIndex ?? c.col]?.left ?? 0, r.bbox?.[1] ?? 0, t.columns[c.columnIndex ?? c.col]?.right ?? 100, r.bbox?.[3] ?? 10],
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

        const rowToSection = new Map<number, string>();
        for (const sec of seg.sections) {
          for (const rIdx of sec.rowIndices) {
            rowToSection.set(rIdx, `${tableId}-S${sec.sectionIndex}`);
          }
        }

        const rows: OrchestratorInputRow[] = adaptedTable.rows.map((r: any) => {
          const cr = seg.classifiedRows.find((x: any) => x.rowIndex === r.rowIndex);
          const rawText = (r.cells || []).map((c: any) => c.text).filter(Boolean).join(' | ');
          return {
            rowId: `${tableId}-R${r.rowIndex}`,
            rowIndex: r.rowIndex,
            tableId,
            sectionId: rowToSection.get(r.rowIndex) ?? `${tableId}-S0`,
            role: cr?.rowType ?? 'unknown',
            isHeaderCandidate: phi.has(r.rowIndex),
            rawText,
            bbox: r.bbox,
            cells: r.cells,
          };
        });

        const orchInput: OrchestratorInput = {
          tableId,
          page: p.page,
          tableIndex: tableNum,
          columns: adaptedTable.columns,
          columnClassifications: colClass.columns,
          rows,
        };

        const out = orchestrateEntityAssembly(orchInput);
        assertAccountingInvariants(orchInput, out);

        totalRows += out.metrics.inputRowCount;
        totalOutcomes += out.metrics.totalPrimaryOutcomeCount;
        totalLinearAssocs += out.acceptedAssociations.filter((a) => a.attribution === 'MODULE_A').length;
        totalMatrixAssocs += out.acceptedAssociations.filter((a) => a.attribution === 'MODULE_B').length;
        totalProvisional += out.metrics.provisionalCount;
        totalRejected += out.metrics.rejectedCount;
        totalUnresolved += out.metrics.unresolvedCount;
        totalConflicts += out.metrics.conflictCount;

        for (const r of rows) {
          const route = out.sectionRoutes[r.sectionId!]!.route;
          routeRowCounts[route] = (routeRowCounts[route] ?? 0) + 1;
        }
      });
    }

    expect(totalRows).toBe(552);
    expect(totalOutcomes).toBe(552);
    expect(totalConflicts).toBe(10); // Rockwell-90-T2-S0 (10 rows) fails closed on family-banner vs description-wrap conflict, NOT colSpan SKU duplication
    expect(totalMatrixAssocs).toBe(157); // 150 baseline + 7 valid digitCount=1 Eaton-28 SKUs recovered in verified SKU cols (R2-D)
    expect(totalLinearAssocs + totalMatrixAssocs).toBeGreaterThan(0);
    // Log summary for audit visibility
    console.log('552-Row Orchestrator Benchmark Summary:', {
      totalRows,
      totalOutcomes,
      routeRowCounts,
      totalLinearAssocs,
      totalMatrixAssocs,
      totalProvisional,
      totalRejected,
      totalUnresolved,
      totalConflicts,
    });
  });
});

describe('Physical SKU Column Routing Correction (Phase 2.14.4)', () => {
  const SPAN_COLS = [makeCol(0, 10, 150), makeCol(1, 160, 260), makeCol(2, 270, 370)];
  const SPAN_COL_CLASS = [
    makeColClass(0, 'unknown', 'Description'),
    makeColClass(1, 'sku', 'Cat.No.'),
    makeColClass(2, 'sku', 'Cat.No.'),
  ];

  it('rejects false matrix routing when a single physical SKU header & data cells span multiple logical columns', () => {
    const rows: OrchestratorInputRow[] = [
      makeRow(0, 'table_header', [
        makeCell(0, 'Description', 15, 145),
        { columnIndex: 1, text: 'Cat.No.', bbox: [165, 500, 365, 512], colSpan: 2, itemIndices: [10] },
        { columnIndex: 2, text: 'Cat.No.', bbox: [165, 500, 365, 512], colSpan: 2, itemIndices: [10] },
      ], { isHeaderCandidate: true, tableId: 'T_SPAN' }),
      makeRow(1, 'data', [
        makeCell(0, 'Support Bracket', 15, 145),
        { columnIndex: 1, text: '140G-G-OSB', bbox: [165, 486, 365, 498], colSpan: 2, itemIndices: [11] },
        { columnIndex: 2, text: '140G-G-OSB', bbox: [165, 486, 365, 498], colSpan: 2, itemIndices: [11] },
      ], { tableId: 'T_SPAN' }),
      makeRow(2, 'data', [
        makeCell(0, 'Support Bracket K', 15, 145),
        { columnIndex: 1, text: '140G-K-OSB', bbox: [165, 472, 365, 484], colSpan: 2, itemIndices: [12] },
        { columnIndex: 2, text: '140G-K-OSB', bbox: [165, 472, 365, 484], colSpan: 2, itemIndices: [12] },
      ], { tableId: 'T_SPAN' }),
    ];

    const out = orchestrateEntityAssembly({
      tableId: 'T_SPAN',
      page: 1,
      tableIndex: 0,
      columns: SPAN_COLS,
      columnClassifications: SPAN_COL_CLASS,
      rows,
    });

    expect(out.sectionRoutes['S1']?.route).toBe('PASSTHROUGH_ONLY');
    expect(out.acceptedAssociations).toHaveLength(0);
    expect(out.rowOutcomes.every((o) => o.attribution === 'ORCHESTRATOR')).toBe(true);
  });

  it('routes genuine multi-SKU matrix with two physically independent SKU cells and distinct values to MODULE_B_MATRIX', () => {
    const rows: OrchestratorInputRow[] = [
      makeRow(0, 'banner', [
        makeCell(0, 'Tmax XT1 125A Frame', 15, 345),
      ], { tableId: 'T_GENUINE' }),
      makeRow(1, 'table_header', [
        makeCell(0, 'Amps', 15, 100),
        makeCell(1, 'N (25kA)', 125, 225),
        makeCell(2, 'S (35kA)', 245, 345),
      ], { isHeaderCandidate: true, tableId: 'T_GENUINE' }),
      makeRow(2, 'data', [
        makeCell(0, '15', 15, 100),
        { columnIndex: 1, text: 'XT1N-15', bbox: [125, 486, 225, 498], colSpan: 1, itemIndices: [20] },
        { columnIndex: 2, text: 'XT1S-15', bbox: [245, 486, 345, 498], colSpan: 1, itemIndices: [21] },
      ], { tableId: 'T_GENUINE' }),
      makeRow(3, 'data', [
        makeCell(0, '20', 15, 100),
        { columnIndex: 1, text: 'XT1N-20', bbox: [125, 472, 225, 484], colSpan: 1, itemIndices: [22] },
        { columnIndex: 2, text: '--', bbox: [245, 472, 345, 484], colSpan: 1, itemIndices: [23] },
      ], { tableId: 'T_GENUINE' }),
    ];

    const out = orchestrateEntityAssembly({
      tableId: 'T_GENUINE',
      page: 1,
      tableIndex: 0,
      columns: MATRIX_COLS,
      columnClassifications: MATRIX_COL_CLASS,
      rows,
    });

    expect(out.sectionRoutes['S1']?.route).toBe('MODULE_B_MATRIX');
    expect(out.acceptedAssociations.length).toBeGreaterThan(0);
    expect(out.acceptedAssociations.every((a) => a.attribution === 'MODULE_B')).toBe(true);
  });

  it('does not count duplicate text projections or header/banner differences as multi-SKU evidence', () => {
    const rows: OrchestratorInputRow[] = [
      makeRow(0, 'table_header', [
        makeCell(0, 'Desc', 15, 145),
        makeCell(1, 'Cat.No.', 165, 255),
        makeCell(2, 'No.', 275, 365),
      ], { isHeaderCandidate: true, tableId: 'T_EXCL' }),
      makeRow(1, 'banner', [
        makeCell(0, 'Family A', 15, 145),
        makeCell(1, 'FAM-1', 165, 255),
        makeCell(2, 'FAM-2', 275, 365),
      ], { tableId: 'T_EXCL' }),
      makeRow(2, 'data', [
        makeCell(0, 'Item 2', 15, 145),
        { columnIndex: 1, text: '140G-H-1', bbox: [165, 458, 365, 470], colSpan: 2, itemIndices: [30] },
        { columnIndex: 2, text: '140G-H-1', bbox: [165, 458, 365, 470], colSpan: 2, itemIndices: [30] },
      ], { tableId: 'T_EXCL' }),
    ];

    const out = orchestrateEntityAssembly({
      tableId: 'T_EXCL',
      page: 1,
      tableIndex: 0,
      columns: SPAN_COLS,
      columnClassifications: SPAN_COL_CLASS,
      rows,
    });

    expect(out.sectionRoutes['S1']?.route).toBe('PASSTHROUGH_ONLY');
    expect(out.sectionRoutes['S1']?.evidence.some((e) => e.includes('explicit SKU columns'))).toBe(false);
    expect(out.acceptedAssociations).toHaveLength(0);
  });

  it('does not count dash-only cells as distinct physical SKU evidence', () => {
    const rows: OrchestratorInputRow[] = [
      makeRow(0, 'data', [
        makeCell(0, 'Item 1', 15, 145),
        makeCell(1, '--', 165, 255),
        makeCell(2, '—', 275, 365),
      ], { tableId: 'T_DASH' }),
      makeRow(1, 'data', [
        makeCell(0, 'Item 2', 15, 145),
        makeCell(1, 'SKU-ONLY-1', 165, 255),
        makeCell(2, '-', 275, 365),
      ], { tableId: 'T_DASH' }),
    ];

    const out = orchestrateEntityAssembly({
      tableId: 'T_DASH',
      page: 1,
      tableIndex: 0,
      columns: SPAN_COLS,
      columnClassifications: SPAN_COL_CLASS,
      rows,
    });

    expect(out.sectionRoutes['S1']?.evidence.some((e) => e.includes('explicit SKU columns'))).toBe(false);
    expect(out.acceptedAssociations).toHaveLength(0);
  });

  it('fails closed on missing physical geometry with identical text and on ambiguous shared cell identity', () => {
    // Missing physical geometry (null bbox, no itemIndices, no colSpan) + identical text
    const missingGeomRows: OrchestratorInputRow[] = [
      makeRow(0, 'data', [
        { columnIndex: 0, text: 'Bracket', bbox: null },
        { columnIndex: 1, text: '140G-G-OSB', bbox: null },
        { columnIndex: 2, text: '140G-G-OSB', bbox: null },
      ], { tableId: 'T_MISSING' }),
    ];
    const outMissing = orchestrateEntityAssembly({
      tableId: 'T_MISSING',
      page: 1,
      tableIndex: 0,
      columns: SPAN_COLS,
      columnClassifications: SPAN_COL_CLASS,
      rows: missingGeomRows,
    });
    expect(outMissing.sectionRoutes['S1']?.route).toBe('PASSTHROUGH_ONLY');
    expect(outMissing.acceptedAssociations).toHaveLength(0);

    // Ambiguous cell identity: distinct text but shared cellId / itemIndices / overlapping bbox
    const ambiguousRows: OrchestratorInputRow[] = [
      makeRow(0, 'data', [
        makeCell(0, 'Item', 15, 145),
        { columnIndex: 1, cellId: 'SHARED-1', text: 'SKU-A', bbox: [165, 500, 300, 512], colSpan: 1, itemIndices: [99] },
        { columnIndex: 2, cellId: 'SHARED-1', text: 'SKU-B', bbox: [220, 500, 365, 512], colSpan: 1, itemIndices: [99] },
      ], { tableId: 'T_AMBIG' }),
    ];
    const outAmbiguous = orchestrateEntityAssembly({
      tableId: 'T_AMBIG',
      page: 1,
      tableIndex: 0,
      columns: SPAN_COLS,
      columnClassifications: SPAN_COL_CLASS,
      rows: ambiguousRows,
    });
    expect(outAmbiguous.sectionRoutes['S1']?.route).toBe('PASSTHROUGH_ONLY');
    expect(outAmbiguous.acceptedAssociations).toHaveLength(0);
  });

  it('preserves input-order invariance for physical SKU routing', () => {
    const rowsForward: OrchestratorInputRow[] = [
      makeRow(0, 'table_header', [makeCell(0, 'Amps', 15, 100), makeCell(1, 'N', 125, 225), makeCell(2, 'S', 245, 345)], { isHeaderCandidate: true, tableId: 'T_INV' }),
      makeRow(1, 'data', [makeCell(0, '15', 15, 100), makeCell(1, 'XT1N-15', 125, 225), makeCell(2, 'XT1S-15', 245, 345)], { tableId: 'T_INV' }),
      makeRow(2, 'data', [makeCell(0, '20', 15, 100), makeCell(1, 'XT1N-20', 125, 225), makeCell(2, 'XT1S-20', 245, 345)], { tableId: 'T_INV' }),
    ];
    const rowsReversed = [...rowsForward].reverse();

    const outA = orchestrateEntityAssembly({
      tableId: 'T_INV',
      page: 1,
      tableIndex: 0,
      columns: MATRIX_COLS,
      columnClassifications: MATRIX_COL_CLASS,
      rows: rowsForward,
    });
    const outB = orchestrateEntityAssembly({
      tableId: 'T_INV',
      page: 1,
      tableIndex: 0,
      columns: MATRIX_COLS,
      columnClassifications: MATRIX_COL_CLASS,
      rows: rowsReversed,
    });

    expect(outA.sectionRoutes['S1']?.route).toBe('MODULE_B_MATRIX');
    expect(outB.sectionRoutes['S1']?.route).toBe('MODULE_B_MATRIX');
    expect(outA.acceptedAssociations.map((a) => a.explicitSku).sort()).toEqual(
      outB.acceptedAssociations.map((a) => a.explicitSku).sort()
    );
  });

  it('verifies benchmark routing & ownership for Rockwell-90-T1/T2, Eaton-28-T3, Eaton-29-T1, and all genuine matrices', () => {
    const benchPath = 'C:\\Users\\dell\\AppData\\Local\\Temp\\CatalogOS-GeometryBenchmark-2.4.0\\benchmark_results.json';
    if (!fs.existsSync(benchPath)) return;
    const bench = JSON.parse(fs.readFileSync(benchPath, 'utf8'));
    const routesBySection = new Map<string, { route: string; evidence: string[]; moduleAOwned: number; moduleBOwned: number }>();

    for (const p of bench) {
      const pageKey = `${p.mfr}-${p.page}`;
      if (!['Siemens-36', 'Siemens-37', 'Siemens-47', 'Eaton-26', 'Eaton-28', 'Eaton-29', 'Rockwell-90', 'ABB-81'].includes(pageKey)) {
        continue;
      }
      p.tables.forEach((t: any, tIdx: number) => {
        const tableNum = tIdx + 1;
        const tableId = `${pageKey}-T${tableNum}`;
        const phi = new Set<number>(t.rows.filter((r: any) => r.isHeaderCandidate).map((r: any) => r.rowIndex));
        const adaptedTable: any = {
          tableIndex: tableNum,
          page: p.page,
          headerRowIndices: Array.from(phi),
          columns: t.columns.map((c: any, i: number) => ({ index: i, minX: c.left, maxX: c.right, boundaryLeft: c.left, boundaryRight: c.right })),
          rows: t.rows.map((r: any) => ({
            rowIndex: r.rowIndex,
            top: r.top ?? 0,
            bottom: r.bottom ?? 0,
            bbox: r.bbox ?? [0, 0, 0, 0],
            cells: r.cells.map((c: any) => ({
              columnIndex: c.columnIndex ?? c.col,
              text: c.text,
              bbox: c.bbox && c.bbox[2] > c.bbox[0]
                ? c.bbox
                : [t.columns[c.columnIndex ?? c.col]?.left ?? 0, r.bbox?.[1] ?? 0, t.columns[c.columnIndex ?? c.col]?.right ?? 100, r.bbox?.[3] ?? 10],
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
        const rowToSection = new Map<number, string>();
        for (const sec of seg.sections) {
          for (const rIdx of sec.rowIndices) rowToSection.set(rIdx, `${tableId}-S${sec.sectionIndex}`);
        }
        const rows: OrchestratorInputRow[] = adaptedTable.rows.map((r: any) => ({
          rowId: `${tableId}-R${r.rowIndex}`,
          rowIndex: r.rowIndex,
          tableId,
          sectionId: rowToSection.get(r.rowIndex) ?? `${tableId}-S0`,
          role: seg.classifiedRows.find((x: any) => x.rowIndex === r.rowIndex)?.rowType ?? 'unknown',
          isHeaderCandidate: phi.has(r.rowIndex),
          rawText: (r.cells || []).map((c: any) => c.text).filter(Boolean).join(' | '),
          bbox: r.bbox,
          cells: r.cells,
        }));
        const out = orchestrateEntityAssembly({
          tableId,
          page: p.page,
          tableIndex: tableNum,
          columns: adaptedTable.columns,
          columnClassifications: colClass.columns,
          rows,
        });
        for (const [secId, dec] of Object.entries(out.sectionRoutes)) {
          routesBySection.set(secId, {
            route: dec.route,
            evidence: dec.evidence,
            moduleAOwned: out.rowOutcomes.filter((o) => o.provenance.sectionId === secId && o.attribution === 'MODULE_A').length,
            moduleBOwned: out.rowOutcomes.filter((o) => o.provenance.sectionId === secId && o.attribution === 'MODULE_B').length,
          });
        }
      });
    }

    // Rockwell-90-T2-S0 must NOT carry false colSpan SKU matrix evidence
    const r90t2s0 = routesBySection.get('Rockwell-90-T2-S0')!;
    expect(r90t2s0.evidence.some((e) => e.includes('explicit SKU columns'))).toBe(false);
    // Rockwell-90-T2-S1 must route to PASSTHROUGH_ONLY (not MODULE_B_MATRIX)
    expect(routesBySection.get('Rockwell-90-T2-S1')?.route).toBe('PASSTHROUGH_ONLY');
    expect(routesBySection.get('Rockwell-90-T2-S1')?.moduleBOwned).toBe(0);

    // Rockwell-90-T1 must route to MODULE_A_LINEAR (not MODULE_B_MATRIX)
    for (const sec of ['Rockwell-90-T1-S0', 'Rockwell-90-T1-S1', 'Rockwell-90-T1-S2']) {
      expect(routesBySection.get(sec)?.route).toBe('MODULE_A_LINEAR');
      expect(routesBySection.get(sec)?.moduleAOwned).toBeGreaterThan(0);
      expect(routesBySection.get(sec)?.moduleBOwned).toBe(0);
    }

    // Genuine matrices retain MODULE_B_MATRIX & Module B ownership
    for (const sec of [
      'Siemens-36-T2-S1', 'Siemens-36-T2-S2',
      'Siemens-37-T2-S0', 'Siemens-37-T3-S0',
      'Eaton-26-T1-S0',
      'Eaton-28-T1-S0', 'Eaton-28-T2-S0', 'Eaton-28-T3-S0', 'Eaton-28-T4-S0', 'Eaton-28-T5-S0',
      'Eaton-29-T1-S0',
      'ABB-81-T1-S0', 'ABB-81-T2-S0', 'ABB-81-T3-S0',
    ]) {
      expect(routesBySection.get(sec)?.route).toBe('MODULE_B_MATRIX');
      expect(routesBySection.get(sec)?.moduleBOwned).toBeGreaterThan(0);
    }
  });
});

describe('Phase 2.16.2-R2-B: Passthrough SKU Recovery', () => {
  const mkCol = (
    columnIndex: number,
    headerText: string,
    role: ColumnClassification['role'],
  ): ColumnClassification => ({
    tableIndex: 0,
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
    dataCellSummary: {
      totalCells: 2,
      populatedCells: 2,
      sampleValues: [],
    },
  });

  const mkRow = (
    rowIndex: number,
    role: OrchestratorInputRow['role'],
    cells: Array<{ col: number; text: string; cellId?: string }>,
  ): OrchestratorInputRow => ({
    rowId: `T0-R${rowIndex}`,
    rowIndex,
    tableId: 'T0',
    sectionId: 'S0',
    role,
    rawText: cells.map((c) => c.text).join(' | '),
    bbox: [50, 100 + rowIndex * 15, 500, 112 + rowIndex * 15],
    cells: cells.map((c) => ({
      columnIndex: c.col,
      cellId: c.cellId ?? `T0-R${rowIndex}-C${c.col}`,
      text: c.text,
      bbox: [50 + c.col * 60, 100 + rowIndex * 15, 100 + c.col * 60, 112 + rowIndex * 15],
      colSpan: 1,
    })),
  });

  const mkInput = (
    columnClassifications: ColumnClassification[],
    rows: OrchestratorInputRow[],
  ): OrchestratorInput => ({
    tableId: 'T0',
    page: 1,
    tableIndex: 0,
    columns: columnClassifications.map((c) => ({
      index: c.columnIndex,
      minX: 50 + c.columnIndex * 60,
      maxX: 100 + c.columnIndex * 60,
      boundaryLeft: 45 + c.columnIndex * 60,
      boundaryRight: 105 + c.columnIndex * 60,
    })),
    columnClassifications,
    rows,
  });

  it('1 & 2. recovers ABB-01 (THHQB22090) from verified SKU col and rejects Wire Range1 trap', () => {
    const cols = [
      mkCol(0, '# of Poles', 'specification'),
      mkCol(1, 'Ampere Rating', 'specification'),
      mkCol(2, 'Wire Range1', 'unknown'),
      mkCol(3, '240 Vac Interrupting Rating', 'specification'),
      mkCol(4, 'Product Number', 'sku'),
    ];
    const rows = [
      mkRow(1, 'data', [
        { col: 0, text: '2' },
        { col: 1, text: '15' },
        { col: 2, text: '14-8 Cu/12-8 Al' },
        { col: 3, text: '22kA' },
        { col: 4, text: 'THHQB22015' },
      ]),
      mkRow(12, 'data', [
        { col: 0, text: '2' },
        { col: 1, text: '90' },
        { col: 2, text: '6-1/0 Cu/4-1/0 Al' },
        { col: 3, text: '22kA' },
        { col: 4, text: 'THHQB22090', cellId: 'P38-T5-R12-C4' },
      ]),
    ];
    const out = orchestrateEntityAssembly(mkInput(cols, rows));
    expect(out.sectionRoutes['S0']?.route).toBe('PASSTHROUGH_ONLY');
    expect(out.acceptedEntities.map((e) => e.explicitSku)).toEqual(['THHQB22015', 'THHQB22090']);
    const r12 = out.acceptedEntities.find((e) => e.explicitSku === 'THHQB22090')!;
    expect(r12.skuColumnIndex).toBe(4);
    expect(r12.skuCellId).toBe('P38-T5-R12-C4');
    expect(out.acceptedEntities.some((e) => e.explicitSku?.includes('Cu/'))).toBe(false);
  });

  it('3 & 9. recovers ABB-08 (THQB1120HID) without superscript 3 when passed clean geometry', () => {
    const cols = [
      mkCol(0, '120/240 Vac Interrupting Rating', 'specification'),
      mkCol(1, 'Product Number', 'sku'),
    ];
    const rows = [
      mkRow(2, 'data', [{ col: 0, text: '10kA' }, { col: 1, text: 'THQB1115HID' }]),
      mkRow(3, 'data', [{ col: 0, text: '10kA' }, { col: 1, text: 'THQB1120HID', cellId: 'P37-T1-R3-C1' }]),
    ];
    const out = orchestrateEntityAssembly(mkInput(cols, rows));
    expect(out.acceptedEntities.map((e) => e.explicitSku)).toEqual(['THQB1115HID', 'THQB1120HID']);
    expect(out.acceptedEntities[1]!.skuCellId).toBe('P37-T1-R3-C1');
  });

  it('4 & 5. recovers EAT-08 and ROC-08 multi-SKU rows with distinct physical cell provenance', () => {
    const eatCols = [
      mkCol(0, 'Continuous', 'specification'),
      mkCol(2, 'Adjustable Rating Plugs', 'unknown'),
      mkCol(3, 'Adjustable Rating Plugs', 'unknown'),
      mkCol(8, 'Neutral CT', 'unknown'),
    ];
    const eatRows = [
      mkRow(5, 'data', [
        { col: 0, text: '2000' },
        { col: 2, text: 'RGH320033E', cellId: 'P207-R5-C2' },
        { col: 3, text: 'RGH320032E', cellId: 'P207-R5-C3' },
        { col: 8, text: 'RGFCT200A', cellId: 'P207-R5-C8' },
      ]),
      mkRow(6, 'data', [
        { col: 0, text: '2500' },
        { col: 2, text: 'RGH325033E', cellId: 'P207-R6-C2' },
        { col: 3, text: 'RGH325032E', cellId: 'P207-R6-C3' },
        { col: 8, text: 'RGFCT250A', cellId: 'P207-R6-C8' },
      ]),
    ];
    const eatOut = orchestrateEntityAssembly(mkInput(eatCols, eatRows));
    const r6Entities = eatOut.acceptedEntities.filter((e) => e.anchorRowId === 'T0-R6');
    expect(r6Entities.map((e) => e.explicitSku)).toEqual(['RGH325033E', 'RGH325032E', 'RGFCT250A']);
    expect(r6Entities.map((e) => e.skuCellId)).toEqual(['P207-R6-C2', 'P207-R6-C3', 'P207-R6-C8']);

    const rocCols = [
      mkCol(1, 'Rating', 'specification'),
      mkCol(4, 'J2', 'unknown'),
      mkCol(5, 'J2-4P', 'unknown'),
      mkCol(6, 'J3', 'unknown'),
      mkCol(7, 'J3-4P', 'unknown'),
    ];
    const rocRows = [
      mkRow(8, 'data', [
        { col: 1, text: '30' },
        { col: 4, text: '140G-J2C3-C30' },
        { col: 5, text: '140G-J2C4-C30' },
        { col: 6, text: '140G-J3C3-C30' },
        { col: 7, text: '140G-J3C4-C30' },
      ]),
      mkRow(9, 'data', [
        { col: 1, text: '35' },
        { col: 4, text: '140G-J2C3-C35' },
        { col: 5, text: '140G-J2C4-C35' },
        { col: 6, text: '140G-J3C3-C35' },
        { col: 7, text: '140G-J3C4-C35' },
      ]),
    ];
    const rocOut = orchestrateEntityAssembly(mkInput(rocCols, rocRows));
    expect(rocOut.acceptedEntities.filter((e) => e.anchorRowId === 'T0-R9').map((e) => e.explicitSku)).toEqual([
      '140G-J2C3-C35',
      '140G-J2C4-C35',
      '140G-J3C3-C35',
      '140G-J3C4-C35',
    ]);
  });

  it('6. recovers ROC-01 (140G-M0K3-D60) and SIE-08 (3VA6225-5HM31-0AA0) while rejecting SIE-08 frame/image col', () => {
    const roc01Cols = [
      mkCol(0, 'Rated', 'specification'),
      mkCol(12, 'Interrupting Code M0', 'unknown'),
      mkCol(14, 'Cat. No.', 'sku'),
    ];
    const roc01Rows = [
      mkRow(6, 'data', [{ col: 0, text: '400' }, { col: 12, text: '140G-M0K3-D40' }, { col: 14, text: '140G-M0K4-D40' }]),
      mkRow(7, 'data', [{ col: 0, text: '600' }, { col: 12, text: '140G-M0K3-D60' }, { col: 14, text: '140G-M0K4-D60' }]),
    ];
    const roc01Out = orchestrateEntityAssembly(mkInput(roc01Cols, roc01Rows));
    expect(roc01Out.acceptedEntities.filter((e) => e.anchorRowId === 'T0-R7').map((e) => e.explicitSku)).toEqual([
      '140G-M0K3-D60',
      '140G-M0K4-D60',
    ]);

    const sie08Cols = [
      mkCol(2, 'Frame', 'unknown'),
      mkCol(4, 'Ir', 'specification'),
      mkCol(7, 'Order No.', 'unknown'),
    ];
    const sie08Rows = [
      mkRow(3, 'data', [{ col: 2, text: '3VA61' }, { col: 4, text: '16 ... 40' }, { col: 7, text: '3VA6140-5HM31-0AA0' }]),
      mkRow(4, 'data', [{ col: 2, text: 'I201_18426' }, { col: 4, text: '40 ... 100' }, { col: 7, text: '3VA6110-5HM31-0AA0' }]),
      mkRow(7, 'data', [{ col: 2, text: '3VA62' }, { col: 4, text: '100 ... 250' }, { col: 7, text: '3VA6225-5HM31-0AA0' }]),
    ];
    const sie08Out = orchestrateEntityAssembly(mkInput(sie08Cols, sie08Rows));
    expect(sie08Out.acceptedEntities.map((e) => e.explicitSku)).toEqual([
      '3VA6140-5HM31-0AA0',
      '3VA6110-5HM31-0AA0',
      '3VA6225-5HM31-0AA0',
    ]);
  });

  it('7. prevents duplicate products from identical cellId or repeated SKU on one row', () => {
    const cols = [mkCol(0, 'Cat A', 'sku'), mkCol(1, 'Cat B', 'sku')];
    const rows = [
      mkRow(1, 'data', [
        { col: 0, text: '1SDA001', cellId: 'SHARED-CELL' },
        { col: 1, text: '1SDA001', cellId: 'SHARED-CELL' },
      ]),
    ];
    const out = orchestrateEntityAssembly(mkInput(cols, rows));
    expect(out.acceptedEntities).toHaveLength(1);
    expect(out.acceptedEntities[0]!.explicitSku).toBe('1SDA001');
  });

  it('8, 10, 11 & 12. keeps non-product passthrough rows (SCH-08, ROC-06), standards/ratings, and missing-SKU rows UNRESOLVED', () => {
    const nonProdCols = [
      mkCol(0, 'Ambient Temp', 'specification'),
      mkCol(1, 'Factor', 'unknown'),
      mkCol(2, 'Utilization', 'unknown'),
    ];
    const nonProdRows = [
      mkRow(1, 'data', [{ col: 0, text: '40°C' }, { col: 1, text: '1.00' }, { col: 2, text: 'AC-14' }]),
      mkRow(2, 'data', [{ col: 0, text: '50°C' }, { col: 1, text: '0.92' }, { col: 2, text: 'NFPA70E' }]),
    ];
    const out = orchestrateEntityAssembly(mkInput(nonProdCols, nonProdRows));
    expect(out.acceptedEntities).toHaveLength(0);
    expect(out.rowOutcomes.every((r) => r.disposition === 'UNRESOLVED' && r.reasonCode === 'NO_EXTRACTABLE_SKU_IN_PASSTHROUGH')).toBe(true);
    expect(out.unresolvedCandidates).toHaveLength(2);
  });

  it('Phase 2.16.2-R2-C: emits both wide colSpan=3 and colSpan=1 sibling SKUs in MODULE_A_LINEAR with 1:1 row accounting', () => {
    const cols = [
      mkCol(2, '3P', 'sku'),
      mkCol(5, '4P', 'unknown'),
      mkCol(7, 'In (A)', 'unknown'),
    ];
    const rows: OrchestratorInputRow[] = [
      {
        rowId: 'T0-R27',
        rowIndex: 27,
        tableId: 'T0',
        sectionId: 'S0',
        role: 'data',
        rawText: '420 605 | 420 285 (cont',
        bbox: [50, 200, 500, 212],
        cells: [
          { columnIndex: 2, cellId: 'P18-T1-R27-C2', text: '420 605', bbox: [50, 200, 100, 212], colSpan: 1 },
          { columnIndex: 5, cellId: 'P18-T1-R27-C5', text: '420 285', bbox: [200, 200, 320, 212], colSpan: 3 },
          { columnIndex: 7, cellId: 'P18-T1-R27-C7', text: '100', bbox: [330, 200, 360, 212], colSpan: 1 },
        ],
      },
      {
        rowId: 'T0-R28',
        rowIndex: 28,
        tableId: 'T0',
        sectionId: 'S0',
        role: 'data',
        rawText: '420 609 | 420 289',
        bbox: [50, 185, 500, 197],
        cells: [
          { columnIndex: 2, cellId: 'P18-T1-R28-C2', text: '420 609', bbox: [50, 185, 100, 197], colSpan: 1 },
          { columnIndex: 5, cellId: 'P18-T1-R28-C5', text: '420 289', bbox: [200, 185, 320, 197], colSpan: 3 },
          { columnIndex: 7, cellId: 'P18-T1-R28-C7', text: '250', bbox: [330, 185, 360, 197], colSpan: 1 },
        ],
      },
      {
        rowId: 'T0-R29',
        rowIndex: 29,
        tableId: 'T0',
        sectionId: 'S0',
        role: 'unknown',
        rawText: 'version)',
        bbox: [50, 172, 200, 183],
        cells: [{ columnIndex: 7, cellId: 'P18-T1-R29-C7', text: 'version)', bbox: [330, 172, 370, 183], colSpan: 1 }],
      },
    ];
    const out = orchestrateEntityAssembly(mkInput(cols, rows));
    expect(out.sectionRoutes['S0']?.route).toBe('MODULE_A_LINEAR');
    expect(out.metrics.totalPrimaryOutcomeCount).toBe(3);
    const r27Entities = out.acceptedEntities.filter((e) => e.anchorRowId === 'T0-R27');
    expect(r27Entities.map((e) => e.explicitSku)).toEqual(['420 605', '420 285']);
    expect(r27Entities.map((e) => e.skuCellId)).toEqual(['P18-T1-R27-C2', 'P18-T1-R27-C5']);
    const r27Outcome = out.rowOutcomes.find((r) => r.rowId === 'T0-R27')!;
    expect(r27Outcome.explicitSkus).toEqual(['420 605', '420 285']);
  });

  it('recovers spanning Legrand colSpan SKU overlapping verified Cat.Nos column while rejecting spanning notes and headers', () => {
    const cols: ColumnClassification[] = [
      { tableIndex: 0, columnIndex: 0, headerText: 'Pack', headerItemIndices: [], role: 'unknown', attributeKey: null, variantModifiers: [], confidence: 0.5, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 2, populatedCells: 2, sampleValues: ['1'] } },
      { tableIndex: 0, columnIndex: 1, headerText: '', headerItemIndices: [], role: 'unknown', attributeKey: null, variantModifiers: [], confidence: 0.4, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 3, populatedCells: 3, sampleValues: ['265 84 (supplied assembled)', '265 84', '3P'] } },
      { tableIndex: 0, columnIndex: 2, headerText: 'Cat.Nos', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.95, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 2, populatedCells: 2, sampleValues: ['265 76', '265 80'] } },
      { tableIndex: 0, columnIndex: 3, headerText: 'Cat.Nos', headerItemIndices: [], role: 'sku', attributeKey: 'sku', variantModifiers: [], confidence: 0.95, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 2, populatedCells: 2, sampleValues: ['265 83', '265 85'] } },
      { tableIndex: 0, columnIndex: 4, headerText: 'Description', headerItemIndices: [], role: 'unknown', attributeKey: null, variantModifiers: [], confidence: 0.8, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 2, populatedCells: 2, sampleValues: ['Rear terminals'] } },
    ];
    const rows: OrchestratorInputRow[] = [
      {
        rowId: 'P31-T0-HDR',
        rowIndex: 0,
        tableId: 'P31-T0',
        sectionId: 'S0',
        role: 'table_header',
        isHeaderCandidate: true,
        rawText: 'Pack | Cat.Nos | Cat.Nos | Description',
        cells: [
          { columnIndex: 0, text: 'Pack', colSpan: 1 },
          { columnIndex: 2, text: 'Cat.Nos', colSpan: 1 },
          { columnIndex: 3, text: 'Cat.Nos', colSpan: 1 },
          { columnIndex: 4, text: 'Description', colSpan: 1 },
        ],
      },
      {
        rowId: 'P31-T0-R0',
        rowIndex: 1,
        tableId: 'P31-T0',
        sectionId: 'S0',
        role: 'unknown',
        rawText: '265 84 (supplied assembled)',
        cells: [{ columnIndex: 1, cellId: 'P31-T0-R0-C1', text: '265 84 (supplied assembled)', colSpan: 4 }],
      },
      {
        rowId: 'P31-T0-R1',
        rowIndex: 2,
        tableId: 'P31-T0',
        sectionId: 'S0',
        role: 'table_header',
        isHeaderCandidate: true,
        rawText: '3P | 4P',
        cells: [
          { columnIndex: 1, cellId: 'P31-T0-R1-C1', text: '3P', colSpan: 2 },
          { columnIndex: 3, cellId: 'P31-T0-R1-C3', text: '4P', colSpan: 1 },
        ],
      },
      {
        rowId: 'P31-T0-R12',
        rowIndex: 12,
        tableId: 'P31-T0',
        sectionId: 'S0',
        role: 'unknown',
        rawText: '1 | 265 84 | 265 85 | Rear terminals',
        cells: [
          { columnIndex: 0, cellId: 'P31-T0-R12-C0', text: '1', colSpan: 1 },
          { columnIndex: 1, cellId: 'P31-T0-R12-C1', text: '265 84', colSpan: 2 },
          { columnIndex: 3, cellId: 'P31-T0-R12-C3', text: '265 85', colSpan: 1 },
          { columnIndex: 4, cellId: 'P31-T0-R12-C4', text: 'Rear terminals', colSpan: 1 },
        ],
      },
    ];
    const out = orchestrateEntityAssembly({
      tableId: 'P31-T0',
      page: 31,
      tableIndex: 0,
      columns: [],
      columnClassifications: cols,
      rows,
    });
    expect(out.acceptedEntities.filter((e) => e.anchorRowId === 'P31-T0-R0')).toHaveLength(0);
    expect(out.acceptedEntities.filter((e) => e.anchorRowId === 'P31-T0-R1')).toHaveLength(0);
    const r12 = out.acceptedEntities.filter((e) => e.anchorRowId === 'P31-T0-R12');
    expect(r12.map((e) => e.explicitSku)).toEqual(['265 84', '265 85']);
    expect(r12.map((e) => e.skuColumnIndex)).toEqual([1, 3]);
    expect(r12.map((e) => e.skuCellId)).toEqual(['P31-T0-R12-C1', 'P31-T0-R12-C3']);
  });

  it('recovers 7-digit 1-3-2 spaced Legrand SKUs in explicit SKU passthrough columns', () => {
    const cols: ColumnClassification[] = [
      mkCol(0, 'Reference(s)', 'sku'),
      mkCol(1, 'Description', 'unknown'),
    ];
    const rows: OrchestratorInputRow[] = [
      mkRow(0, 'table_header', [{ col: 0, text: 'Reference(s)' }, { col: 1, text: 'Description' }]),
      mkRow(1, 'unknown', [{ col: 0, text: '4 202 05' }, { col: 1, text: 'DPX3 250 3P 100A' }]),
      mkRow(2, 'unknown', [{ col: 0, text: '4 202 15' }, { col: 1, text: 'DPX3 250 3P 160A' }]),
      mkRow(3, 'unknown', [{ col: 0, text: '4 202 35' }, { col: 1, text: 'DPX3 250 4P 100A' }]),
    ];
    const out = orchestrateEntityAssembly(mkInput(cols, rows));
    expect(out.sectionRoutes['S0']?.route).toBe('PASSTHROUGH_ONLY');
    expect(out.acceptedEntities.map((e) => e.explicitSku)).toEqual(['4 202 05', '4 202 15', '4 202 35']);
    expect(out.rowOutcomes.slice(1).every((r) => r.disposition === 'ACCEPTED_ENTITY_ANCHOR')).toBe(true);
  });

  it('promotes unknown column with 1-3-2 Legrand SKUs and Reference(s) header while rejecting ordinary 3-token prose and malformed variants', () => {
    const cols: ColumnClassification[] = [
      mkCol(0, 'Reference(s)', 'unknown'),
      mkCol(1, 'Notes', 'unknown'),
    ];
    const rows: OrchestratorInputRow[] = [
      { ...mkRow(0, 'table_header', [{ col: 0, text: 'Reference(s)' }, { col: 1, text: 'Notes' }]), isHeaderCandidate: true },
      mkRow(1, 'unknown', [{ col: 0, text: '4 202 05' }, { col: 1, text: 'Copper busbar kit' }]),
      mkRow(2, 'unknown', [{ col: 0, text: '4 202 15' }, { col: 1, text: 'Fixed front terminal' }]),
      mkRow(3, 'unknown', [{ col: 0, text: '4 202 35' }, { col: 1, text: 'Moulded case breaker' }]),
    ];
    const out = orchestrateEntityAssembly(mkInput(cols, rows));
    expect(out.sectionRoutes['S0']?.route).toBe('PASSTHROUGH_ONLY');
    expect(out.acceptedEntities.map((e) => e.explicitSku)).toEqual(['4 202 05', '4 202 15', '4 202 35']);
    expect(out.acceptedEntities.every((e) => e.skuColumnIndex === 0)).toBe(true);

    const malformedRows: OrchestratorInputRow[] = [
      mkRow(0, 'table_header', [{ col: 0, text: 'Reference(s)' }, { col: 1, text: 'Notes' }]),
      mkRow(1, 'unknown', [{ col: 0, text: '4 202 5' }, { col: 1, text: 'Incomplete' }]),
      mkRow(2, 'unknown', [{ col: 0, text: '4 20 05' }, { col: 1, text: 'Incomplete' }]),
      mkRow(3, 'unknown', [{ col: 0, text: '4 202 05 123' }, { col: 1, text: 'Extra group' }]),
      mkRow(4, 'unknown', [{ col: 0, text: '4 202 A5' }, { col: 1, text: 'Alpha' }]),
      mkRow(5, 'unknown', [{ col: 0, text: 'Type 4 202 05' }, { col: 1, text: 'Text+num' }]),
      mkRow(6, 'unknown', [{ col: 0, text: '4 / 202 / 05' }, { col: 1, text: 'Punct' }]),
    ];
    const malformedOut = orchestrateEntityAssembly(
      mkInput([mkCol(0, 'Reference(s)', 'sku'), mkCol(1, 'Notes', 'unknown')], malformedRows),
    );
    expect(malformedOut.acceptedEntities).toHaveLength(0);
  });

  it('Phase 2.71: hands off validated P1-T2 S0 anchor context to S1 across MODULE_B_MATRIX calls and resolves all 24 SKUs', () => {
    const cols: ColumnClassification[] = [
      mkCol(0, '2. RANG In (A)', 'specification'),
      mkCol(1, 'E 3P', 'sku'),
      mkCol(2, '25 kA', 'unknown'),
      mkCol(3, '25 kA 4P', 'sku'),
      mkCol(4, '36 kA 3P', 'sku'),
      mkCol(5, '36 kA 4P', 'sku'),
    ];
    const mkP1T2Row = (
      rowIndex: number,
      sectionId: string,
      role: OrchestratorInputRow['role'],
      isHeaderCandidate: boolean,
      texts: string[],
    ): OrchestratorInputRow => ({
      rowId: `P1-T2-R${rowIndex}`,
      rowIndex,
      tableId: 'P1-T2',
      sectionId,
      role,
      isHeaderCandidate,
      isCaptionCandidate: false,
      rawText: texts.filter(Boolean).join(' | '),
      cells: texts.map((t, ci) => ({
        cellId: `P1-T2-R${rowIndex}-C${ci}`,
        columnIndex: ci,
        text: t,
      })),
    });

    const rows: OrchestratorInputRow[] = [
      mkP1T2Row(0, 'P1-T2-S0', 'table_header', true, ['2. RANG', 'E', '', '', '', '']),
      mkP1T2Row(1, 'P1-T2-S0', 'unknown', false, ['Circuit breakers', '', '', '', '', '']),
      mkP1T2Row(2, 'P1-T2-S0', 'table_header', true, ['', '', '25 kA', '', '36 kA', '']),
      mkP1T2Row(3, 'P1-T2-S0', 'table_header', true, ['In (A)', '3P', '', '4P', '3P', '4P']),
      mkP1T2Row(4, 'P1-T2-S0', 'data', false, ['100', '4 202 05', '', '4 202 15', '4 202 35', '4 202 45']),
      mkP1T2Row(5, 'P1-T2-S0', 'data', false, ['160', '4 202 07', '', '4 202 17', '4 202 37', '4 202 47']),
      mkP1T2Row(6, 'P1-T2-S0', 'data', false, ['200', '4 202 08', '', '4 202 18', '4 202 38', '4 202 48']),
      mkP1T2Row(7, 'P1-T2-S0', 'data', false, ['250', '4 202 09', '', '4 202 19', '4 202 39', '4 202 49']),
      mkP1T2Row(8, 'P1-T2-S0', 'unknown', false, ['', '', '50 kA', '', '', '']),
      mkP1T2Row(9, 'P1-T2-S1', 'table_header', false, ['In (A)', '3P', '', '4P', '', '']),
      mkP1T2Row(10, 'P1-T2-S1', 'data', false, ['100', '4 202 65', '', '4 202 75', '', '']),
      mkP1T2Row(11, 'P1-T2-S1', 'data', false, ['160', '4 202 67', '', '4 202 77', '', '']),
      mkP1T2Row(12, 'P1-T2-S1', 'data', false, ['200', '4 202 68', '', '4 202 78', '', '']),
      mkP1T2Row(13, 'P1-T2-S1', 'data', false, ['250', '4 202 69', '', '4 202 79', '', '']),
    ];

    const out = orchestrateEntityAssembly({
      tableId: 'P1-T2',
      page: 1,
      tableIndex: 2,
      columns: [],
      columnClassifications: cols,
      rows,
    });

    expect(out.sectionRoutes['P1-T2-S0']?.route).toBe('MODULE_B_MATRIX');
    expect(out.sectionRoutes['P1-T2-S1']?.route).toBe('MODULE_B_MATRIX');
    expect(out.acceptedAssociations).toHaveLength(24);
    expect(new Set(out.acceptedAssociations.map((a) => a.explicitSku)).size).toBe(24);
    const s1Assocs = out.acceptedAssociations.filter((a) => a.provenance.sectionId === 'P1-T2-S1');
    expect(s1Assocs).toHaveLength(8);
    expect(s1Assocs.every((a) => a.anchorOrParentRowId === 'P1-T2-R1')).toBe(true);
  });

  it('Phase 2.71: resets matrix section context on non-matrix routes, exceptions, and missing/conflicting S0 anchors', () => {
    const cols: ColumnClassification[] = [
      mkCol(0, 'In (A)', 'specification'),
      mkCol(1, '3P', 'sku'),
      mkCol(2, '4P', 'sku'),
    ];
    const mkSecRow = (
      rowIndex: number,
      sectionId: string,
      role: OrchestratorInputRow['role'],
      isHeaderCandidate: boolean,
      texts: string[],
    ): OrchestratorInputRow => ({
      rowId: `T-R${rowIndex}`,
      rowIndex,
      tableId: 'T',
      sectionId,
      role,
      isHeaderCandidate,
      isCaptionCandidate: false,
      rawText: texts.filter(Boolean).join(' '),
      cells: texts.map((t, ci) => ({
        cellId: `T-R${rowIndex}-C${ci}`,
        columnIndex: ci,
        text: t,
      })),
    });

    // 1. PASSTHROUGH_ONLY section between S0 and S2 resets context (plus S0 -> S2 is non-consecutive)
    const passBetweenOut = orchestrateEntityAssembly({
      tableId: 'T',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: cols,
      rows: [
        mkSecRow(0, 'T-S0', 'banner', true, ['Circuit breakers', '', '']),
        mkSecRow(1, 'T-S0', 'data', false, ['100', '4 202 05', '4 202 15']),
        mkSecRow(2, 'T-S1', 'unknown', false, ['Note row', '', '']),
        mkSecRow(3, 'T-S2', 'table_header', false, ['In (A)', '3P', '4P']),
        mkSecRow(4, 'T-S2', 'data', false, ['160', '4 202 07', '4 202 17']),
      ],
    });
    expect(passBetweenOut.sectionRoutes['T-S1']?.route).toBe('PASSTHROUGH_ONLY');
    expect(passBetweenOut.acceptedAssociations.filter((a) => a.provenance.sectionId === 'T-S2')).toHaveLength(0);

    // 2. Exception in S0 resets context before S1
    let callCount = 0;
    const throwOut = orchestrateEntityAssembly(
      {
        tableId: 'T',
        page: 1,
        tableIndex: 0,
        columns: [],
        columnClassifications: cols,
        rows: [
          mkSecRow(0, 'T-S0', 'banner', true, ['Circuit breakers', '', '']),
          mkSecRow(1, 'T-S0', 'data', false, ['100', '4 202 05', '4 202 15']),
          mkSecRow(2, 'T-S1', 'table_header', false, ['In (A)', '3P', '4P']),
          mkSecRow(3, 'T-S1', 'data', false, ['160', '4 202 07', '4 202 17']),
        ],
      },
      {
        runModuleB: (inp) => {
          callCount++;
          if (callCount === 1) throw new Error('Simulated S0 failure');
          expect(inp.inheritedSectionContext).toBeNull();
          return resolveMatrixVariants(inp);
        },
      },
    );
    expect(throwOut.acceptedAssociations).toHaveLength(0);
    expect(throwOut.unresolvedCandidates.some((u) => u.rowId === 'T-R3' && u.reasonCode === 'MISSING_IN_TABLE_FAMILY_ANCHOR')).toBe(true);
  });

  it('Phase 3.03: admits 4P 3t ambiguous column in PASSTHROUGH_ONLY only when 100% of populated cells are strong commercial SKUs, and fails closed otherwise', () => {
    const mkCol3 = (idx: number, role: ColumnClassification['role'], headerText: string, attributeKey: string | null = null): ColumnClassification => ({
      tableIndex: 3,
      columnIndex: idx,
      headerText,
      headerItemIndices: [],
      role,
      attributeKey,
      variantModifiers: [],
      confidence: role === 'ambiguous' ? 0.4 : 0.85,
      isAmbiguous: role === 'ambiguous',
      evidence: [],
      warnings: [],
      dataCellSummary: { totalCells: 2, populatedCells: 2, sampleValues: [] },
    });
    const mkP82Row = (rowIndex: number, role: OrchestratorInput['rows'][number]['role'], isHeaderCandidate: boolean, texts: string[]): OrchestratorInput['rows'][number] => ({
      rowIndex,
      rowId: `P82-T3-R${rowIndex}`,
      tableId: 'P82-T3',
      sectionId: 'P82-T3-S0',
      role,
      isHeaderCandidate,
      rawText: texts.filter(Boolean).join(' | '),
      cells: texts.map((t, ci) => ({ columnIndex: ci, cellId: `P82-T3-R${rowIndex}-C${ci}`, text: t })),
    });

    // 1. P82-T3 4P 3t with 100% strong commercial SKUs -> recovers both EZC400H4320N & EZC400H4400N
    const validOut = orchestrateEntityAssembly({
      tableId: 'P82-T3',
      page: 82,
      tableIndex: 3,
      columns: [],
      columnClassifications: [
        mkCol3(0, 'illustration', 'EasyPact EZC400H 4P 50 kA 400/415 V'),
        mkCol3(1, 'specification', 'Rating', 'current'),
        mkCol3(2, 'ambiguous', '4P 3t'),
      ],
      rows: [
        mkP82Row(0, 'table_header', true, ['EasyPact EZC400H 4P 50 kA 400/415 V', '', '']),
        mkP82Row(1, 'section_heading', false, ['With thermal magnetic trip unit', '', '']),
        mkP82Row(2, 'table_header', true, ['', 'Rating', '4P 3t']),
        mkP82Row(3, 'data', false, ['', '320 A', 'EZC400H4320N']),
        mkP82Row(4, 'data', false, ['DB400023', '400 A', 'EZC400H4400N']),
      ],
    });
    expect(validOut.sectionRoutes['P82-T3-S0']?.route).toBe('PASSTHROUGH_ONLY');
    expect(validOut.acceptedEntities.map((e) => e.explicitSku)).toEqual(['EZC400H4320N', 'EZC400H4400N']);

    // 2. Mixed SKU and descriptive/non-SKU values in 4P 3t -> fails closed
    const mixedOut = orchestrateEntityAssembly({
      tableId: 'P82-T3',
      page: 82,
      tableIndex: 3,
      columns: [],
      columnClassifications: [
        mkCol3(0, 'specification', 'Rating', 'current'),
        mkCol3(1, 'ambiguous', '4P 3t'),
      ],
      rows: [
        mkP82Row(0, 'table_header', true, ['Rating', '4P 3t']),
        mkP82Row(1, 'data', false, ['320 A', 'EZC400H4320N']),
        mkP82Row(2, 'data', false, ['400 A', 'Consult factory']),
      ],
    });
    expect(mixedOut.acceptedEntities).toHaveLength(0);

    // 3. Weak/short tokens in 4P 3t -> fails closed
    const weakOut = orchestrateEntityAssembly({
      tableId: 'P82-T3',
      page: 82,
      tableIndex: 3,
      columns: [],
      columnClassifications: [
        mkCol3(0, 'specification', 'Rating', 'current'),
        mkCol3(1, 'ambiguous', '4P 3t'),
      ],
      rows: [
        mkP82Row(0, 'table_header', true, ['Rating', '4P 3t']),
        mkP82Row(1, 'data', false, ['320 A', '320']),
        mkP82Row(2, 'data', false, ['400 A', '400']),
      ],
    });
    expect(weakOut.acceptedEntities).toHaveLength(0);

    // 4. Non-variant ambiguous header (e.g. "Rating / Ordering Code") -> fails closed even with strong SKUs
    const nonVariantAmbOut = orchestrateEntityAssembly({
      tableId: 'P82-T3',
      page: 82,
      tableIndex: 3,
      columns: [],
      columnClassifications: [
        mkCol3(0, 'specification', 'Rating', 'current'),
        mkCol3(1, 'ambiguous', 'Amps / Ordering Code'),
      ],
      rows: [
        mkP82Row(0, 'table_header', true, ['Rating', 'Amps / Ordering Code']),
        mkP82Row(1, 'data', false, ['320 A', 'EZC400H4320N']),
        mkP82Row(2, 'data', false, ['400 A', 'EZC400H4400N']),
      ],
    });
    expect(nonVariantAmbOut.acceptedEntities).toHaveLength(0);
  });

  it('excludes motor-coordination reference tables before passthrough SKU admission while preserving row outcomes', () => {
    const mkColLocal = (idx: number, role: ColumnClassification['role'], headerText: string, attributeKey: string | null = null): ColumnClassification => ({
      tableIndex: 0,
      columnIndex: idx,
      headerText,
      headerItemIndices: [],
      role,
      attributeKey,
      variantModifiers: [],
      confidence: role === 'specification' ? 0.95 : 0.35,
      isAmbiguous: false,
      evidence: [],
      warnings: [],
      dataCellSummary: { totalCells: 4, populatedCells: 4, sampleValues: [] },
    });
    const mkCoordRow = (
      rowIndex: number,
      role: OrchestratorInput['rows'][number]['role'],
      isHeaderCandidate: boolean,
      cellTexts: string[],
    ): OrchestratorInput['rows'][number] => ({
      rowId: `COORD-T0-R${rowIndex}`,
      tableId: 'COORD-T0',
      sectionId: 'COORD-T0-S0',
      rowIndex,
      role,
      isHeaderCandidate,
      rawText: cellTexts.filter(Boolean).join(' | '),
      cells: cellTexts.map((text, columnIndex) => ({
        cellId: `COORD-T0-R${rowIndex}-C${columnIndex}`,
        columnIndex,
        text,
      })),
    });

    const out = orchestrateEntityAssembly({
      tableId: 'COORD-T0',
      page: 68,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        mkColLocal(0, 'unknown', 'Motors P (kW)'),
        mkColLocal(1, 'unknown', '220/230 V I (A)'),
        mkColLocal(2, 'unknown', 'Circuit breakers Type'),
        mkColLocal(3, 'specification', 'Circuit breakers Rating In (A)', 'current'),
        mkColLocal(4, 'unknown', '380/400 V I (A)'),
        mkColLocal(5, 'unknown', 'Circuit breakers Type'),
        mkColLocal(6, 'specification', 'Circuit breakers Rating In (A)', 'current'),
        mkColLocal(7, 'unknown', '440 V I (A)'),
        mkColLocal(8, 'unknown', 'Circuit breakers Type'),
        mkColLocal(9, 'specification', 'Circuit breakers Rating In (A)', 'current'),
      ],
      rows: [
        mkCoordRow(0, 'table_header', true, ['Motors', '220/230 V', 'Type', 'Rating', '380/400 V', 'Type', 'Rating', '440 V', 'Type', 'Rating']),
        mkCoordRow(1, 'table_header', true, ['P (kW)', 'I (A)', '', 'In (A)', 'I (A)', '', 'In (A)', 'I (A)', '', 'In (A)']),
        mkCoordRow(2, 'data', false, ['0.37', '2', 'EZC100', '20', '1.2', 'EZC100', '20', '1', 'EZC100', '20']),
        mkCoordRow(3, 'data', false, ['0.55', '2.8', '', '20', '1.6', '', '20', '1.4', '', '20']),
        mkCoordRow(4, 'data', false, ['22', '75', 'EZC250', '125', '43', '', '80', '39', '', '60']),
        mkCoordRow(5, 'data', false, ['30', '100', '', '160', '59', 'EZC250', '125', '52', '', '80']),
      ],
    });

    expect(out.acceptedEntities).toHaveLength(0);
    expect(out.rowOutcomes).toHaveLength(6);
    expect(out.rowOutcomes.every((r) => r.disposition === 'REJECTED')).toBe(true);
    expect(out.rowOutcomes.every((r) => r.reasonCode === 'NON_PRODUCT_MOTOR_COORDINATION_TABLE')).toBe(true);
    expect(out.rejectedCandidates).toHaveLength(6);
  });

  it('does not exclude legitimate sparse commercial SKU columns or ordinary tables with a Type header', () => {
    const mkColLocal = (idx: number, role: ColumnClassification['role'], headerText: string, attributeKey: string | null = null): ColumnClassification => ({
      tableIndex: 0,
      columnIndex: idx,
      headerText,
      headerItemIndices: [],
      role,
      attributeKey,
      variantModifiers: [],
      confidence: role === 'specification' ? 0.95 : 0.35,
      isAmbiguous: false,
      evidence: [],
      warnings: [],
      dataCellSummary: { totalCells: 3, populatedCells: 2, sampleValues: [] },
    });
    const mkRowLocal = (
      tableId: string,
      rowIndex: number,
      role: OrchestratorInput['rows'][number]['role'],
      isHeaderCandidate: boolean,
      texts: string[],
    ): OrchestratorInput['rows'][number] => ({
      rowIndex,
      rowId: `${tableId}-R${rowIndex}`,
      tableId,
      sectionId: `${tableId}-S0`,
      role,
      isHeaderCandidate,
      rawText: texts.filter(Boolean).join(' | '),
      cells: texts.map((t, ci) => ({ columnIndex: ci, cellId: `${tableId}-R${rowIndex}-C${ci}`, text: t })),
    });

    // 1. Legitimate sparse commercial SKU column (unknown role, no motor-coordination signature)
    const sparseOut = orchestrateEntityAssembly({
      tableId: 'SPARSE-SKU-T0',
      page: 12,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        mkColLocal(0, 'unknown', 'Description'),
        mkColLocal(1, 'unknown', 'Catalog No.'),
        mkColLocal(2, 'specification', 'Rated current In (A)', 'current'),
      ],
      rows: [
        mkRowLocal('SPARSE-SKU-T0', 0, 'table_header', true, ['Description', 'Catalog No.', 'Rated current In (A)']),
        mkRowLocal('SPARSE-SKU-T0', 1, 'data', false, ['Breaker 3P 100A', 'EZC100B3100', '100']),
        mkRowLocal('SPARSE-SKU-T0', 2, 'data', false, ['Spacer note', '', '100']),
        mkRowLocal('SPARSE-SKU-T0', 3, 'data', false, ['Breaker 3P 125A', 'EZC250N3125', '125']),
      ],
    });
    expect(sparseOut.acceptedEntities.map((e) => e.explicitSku)).toEqual(['EZC100B3100', 'EZC250N3125']);

    // 2. Ordinary commercial table with a "Type" header (not a motor-coordination table)
    const typeHeaderOut = orchestrateEntityAssembly({
      tableId: 'TYPE-COMM-T0',
      page: 14,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        mkColLocal(0, 'unknown', 'Type'),
        mkColLocal(1, 'specification', 'Rated voltage (V)', 'voltage'),
        mkColLocal(2, 'specification', 'Rated current In (A)', 'current'),
      ],
      rows: [
        mkRowLocal('TYPE-COMM-T0', 0, 'table_header', true, ['Type', 'Rated voltage (V)', 'Rated current In (A)']),
        mkRowLocal('TYPE-COMM-T0', 1, 'data', false, ['EZC100B3020', '400 V', '20']),
        mkRowLocal('TYPE-COMM-T0', 2, 'data', false, ['EZC250N3125', '400 V', '125']),
      ],
    });
    expect(typeHeaderOut.acceptedEntities.map((e) => e.explicitSku)).toEqual(['EZC100B3020', 'EZC250N3125']);
  });

  it('Phase 3.61: excludes multi-device motor-coordination tables without suppressing single-product selection tables', () => {
    const cols = [
      mkCol(0, 'Motor kW', 'specification'),
      mkCol(1, 'Motor FLC', 'specification'),
      mkCol(2, 'Circuit breaker', 'unknown'),
      mkCol(3, 'Contactor', 'unknown'),
      mkCol(4, 'Thermal overload relay', 'unknown'),
    ];
    const rows: OrchestratorInputRow[] = [
      { ...mkRow(0, 'table_header', [{ col: 0, text: 'Motor kW' }, { col: 1, text: 'Motor FLC' }, { col: 2, text: 'Circuit breaker' }, { col: 3, text: 'Contactor' }, { col: 4, text: 'Thermal overload relay' }]), isHeaderCandidate: true },
      mkRow(1, 'data', [{ col: 0, text: '4 kW' }, { col: 1, text: '8.5 A' }, { col: 2, text: 'EZC100N3015' }, { col: 3, text: 'LC1D09' }, { col: 4, text: 'LRD14' }]),
      mkRow(2, 'data', [{ col: 0, text: '7.5 kW' }, { col: 1, text: '15.2 A' }, { col: 2, text: 'EZC100N3025' }, { col: 3, text: 'LC1D18' }, { col: 4, text: 'LRD21' }]),
    ];
    const coordOut = orchestrateEntityAssembly(mkInput(cols, rows));
    expect(coordOut.acceptedEntities).toHaveLength(0);
    expect(coordOut.rowOutcomes.every((r) => r.reasonCode === 'NON_PRODUCT_MOTOR_COORDINATION_TABLE')).toBe(true);

    // Legitimate single-product selection table with Catalog No. and Motor kW must NOT be excluded
    const legitCols = [
      mkCol(0, 'Motor kW', 'specification'),
      mkCol(1, 'Catalog No.', 'unknown'),
      mkCol(2, 'Circuit breaker', 'unknown'),
    ];
    const legitRows: OrchestratorInputRow[] = [
      { ...mkRow(0, 'table_header', [{ col: 0, text: 'Motor kW' }, { col: 1, text: 'Catalog No.' }, { col: 2, text: 'Circuit breaker' }]), isHeaderCandidate: true },
      mkRow(1, 'data', [{ col: 0, text: '4 kW' }, { col: 1, text: 'AX-100-3P' }, { col: 2, text: 'ApexLine 100A' }]),
    ];
    const legitOut = orchestrateEntityAssembly(mkInput(legitCols, legitRows));
    expect(legitOut.acceptedEntities.map((e) => e.explicitSku)).toEqual(['AX-100-3P']);
  });
});
