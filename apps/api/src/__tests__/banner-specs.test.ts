import { describe, expect, it } from 'vitest';
import { applyBannerSpecsToFields, extractTableBannerSpecs } from '../services/extract/banner-specs.js';
import type { OrchestratorInputRow } from '../services/extract/pdf-entity-orchestrator.js';
import type { ColumnClassification } from '../services/extract/pdf-table-classifier.js';
import type { ExtractedField } from '../services/extract/types.js';

function mkCol(columnIndex: number, role: ColumnClassification['role'], headerText: string, isAmbiguous = false): ColumnClassification {
  return {
    tableIndex: 0,
    columnIndex,
    headerText,
    headerItemIndices: [],
    role,
    attributeKey: role === 'sku' ? 'sku' : null,
    variantModifiers: [],
    confidence: isAmbiguous ? 0.4 : 0.9,
    isAmbiguous,
    evidence: [],
    warnings: [],
    dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: [] },
  };
}

function mkRow(rowIndex: number, tableId: string, cells: Array<[number, string]>): OrchestratorInputRow {
  return {
    rowId: `${tableId}-R${rowIndex}`,
    tableId,
    sectionId: `${tableId}-S0`,
    role: 'data',
    rowIndex,
    isHeaderCandidate: false,
    rawText: cells.map(([, t]) => t).join(' '),
    cells: cells.map(([col, text]) => ({
      cellId: `${tableId}-R${rowIndex}-C${col}`,
      columnIndex: col,
      text,
      colSpan: 1,
    })),
  };
}

describe('Phase 2.93 — Bounded reusable banner specification extraction', () => {
  it('extracts pre-data breaking_capacity and clean trip_unit (without 3t suffix) and ignores absorbed trailing next-table banners', () => {
    const cols = new Map<number, ColumnClassification>([
      [0, mkCol(0, 'unknown', 'EasyPact EZC100B 3P 7.5 kA 400/415 V')],
      [1, mkCol(1, 'specification', 'Rating')],
      [2, mkCol(2, 'sku', '3P 3t')],
    ]);
    const rows: OrchestratorInputRow[] = [
      mkRow(0, 'P73-T0', [[0, 'EasyPact EZC100B 3P 7.5 kA 400/415 V']]),
      mkRow(1, 'P73-T0', [[0, 'With thermal magnetic trip unit']]),
      mkRow(2, 'P73-T0', [[1, 'Rating'], [2, '3P 3t']]),
      mkRow(3, 'P73-T0', [[1, '15 A'], [2, 'EZC100B3015']]),
      // Absorbed trailing banner belonging to P73-T1 — MUST be ignored!
      mkRow(4, 'P73-T0', [[0, 'EasyPact EZC100/125F 3P 10 kA 400/415 V']]),
    ];

    const specs = extractTableBannerSpecs(rows, cols, 73, 'P73-T0', null, ['EZC100B3015']);
    expect(specs.breakingCapacity?.value).toBe('7.5');
    expect(specs.breakingCapacity?.unit).toBe('kA');
    expect(specs.breakingCapacity?.conditions).toEqual({ voltage: '400/415 V' });
    expect(specs.tripUnit?.value).toBe('thermal magnetic');

    const fields = new Map<string, ExtractedField>();
    applyBannerSpecsToFields(specs, 2, cols, fields);
    expect(fields.get('breaking_capacity')?.value).toBe('7.5');
    expect(fields.get('breaking_capacity')?.locator).toEqual({ page: 73, sheet: 'P73-T0', row: 1 });
    expect(fields.get('trip_unit')?.value).toBe('thermal magnetic');
    expect(fields.get('trip_unit')?.locator).toEqual({ page: 73, sheet: 'P73-T0', row: 2 });
  });

  it('supports inherited banner context only when family prefix aligns with table SKUs', () => {
    const cols = new Map<number, ColumnClassification>([
      [0, mkCol(0, 'specification', 'Rating')],
      [1, mkCol(1, 'sku', '3P 3t')],
    ]);
    const rows: OrchestratorInputRow[] = [
      mkRow(0, 'P73-T3', [[0, 'Rating'], [1, '3P 3t']]),
      mkRow(1, 'P73-T3', [[0, '16 A'], [1, 'EZC100H3016']]),
    ];
    const inh = {
      text: 'EasyPact EZC100/125H 3P 30 kA 400/415 V With thermal magnetic trip unit',
      page: 73,
      sourceTableId: 'P73-T2',
      row: 16,
    };

    const aligned = extractTableBannerSpecs(rows, cols, 73, 'P73-T3', inh, ['EZC100H3016']);
    expect(aligned.breakingCapacity?.value).toBe('30');
    expect(aligned.breakingCapacity?.sourceTableId).toBe('P73-T2');
    expect(aligned.breakingCapacity?.sourceRowIndex).toBe(15);
    expect(aligned.tripUnit?.value).toBe('thermal magnetic');

    const mismatched = extractTableBannerSpecs(rows, cols, 82, 'P82-T0', inh, ['EZC400N3300N']);
    expect(mismatched.breakingCapacity).toBeNull();
    expect(mismatched.tripUnit).toBeNull();
  });

  it('resolves pole-scoped dual-kA banners per SKU column, rejects unscoped conflicts, and preserves row overrides', () => {
    const dualCols = new Map<number, ColumnClassification>([
      [0, mkCol(0, 'specification', 'Rating')],
      [1, mkCol(1, 'sku', '1P 1t')],
      [2, mkCol(2, 'sku', '2P 2t')],
    ]);
    const dualRows: OrchestratorInputRow[] = [
      mkRow(0, 'P72-T1', [[0, 'EasyPact EZC100H 1P 25 kA - 2P 50 kA 220/240 V']]),
      mkRow(1, 'P72-T1', [[0, 'With thermal magnetic trip unit']]),
      mkRow(2, 'P72-T1', [[0, 'Rating'], [1, '1P 1t'], [2, '2P 2t']]),
      mkRow(3, 'P72-T1', [[0, '15 A'], [1, 'EZC100H1015'], [2, 'EZC100H2015']]),
    ];
    const dualSpecs = extractTableBannerSpecs(dualRows, dualCols, 72, 'P72-T1', null, ['EZC100H1015', 'EZC100H2015']);
    expect(dualSpecs.breakingCapacity).toBeNull();
    expect(dualSpecs.breakingCapacitiesByPole?.get('1P')?.value).toBe('25');
    expect(dualSpecs.breakingCapacitiesByPole?.get('2P')?.value).toBe('50');

    const fields1P = new Map<string, ExtractedField>();
    applyBannerSpecsToFields(dualSpecs, 1, dualCols, fields1P);
    expect(fields1P.get('breaking_capacity')?.value).toBe('25');
    expect(fields1P.get('breaking_capacity')?.conditions).toEqual({ voltage: '220/240 V' });
    expect(fields1P.get('trip_unit')?.value).toBe('thermal magnetic');

    const fields2P = new Map<string, ExtractedField>();
    applyBannerSpecsToFields(dualSpecs, 2, dualCols, fields2P);
    expect(fields2P.get('breaking_capacity')?.value).toBe('50');
    expect(fields2P.get('breaking_capacity')?.conditions).toEqual({ voltage: '220/240 V' });

    const validAsymCols = new Map<number, ColumnClassification>([
      [0, mkCol(0, 'illustration', 'EasyPact EZC400N 4P 36 kA 400/415 V')],
      [1, mkCol(1, 'specification', 'Rating')],
      [2, mkCol(2, 'sku', '4P 3t')],
    ]);
    const rows: OrchestratorInputRow[] = [
      mkRow(0, 'P82-T2', [[0, 'EasyPact EZC400N 4P 36 kA 400/415 V']]),
      mkRow(1, 'P82-T2', [[0, 'With thermal magnetic trip unit']]),
      mkRow(2, 'P82-T2', [[1, 'Rating'], [2, '4P 3t']]),
      mkRow(3, 'P82-T2', [[1, '320 A'], [2, 'EZC400N4320N']]),
    ];
    const specs = extractTableBannerSpecs(rows, validAsymCols, 82, 'P82-T2', null, ['EZC400N4320N']);
    const fields = new Map<string, ExtractedField>([
      [
        'breaking_capacity',
        {
          key: 'breaking_capacity',
          label: 'Breaking capacity',
          group: 'electrical',
          unit: 'kA',
          dataType: 'number',
          value: '50',
          rawValue: '50 kA',
          sourceContext: 'row override',
          confidence: 0.95,
          locator: { page: 82, sheet: 'P82-T2', row: 4 },
          extractionMethod: 'deterministic',
        },
      ],
    ]);
    applyBannerSpecsToFields(specs, 2, validAsymCols, fields);
    expect(fields.get('breaking_capacity')?.value).toBe('50'); // Row override preserved
    expect(fields.get('trip_unit')?.value).toBe('thermal magnetic'); // Clean trip_unit without (3t)

    // Conflicting unscoped pre-data kA values fail closed
    const conflictRows: OrchestratorInputRow[] = [
      mkRow(0, 'P73-X', [[0, 'EasyPact EZC100B 3P 7.5 kA 400/415 V']]),
      mkRow(1, 'P73-X', [[0, 'EasyPact EZC100F 3P 10 kA 400/415 V']]),
      mkRow(2, 'P73-X', [[1, '15 A'], [2, 'EZC100B3015']]),
    ];
    const conflictSpecs = extractTableBannerSpecs(conflictRows, validAsymCols, 73, 'P73-X', null, ['EZC100B3015']);
    expect(conflictSpecs.breakingCapacity).toBeNull();
  });
});
