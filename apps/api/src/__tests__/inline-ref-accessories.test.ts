import { describe, expect, it } from 'vitest';
import {
  extractInlineRefMatchesFromCell,
} from '../services/extract/inline-ref-accessories.js';
import { orchestrateEntityAssembly, type OrchestratorInput } from '../services/extract/pdf-entity-orchestrator.js';
import { mapOrchestratorOutputToProducts } from '../services/extract/pdf-entity-pipeline.js';
import type { ColumnClassification } from '../services/extract/pdf-table-classifier.js';

function mkUnknownCol(columnIndex: number, headerText = ''): ColumnClassification {
  return {
    tableIndex: 0,
    columnIndex,
    headerText,
    headerItemIndices: [],
    role: 'unknown',
    attributeKey: null,
    variantModifiers: [],
    confidence: 0.2,
    isAmbiguous: false,
    evidence: [],
    warnings: [],
    dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] },
  };
}

describe('Phase 3.81b — Generic inline-reference accessory extraction', () => {
  it('extracts single-column ref. and Cat. No. accessories with productFamily: null, clean name, and local attributes', () => {
    const input: OrchestratorInput = {
      tableId: 'P8-T0',
      page: 8,
      tableIndex: 0,
      columns: [],
      columnClassifications: [mkUnknownCol(0), mkUnknownCol(1)],
      rows: [
        {
          rowId: 'P8-T0-R0', rowIndex: 0, tableId: 'P8-T0', sectionId: 'P8-T0-S0',
          role: 'table_header', isHeaderCandidate: true,
          rawText: 'Maximum power = 400 VA / W',
          cells: [{ columnIndex: 0, cellId: 'R0-C0', text: 'Maximum power = 400 VA / W', colSpan: 2 }],
        },
        {
          rowId: 'P8-T0-R1', rowIndex: 1, tableId: 'P8-T0', sectionId: 'P8-T0-S0',
          role: 'table_header', isHeaderCandidate: true,
          rawText: 'Shunt releases with voltage:',
          cells: [{ columnIndex: 0, cellId: 'R1-C0', text: 'Shunt releases with voltage:', colSpan: 2 }],
        },
        {
          rowId: 'P8-T0-R2', rowIndex: 2, tableId: 'P8-T0', sectionId: 'P8-T0-S0',
          role: 'table_header', isHeaderCandidate: true,
          rawText: '12 Vac and dc | ref. 9 100 12',
          cells: [
            { columnIndex: 0, cellId: 'R2-C0', text: '12 Vac and dc', colSpan: 1 },
            { columnIndex: 1, cellId: 'R2-C1', text: 'ref. 9 100 12', colSpan: 1 },
          ],
        },
        {
          rowId: 'P8-T0-R3', rowIndex: 3, tableId: 'P8-T0', sectionId: 'P8-T0-S0',
          role: 'unknown', isHeaderCandidate: false,
          rawText: '• Vari-depth handle IP55 (3P) (set of 3) | Cat. No. ACC-300',
          cells: [
            { columnIndex: 0, cellId: 'R3-C0', text: '• Vari-depth handle IP55 (3P) (set of 3)', colSpan: 1 },
            { columnIndex: 1, cellId: 'R3-C1', text: 'Cat. No. ACC-300', colSpan: 1 },
          ],
        },
        {
          rowId: 'P8-T0-R4', rowIndex: 4, tableId: 'P8-T0', sectionId: 'P8-T0-S0',
          role: 'unknown', isHeaderCandidate: false,
          rawText: '• Undervoltage release 24 Vac opening time < 50 ms | ref. 9 100 24',
          cells: [
            { columnIndex: 0, cellId: 'R4-C0', text: '• Undervoltage release 24 Vac opening time < 50 ms', colSpan: 1 },
            { columnIndex: 1, cellId: 'R4-C1', text: 'ref. 9 100 24', colSpan: 1 },
          ],
        },
      ],
    };

    const out = orchestrateEntityAssembly(input);
    const { products } = mapOrchestratorOutputToProducts(out, input);
    expect(products).toHaveLength(3);

    const p1 = products.find((p) => p.sku === '9 100 12')!;
    expect(p1.productFamily).toBeNull();
    expect(p1.name).toContain('Shunt releases with voltage');
    expect(p1.attributes.find((a) => a.key === 'voltage')?.rawValue).toBe('12 Vac and dc');
    // Colon-terminated subsection heading stops upward lookback before R0's Maximum power = 400 VA / W
    expect(p1.attributes.some((a) => a.key === 'maximum_power')).toBe(false);

    const p2 = products.find((p) => p.sku === 'ACC-300')!;
    expect(p2.productFamily).toBeNull();
    expect(p2.name).toBe('Vari-depth handle IP55 (3P) (set of 3)');
    expect(p2.attributes.find((a) => a.key === 'ip_rating')?.value).toBe('IP55');
    expect(p2.attributes.find((a) => a.key === 'poles')?.value).toBe('3');
    expect(p2.attributes.find((a) => a.key === 'pack_quantity')?.value).toBe('3');
    expect(p2.attributes.find((a) => a.key === 'pack_quantity')?.rawValue).toBe('set of 3');

    const p3 = products.find((p) => p.sku === '9 100 24')!;
    expect(p3.attributes.find((a) => a.key === 'opening_time')?.rawValue).toBe('< 50 ms');
  });

  it('stops lookback at subsection headings, skips compound 3P/4P poles, and normalizes pack_quantity', () => {
    const input: OrchestratorInput = {
      tableId: 'T-BND',
      page: 8,
      tableIndex: 0,
      columns: [],
      columnClassifications: [mkUnknownCol(0), mkUnknownCol(1)],
      rows: [
        {
          rowId: 'T-BND-R0', rowIndex: 0, tableId: 'T-BND', sectionId: 'T-BND-S0',
          role: 'table_header', isHeaderCandidate: true,
          rawText: 'Maximum power = 400 VA opening time < 50 ms',
          cells: [{ columnIndex: 0, cellId: 'B0-C0', text: 'Maximum power = 400 VA opening time < 50 ms', colSpan: 2 }],
        },
        {
          rowId: 'T-BND-R1', rowIndex: 1, tableId: 'T-BND', sectionId: 'T-BND-S0',
          role: 'table_header', isHeaderCandidate: true,
          rawText: '• time-lag releases (800 ms):',
          cells: [{ columnIndex: 0, cellId: 'B1-C0', text: '• time-lag releases (800 ms):', colSpan: 2 }],
        },
        {
          rowId: 'T-BND-R2', rowIndex: 2, tableId: 'T-BND', sectionId: 'T-BND-S0',
          role: 'unknown', isHeaderCandidate: false,
          rawText: '230 Vac | ref. 9 500 10',
          cells: [
            { columnIndex: 0, cellId: 'B2-C0', text: '230 Vac', colSpan: 1 },
            { columnIndex: 1, cellId: 'B2-C1', text: 'ref. 9 500 10', colSpan: 1 },
          ],
        },
        {
          rowId: 'T-BND-R3', rowIndex: 3, tableId: 'T-BND', sectionId: 'T-BND-S0',
          role: 'unknown', isHeaderCandidate: false,
          rawText: '• mounting plate 3P/4P (pack of 10) | ref. 9 500 11',
          cells: [
            { columnIndex: 0, cellId: 'B3-C0', text: '• mounting plate 3P/4P (pack of 10)', colSpan: 1 },
            { columnIndex: 1, cellId: 'B3-C1', text: 'ref. 9 500 11', colSpan: 1 },
          ],
        },
      ],
    };

    const { products } = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(input), input);
    const subB = products.find((p) => p.sku === '9 500 10')!;
    expect(subB.attributes.some((a) => a.key === 'maximum_power')).toBe(false);
    expect(subB.attributes.some((a) => a.key === 'opening_time')).toBe(false);

    const plate = products.find((p) => p.sku === '9 500 11')!;
    expect(plate.attributes.some((a) => a.key === 'poles')).toBe(false);
    expect(plate.attributes.find((a) => a.key === 'pack_quantity')?.value).toBe('10');
    expect(plate.attributes.find((a) => a.key === 'pack_quantity')?.rawValue).toBe('pack of 10');
  });

  it('extracts two side-by-side (desc, ref.) pairs on the same row with zero cross-column bleed', () => {
    const input: OrchestratorInput = {
      tableId: 'P9-T0',
      page: 9,
      tableIndex: 0,
      columns: [],
      columnClassifications: [mkUnknownCol(0), mkUnknownCol(1), mkUnknownCol(2), mkUnknownCol(3)],
      rows: [
        {
          rowId: 'P9-T0-R0', rowIndex: 0, tableId: 'P9-T0', sectionId: 'P9-T0-S0',
          role: 'unknown', isHeaderCandidate: false,
          rawText: '• screw terminals (4P) | ref. 9 200 80 | • handle interlock 250 VAC | ref. 9 200 58',
          cells: [
            { columnIndex: 0, cellId: 'R0-C0', text: '• screw terminals (4P)', colSpan: 1 },
            { columnIndex: 1, cellId: 'R0-C1', text: 'ref. 9 200 80', colSpan: 1 },
            { columnIndex: 2, cellId: 'R0-C2', text: '• handle interlock 250 VAC', colSpan: 1 },
            { columnIndex: 3, cellId: 'R0-C3', text: 'ref. 9 200 58', colSpan: 1 },
          ],
        },
      ],
    };

    const { products } = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(input), input);
    expect(products).toHaveLength(2);

    const left = products.find((p) => p.sku === '9 200 80')!;
    expect(left.name).toBe('screw terminals (4P)');
    expect(left.attributes.find((a) => a.key === 'poles')?.value).toBe('4');
    expect(left.attributes.some((a) => a.key === 'voltage')).toBe(false);

    const right = products.find((p) => p.sku === '9 200 58')!;
    expect(right.name).toBe('handle interlock 250 VAC');
    expect(right.attributes.find((a) => a.key === 'voltage')?.rawValue).toBe('250 VAC');
    expect(right.attributes.some((a) => a.key === 'poles')).toBe(false);
  });

  it('rejects prose cross-references and bare dimension/rating pairs (0 entities emitted)', () => {
    expect(extractInlineRefMatchesFromCell('See ref. 9 100 01 for mounting kit', 0, 'C0')).toEqual([]);
    expect(extractInlineRefMatchesFromCell('Compatible with ref. 9 100 02', 0, 'C0')).toEqual([]);

    const negInput: OrchestratorInput = {
      tableId: 'P56-T0',
      page: 56,
      tableIndex: 0,
      columns: [],
      columnClassifications: [mkUnknownCol(0), mkUnknownCol(1)],
      rows: [
        {
          rowId: 'P56-T0-R0', rowIndex: 0, tableId: 'P56-T0', sectionId: 'P56-T0-S0',
          role: 'unknown', isHeaderCandidate: false,
          rawText: '255 142 | 125 115',
          cells: [
            { columnIndex: 0, cellId: 'R0-C0', text: '255 142', colSpan: 1 },
            { columnIndex: 1, cellId: 'R0-C1', text: '125 115', colSpan: 1 },
          ],
        },
        {
          rowId: 'P56-T0-R1', rowIndex: 1, tableId: 'P56-T0', sectionId: 'P56-T0-S0',
          role: 'unknown', isHeaderCandidate: false,
          rawText: 'Please refer to ref. 9 100 01 for wiring details',
          cells: [{ columnIndex: 0, cellId: 'R1-C0', text: 'Please refer to ref. 9 100 01 for wiring details', colSpan: 2 }],
        },
      ],
    };

    const out = orchestrateEntityAssembly(negInput);
    expect(out.acceptedEntities).toHaveLength(0);
  });

  it('does not fire on primary tabular tables that already have an eligible SKU column', () => {
    const tabInput: OrchestratorInput = {
      tableId: 'P1-T0',
      page: 1,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        { ...mkUnknownCol(0, 'Rating'), role: 'specification', attributeKey: 'current' },
        { ...mkUnknownCol(1, 'Order Code'), role: 'sku', attributeKey: 'sku' },
      ],
      rows: [
        {
          rowId: 'P1-T0-R0', rowIndex: 0, tableId: 'P1-T0', sectionId: 'P1-T0-S0',
          role: 'table_header', isHeaderCandidate: true, rawText: 'Rating | Order Code',
          cells: [
            { columnIndex: 0, cellId: 'R0-C0', text: 'Rating', colSpan: 1 },
            { columnIndex: 1, cellId: 'R0-C1', text: 'Order Code', colSpan: 1 },
          ],
        },
        {
          rowId: 'P1-T0-R1', rowIndex: 1, tableId: 'P1-T0', sectionId: 'P1-T0-S0',
          role: 'data', isHeaderCandidate: false, rawText: '100 A | MOD100',
          cells: [
            { columnIndex: 0, cellId: 'R1-C0', text: '100 A', colSpan: 1 },
            { columnIndex: 1, cellId: 'R1-C1', text: 'MOD100', colSpan: 1 },
          ],
        },
      ],
    };

    const out = orchestrateEntityAssembly(tabInput);
    expect(out.acceptedEntities).toHaveLength(1);
    expect(out.rowOutcomes.some((o) => o.reasonCode === 'PASSTHROUGH_INLINE_REF_SKU')).toBe(false);
  });
});
