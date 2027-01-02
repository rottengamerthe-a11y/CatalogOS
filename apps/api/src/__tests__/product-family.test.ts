import { describe, expect, it } from 'vitest';
import {
  extractCleanProductFamily,
  extractSeriesFromHeaderLine,
  findNearestPrecedingSeriesHeading,
  isGenericProductCategoryNoun,
} from '../services/extract/product-family.js';
import { extractAttributeConditions, mapOrchestratorOutputToProducts } from '../services/extract/pdf-entity-pipeline.js';
import { orchestrateEntityAssembly, type OrchestratorInput } from '../services/extract/pdf-entity-orchestrator.js';
import { classifyTableColumns } from '../services/extract/pdf-table-classifier.js';
import type { TableRegion } from '../services/extract/pdf-tables-geometry.js';

function mkTable(headers: string[][], dataRows: string[][]): TableRegion {
  const allRows = [...headers, ...dataRows];
  const colCount = Math.max(...allRows.map((r) => r.length));
  return {
    tableIndex: 0,
    page: 1,
    headerRowIndices: headers.map((_, i) => i),
    columns: Array.from({ length: colCount }, (_, idx) => ({
      index: idx,
      minX: idx * 100,
      maxX: (idx + 1) * 100 - 10,
      centerX: idx * 100 + 45,
      boundaryLeft: idx * 100 - 5,
      boundaryRight: (idx + 1) * 100 - 5,
    })),
    rows: allRows.map((cells, rIdx) => ({
      rowIndex: rIdx,
      top: rIdx * 20,
      bottom: rIdx * 20 + 14,
      baselineY: rIdx * 20 + 2,
      bbox: [0, rIdx * 20, colCount * 100, rIdx * 20 + 14] as [number, number, number, number],
      isHeaderCandidate: rIdx < headers.length,
      headerConfidence: rIdx < headers.length ? 0.9 : 0,
      cells: cells.map((text, cIdx) => ({
        columnIndex: cIdx,
        text,
        itemIndices: [rIdx * 10 + cIdx],
        top: rIdx * 20,
        bottom: rIdx * 20 + 14,
        fontSize: 9,
        colSpan: 1,
        bbox: [cIdx * 100, rIdx * 20, cIdx * 100 + 80, rIdx * 20 + 14] as [number, number, number, number],
      })),
    })),
  } as unknown as TableRegion;
}

describe('Phase 3.80 — Generic PR 1 fixes (productFamily, 4P 3t, Rating->current, scoped conditions)', () => {
  it('extractCleanProductFamily strips ratings/trip-units while preserving slash series across vendors', () => {
    expect(extractCleanProductFamily('EasyPact EZC100/125F 3P 10 kA 400/415 V')).toBe('EasyPact EZC100/125F');
    expect(extractCleanProductFamily('EasyPact EZC100H 1P 25 kA - 2P 50 kA 220/240 V')).toBe('EasyPact EZC100H');
    expect(extractCleanProductFamily('EasyPact EZC100/125H 3P 30 kA 400/415 V With thermal magnetic trip unit')).toBe(
      'EasyPact EZC100/125H',
    );
    expect(extractCleanProductFamily('Tmax XT1N 3P 36 kA 415 V')).toBe('Tmax XT1N');
    expect(extractCleanProductFamily('3VA1116-4ED32 3P 36 kA 415 V')).toBe('3VA1116-4ED32');
    expect(extractSeriesFromHeaderLine('DPX 3 250 Reference(s) : 420 205 / 207')).toBe('DPX3 250');
    expect(isGenericProductCategoryNoun('Circuit breakers')).toBe(true);
    expect(isGenericProductCategoryNoun('Switches')).toBe(true);
    expect(isGenericProductCategoryNoun('Tmax XT1N')).toBe(false);
  });

  it('classifies valid IEC 4P 3t as sku column and rejects impossible 3P 4t as ambiguous', () => {
    const validTable = mkTable(
      [['Rating', '4P 3t']],
      [['20 A', 'EZC100N4020'], ['25 A', 'EZC100N4025']],
    );
    const validRes = classifyTableColumns(validTable);
    expect(validRes.columns[1]!.role).toBe('sku');
    expect(validRes.columns[1]!.isAmbiguous).toBe(false);
    expect(validRes.columns[0]!.role).toBe('specification');
    expect(validRes.columns[0]!.attributeKey).toBe('current');

    const invalidTable = mkTable(
      [['Rating', '3P 4t']],
      [['20 A', 'ABC1003020'], ['25 A', 'ABC1003025']],
    );
    const invalidRes = classifyTableColumns(invalidTable);
    expect(invalidRes.columns[1]!.role).toBe('ambiguous');
    expect(invalidRes.columns[1]!.isAmbiguous).toBe(true);
  });

  it('classifies merged banner + Rating header with Ampere cells as current and rejects non-Ampere Rating', () => {
    const mergedAmpTable = mkTable(
      [['Series X 1P 25 kA - 2P 50 kA 220/240 V', ''], ['Rating', '1P 1t']],
      [['15 A', 'MOD1015'], ['16 A', 'MOD1016'], ['20 A', 'MOD1020']],
    );
    const mergedRes = classifyTableColumns(mergedAmpTable);
    expect(mergedRes.columns[0]!.role).toBe('specification');
    expect(mergedRes.columns[0]!.attributeKey).toBe('current');

    const dimensionlessTable = mkTable(
      [['Rating', 'Order Code']],
      [['10', 'MOD1010'], ['20', 'MOD1020']],
    );
    const dimRes = classifyTableColumns(dimensionlessTable);
    expect(dimRes.columns[0]!.attributeKey).toBeNull();
  });

  it('does not pollute current with banner {voltage, poles, configuration} while preserving breaking_capacity voltage', () => {
    const banner = 'EasyPact EZC100N 1P 18 kA 220/240 V';
    const currentCond = extractAttributeConditions('current', 'Rating', banner, '15 A');
    expect(currentCond.conditions).toBeNull();
    expect(currentCond.conditionSignature).toBe('');

    const bcCond = extractAttributeConditions('breaking_capacity', 'Breaking capacity', banner, '18 kA');
    expect(bcCond.conditions?.voltage).toBe('220/240 V');
  });

  it('emits conditions: null on current when adjacent to 1P 1t / 3P 3t / 4P 3t SKU columns', () => {
    for (const poleHdr of ['1P 1t', '3P 3t', '4P 3t']) {
      const input: OrchestratorInput = {
        tableId: 'T-ADJ',
        page: 73,
        tableIndex: 0,
        columns: [],
        columnClassifications: [
          {
            tableIndex: 0, columnIndex: 0, headerText: 'Rating', headerItemIndices: [],
            role: 'specification', attributeKey: 'current', variantModifiers: [],
            confidence: 0.9, isAmbiguous: false, evidence: [], warnings: [],
            dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: ['20 A'] },
          },
          {
            tableIndex: 0, columnIndex: 1, headerText: poleHdr, headerItemIndices: [],
            role: 'sku', attributeKey: 'sku', variantModifiers: [],
            confidence: 0.9, isAmbiguous: false, evidence: [], warnings: [],
            dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: ['MOD1020'] },
          },
        ],
        rows: [
          {
            rowId: 'T-ADJ-R0', rowIndex: 0, tableId: 'T-ADJ', sectionId: 'T-ADJ-S0',
            role: 'table_header', isHeaderCandidate: true, rawText: `Rating | ${poleHdr}`,
            cells: [
              { columnIndex: 0, cellId: 'T-ADJ-R0-C0', text: 'Rating', colSpan: 1 },
              { columnIndex: 1, cellId: 'T-ADJ-R0-C1', text: poleHdr, colSpan: 1 },
            ],
          },
          {
            rowId: 'T-ADJ-R1', rowIndex: 1, tableId: 'T-ADJ', sectionId: 'T-ADJ-S0',
            role: 'data', isHeaderCandidate: false, rawText: '20 A | MOD1020',
            cells: [
              { columnIndex: 0, cellId: 'T-ADJ-R1-C0', text: '20 A', colSpan: 1 },
              { columnIndex: 1, cellId: 'T-ADJ-R1-C1', text: 'MOD1020', colSpan: 1 },
            ],
          },
        ],
      };
      const { products } = mapOrchestratorOutputToProducts(orchestrateEntityAssembly(input), input);
      const cur = products[0]!.attributes.find((a) => a.key === 'current')!;
      expect(cur.conditions ?? null).toBeNull();
      expect(cur.conditionSignature).toBe('');
    }
  });

  it('resolves distinct nearest-preceding non-table series headings above multiple tables on the same page', () => {
    const pageItems = [
      { x: 40, top: 80, text: 'Series X250' },
      { x: 40, top: 100, text: 'Thermal magnetic MCCBs' },
      // Table 1 spans top=120..260
      { x: 40, top: 300, text: 'Series X250-I' },
      // Table 2 spans top=330..420
    ];
    expect(findNearestPrecedingSeriesHeading(pageItems, 120, -Infinity)).toBe('Series X250');
    expect(findNearestPrecedingSeriesHeading(pageItems, 330, 260)).toBe('Series X250-I');
  });
});
