import { describe, expect, it } from 'vitest';
import {
  applyLegrandFamilySpecsToFields,
  extractLegrandTableFamilySpecs,
} from '../services/extract/legrand-family-specs.js';
import type { OrchestratorInputRow } from '../services/extract/pdf-entity-orchestrator.js';
import type { ExtractedField } from '../services/extract/types.js';

function mkRow(rowIndex: number, tableId: string, cellsText: Array<[number, string]>): OrchestratorInputRow {
  return {
    rowId: `${tableId}-R${rowIndex}`,
    tableId,
    sectionId: `${tableId}-S0`,
    role: 'data',
    rowIndex,
    isHeaderCandidate: false,
    rawText: cellsText.map(([, t]) => t).join(' '),
    cells: cellsText.map(([col, text]) => ({
      cellId: `${tableId}-R${rowIndex}-C${col}`,
      columnIndex: col,
      text,
      colSpan: 1,
    })),
  };
}

describe('Phase 2.91 — Legrand Main structured family-specification extraction', () => {
  it('extracts family specs, group-scoped Icu, In(A) current/poles, subset magnetic fixed value, and source locators', () => {
    const rows: OrchestratorInputRow[] = [
      mkRow(0, 'P28-T2', [[0, 'Pack'], [1, 'Cat.Nos'], [2, 'MCCBs with electronic earth leakage']]),
      mkRow(1, 'P28-T2', [[2, 'module - fixed version']]),
      mkRow(2, 'P28-T2', [[2, 'Thermal adjustable from 0,8 to 1 In']]),
      mkRow(3, 'P28-T2', [[2, 'Magnetic fixed at 10 In (fixed at 400 A for In 16 A and']]),
      mkRow(4, 'P28-T2', [[2, '25 A)']]),
      mkRow(5, 'P28-T2', [[2, 'Equipped with earth leakage module with LCD']]),
      mkRow(6, 'P28-T2', [[2, 'screen']]),
      mkRow(7, 'P28-T2', [[2, 'Adjustable sensitivity: 0.03 - 0.3 - 1 - 3 A']]),
      mkRow(8, 'P28-T2', [[2, 'Adjustable tripping: 0 - 0.3 - 1 - 3s (with 0.03 A']]),
      mkRow(9, 'P28-T2', [[2, 'possible only 0s)']]),
      mkRow(10, 'P28-T2', [[2, 'Breaking capacity Icu 16 kA (400 VA)']]),
      mkRow(11, 'P28-T2', [[1, '4P'], [2, 'In (A)']]),
      mkRow(12, 'P28-T2', [[0, '1'], [1, '420 030'], [2, '16']]),
      mkRow(13, 'P28-T2', [[0, '1'], [1, '420 032'], [2, '40']]),
      mkRow(14, 'P28-T2', [[2, 'Breaking capacity Icu 25 kA (400 VA)']]),
      mkRow(15, 'P28-T2', [[0, '1'], [1, '420 070'], [2, '16']]),
      mkRow(16, 'P28-T2', [[0, 'MCCBs for switching, control isolation and protection']]),
    ];

    const specs = extractLegrandTableFamilySpecs(rows, 28, 'P28-T2');
    expect(specs).not.toBeNull();

    // Row 12 (16 A, Icu 16 kA): receives magnetic_setting_fixed_value = 400 A
    const f12 = new Map<string, ExtractedField>();
    applyLegrandFamilySpecsToFields(specs, 'P28-T2-R12', 12, 1, f12);
    expect(f12.get('current')?.value).toBe('16');
    expect(f12.get('poles')?.value).toBe('4');
    expect(f12.get('breaking_capacity')?.value).toBe('16');
    expect(f12.get('breaking_capacity')?.locator).toEqual({ page: 28, sheet: 'P28-T2', row: 11 });
    expect(f12.get('thermal_adjustment')?.value).toBe('0,8 to 1');
    expect(f12.get('thermal_adjustment')?.unit).toBe('In');
    expect(f12.get('thermal_adjustment')?.locator).toEqual({ page: 28, sheet: 'P28-T2', row: 3 });
    expect(f12.get('magnetic_setting')?.value).toBe('10');
    expect(f12.get('magnetic_setting_fixed_value')?.value).toBe('400');
    expect(f12.get('earth_leakage_module_display')?.value).toBe('LCD screen');
    expect(f12.get('earth_leakage_sensitivity')?.value).toBe('0.03 - 0.3 - 1 - 3');
    expect(f12.get('earth_leakage_tripping_delay')?.value).toBe('0 - 0.3 - 1 - 3');
    expect(f12.get('earth_leakage_delay_condition')?.value).toBe('with 0.03 A possible only 0s');

    // Row 13 (40 A, Icu 16 kA): must NOT receive magnetic_setting_fixed_value (subset 16 A and 25 A only)
    const f13 = new Map<string, ExtractedField>();
    applyLegrandFamilySpecsToFields(specs, 'P28-T2-R13', 13, 1, f13);
    expect(f13.get('current')?.value).toBe('40');
    expect(f13.has('magnetic_setting_fixed_value')).toBe(false);

    // Row 15 (16 A, Icu 25 kA): inherits updated 25 kA group heading
    const f15 = new Map<string, ExtractedField>();
    applyLegrandFamilySpecsToFields(specs, 'P28-T2-R15', 15, 1, f15);
    expect(f15.get('breaking_capacity')?.value).toBe('25');
    expect(f15.get('breaking_capacity')?.locator).toEqual({ page: 28, sheet: 'P28-T2', row: 15 });

    // Footer row 16: must NOT receive specs
    const f16 = new Map<string, ExtractedField>();
    applyLegrandFamilySpecsToFields(specs, 'P28-T2-R16', 16, 1, f16);
    expect(f16.size).toBe(0);
  });

  it('extracts electronic metering specs (Ir, Tr, Isd, Tsd, energy_metering_functions) and respects row-level overrides', () => {
    const rows: OrchestratorInputRow[] = [
      mkRow(0, 'P32-T0', [[0, 'Pack'], [1, 'Cat.Nos'], [2, 'MCCBs with energy metering']]),
      mkRow(1, 'P32-T0', [[2, 'lr adjustable from 0.4 to 1 x ln']]),
      mkRow(2, 'P32-T0', [[2, 'Tr adjustable from 3 to 15s (p. 62)']]),
      mkRow(3, 'P32-T0', [[2, 'lsd adjustable from 1.5 to 10 x lr']]),
      mkRow(4, 'P32-T0', [[2, 'Tsd adjustable from 0 to 0.5s (p. 62)']]),
      mkRow(5, 'P32-T0', [[2, 'Integrated energy metering central unit with LCD screen; currents, voltage, frequency, power, energy and harmonics']]),
      mkRow(6, 'P32-T0', [[2, 'Breaking capacity Icu 25 kA (400 VA)']]),
      mkRow(7, 'P32-T0', [[1, '3P'], [2, '4P In (A)']]),
      mkRow(8, 'P32-T0', [[0, '1'], [1, '420 402'], [2, '420 412 40']]),
    ];

    const specs = extractLegrandTableFamilySpecs(rows, 32, 'P32-T0');
    expect(specs).not.toBeNull();

    // Pre-populate row-level breaking_capacity override to verify no overwrite/duplication
    const fields = new Map<string, ExtractedField>([
      [
        'breaking_capacity',
        {
          key: 'breaking_capacity',
          label: 'Breaking capacity',
          group: 'electrical',
          unit: 'kA',
          dataType: 'number',
          value: '36',
          rawValue: '36 kA',
          sourceContext: 'row override',
          confidence: 0.95,
          locator: { page: 32, sheet: 'P32-T0', row: 9 },
          extractionMethod: 'deterministic',
        },
      ],
    ]);

    applyLegrandFamilySpecsToFields(specs, 'P32-T0-R8', 8, 1, fields);
    expect(fields.get('breaking_capacity')?.value).toBe('36'); // Row override preserved
    expect(fields.get('current')?.value).toBe('40');
    expect(fields.get('poles')?.value).toBe('3');
    expect(fields.get('Ir')?.value).toBe('0.4 to 1 x In');
    expect(fields.get('Tr')?.value).toBe('3 to 15');
    expect(fields.get('Isd')?.value).toBe('1.5 to 10 x Ir');
    expect(fields.get('Tsd')?.value).toBe('0 to 0.5');
    expect(fields.get('energy_metering_functions')?.value).toBe(
      'currents, voltage, frequency, power, energy and harmonics',
    );
  });

  it('rejects conflicting family specifications and ignores non-Legrand tables', () => {
    const conflictingRows: OrchestratorInputRow[] = [
      mkRow(0, 'P28-T1', [[0, 'Pack'], [1, 'Cat.Nos'], [2, 'Thermal adjustable from 0,8 to 1 In']]),
      mkRow(1, 'P28-T1', [[2, 'Thermal adjustable from 0,5 to 1 In']]),
      mkRow(2, 'P28-T1', [[2, 'Breaking capacity Icu 16 kA (400 VA)']]),
      mkRow(3, 'P28-T1', [[1, '3P'], [2, 'In (A)']]),
      mkRow(4, 'P28-T1', [[0, '1'], [1, '420 000'], [2, '16']]),
    ];
    const conflictSpecs = extractLegrandTableFamilySpecs(conflictingRows, 28, 'P28-T1');
    expect(conflictSpecs).not.toBeNull();
    expect(conflictSpecs!.familySpecs.some((s) => s.key === 'thermal_adjustment')).toBe(false);

    const schneiderRows: OrchestratorInputRow[] = [
      mkRow(0, 'P73-T0', [[0, 'EasyPact EZC100B 3P 7.5 kA 400/415 V']]),
      mkRow(1, 'P73-T0', [[1, 'Rating'], [2, '3P 3t']]),
      mkRow(2, 'P73-T0', [[1, '15 A'], [2, 'EZC100B3015']]),
    ];
    expect(extractLegrandTableFamilySpecs(schneiderRows, 73, 'P73-T0')).toBeNull();
  });

  it('Phase 2.99: extracts In(A), poles (3P vs 4P), Icu, and family specs for 4-column matrix tables (P28-T1 / P32-T0) while failing closed on missing/ambiguous current', () => {
    const p28Rows: OrchestratorInputRow[] = [
      mkRow(0, 'P28-T1', [[0, 'Pack'], [1, 'Cat.Nos'], [3, 'MCCBs - fixed version']]),
      mkRow(1, 'P28-T1', [[3, 'Thermal adjustable from 0,8 to 1 In']]),
      mkRow(2, 'P28-T1', [[3, 'Magnetic fixed at 10 In (fixed at 400 A for In 16 A and 25 A)']]),
      mkRow(3, 'P28-T1', [[3, 'Breaking capacity Icu 16 kA (400 VA)']]),
      mkRow(4, 'P28-T1', [[1, '3P'], [2, '4P'], [3, 'In (A)']]),
      mkRow(5, 'P28-T1', [[0, '1'], [1, '420 000'], [2, '420 010'], [3, '16']]),
      mkRow(6, 'P28-T1', [[0, '1'], [1, '420 002'], [2, '420 012'], [3, '40']]),
      mkRow(7, 'P28-T1', [[0, '1'], [1, '420 003'], [2, '420 013'], [3, '63 or 80']]), // ambiguous current
      mkRow(8, 'P28-T1', [[0, '1'], [1, '420 004'], [2, '420 014'], [3, '']]),          // missing current
    ];

    const specs = extractLegrandTableFamilySpecs(p28Rows, 28, 'P28-T1');
    expect(specs).not.toBeNull();

    // 3P variant on R5 (16 A -> magnetic_setting_fixed_value = 400 A)
    const fields3P = new Map<string, any>();
    applyLegrandFamilySpecsToFields(specs, 'P28-T1-R5', 5, 1, fields3P);
    expect(fields3P.get('current')?.value).toBe('16');
    expect(fields3P.get('current')?.unit).toBe('A');
    expect(fields3P.get('poles')?.value).toBe('3');
    expect(fields3P.get('breaking_capacity')?.value).toBe('16');
    expect(fields3P.get('breaking_capacity')?.unit).toBe('kA');
    expect(fields3P.get('thermal_adjustment')?.value).toBe('0,8 to 1');
    expect(fields3P.get('magnetic_setting')?.value).toBe('10');
    expect(fields3P.get('magnetic_setting_fixed_value')?.value).toBe('400');

    // 4P variant on R6 (40 A -> poles=4, no magnetic_setting_fixed_value)
    const fields4P = new Map<string, any>();
    applyLegrandFamilySpecsToFields(specs, 'P28-T1-R6', 6, 2, fields4P);
    expect(fields4P.get('current')?.value).toBe('40');
    expect(fields4P.get('poles')?.value).toBe('4');
    expect(fields4P.get('breaking_capacity')?.value).toBe('16');
    expect(fields4P.has('magnetic_setting_fixed_value')).toBe(false);

    // Ambiguous / missing current rows fail closed on current without manufacturing values
    const fieldsAmb = new Map<string, any>();
    applyLegrandFamilySpecsToFields(specs, 'P28-T1-R7', 7, 1, fieldsAmb);
    expect(fieldsAmb.has('current')).toBe(false);
    expect(fieldsAmb.get('poles')?.value).toBe('3');

    const fieldsMiss = new Map<string, any>();
    applyLegrandFamilySpecsToFields(specs, 'P28-T1-R8', 8, 2, fieldsMiss);
    expect(fieldsMiss.has('current')).toBe(false);
    expect(fieldsMiss.get('poles')?.value).toBe('4');

    // P32-T0 4-column electronic trip unit + energy metering table
    const p32Rows: OrchestratorInputRow[] = [
      mkRow(0, 'P32-T0', [[0, 'Pack'], [1, 'Cat.Nos'], [3, 'MCCBs with energy metering']]),
      mkRow(1, 'P32-T0', [[3, 'Ir adjustable from 0.4 to 1 x In']]),
      mkRow(2, 'P32-T0', [[3, 'Tr adjustable from 3 to 15 s']]),
      mkRow(3, 'P32-T0', [[3, 'Isd adjustable from 1.5 to 10 x Ir']]),
      mkRow(4, 'P32-T0', [[3, 'Tsd adjustable from 0 to 0.5 s']]),
      mkRow(5, 'P32-T0', [[3, 'Integrated energy metering central unit with LCD screen; currents, voltage, frequency, power, energy and harmonics']]),
      mkRow(6, 'P32-T0', [[3, 'Breaking capacity Icu 25 kA (400 VA)']]),
      mkRow(7, 'P32-T0', [[1, '3P'], [2, '4P'], [3, 'In (A)']]),
      mkRow(8, 'P32-T0', [[0, '1'], [1, '420 402'], [2, '420 412'], [3, '40']]),
    ];
    const p32Specs = extractLegrandTableFamilySpecs(p32Rows, 32, 'P32-T0');
    expect(p32Specs).not.toBeNull();
    const p32Fields4P = new Map<string, any>();
    applyLegrandFamilySpecsToFields(p32Specs, 'P32-T0-R8', 8, 2, p32Fields4P);
    expect(p32Fields4P.get('current')?.value).toBe('40');
    expect(p32Fields4P.get('poles')?.value).toBe('4');
    expect(p32Fields4P.get('breaking_capacity')?.value).toBe('25');
    expect(p32Fields4P.get('Ir')?.value).toBe('0.4 to 1 x In');
    expect(p32Fields4P.get('Tr')?.value).toBe('3 to 15');
    expect(p32Fields4P.get('Isd')?.value).toBe('1.5 to 10 x Ir');
    expect(p32Fields4P.get('Tsd')?.value).toBe('0 to 0.5');
    expect(p32Fields4P.get('energy_metering_functions')?.value).toContain('harmonics');
  });
});
