import { describe, expect, it } from 'vitest';
import { isStrongPartNumberToken } from '../services/extract/pdf-table-classifier.js';
import { isValidCommercialMatrixSku } from '../services/extract/pdf-entity-matrix.js';
import { orchestrateEntityAssembly, type OrchestratorInput } from '../services/extract/pdf-entity-orchestrator.js';

describe('Phase 2.17-R2-A — Commercial SKU Recall and Identity Precision', () => {
  it('rejects frame-range tokens (XT1-XT3, XT5-XT6, 3VA51-3VA52) while preserving real commercial SKUs', () => {
    expect(isStrongPartNumberToken('XT1-XT3')).toBe(false);
    expect(isStrongPartNumberToken('XT5-XT6')).toBe(false);
    expect(isStrongPartNumberToken('3VA51-3VA52')).toBe(false);
    expect(isValidCommercialMatrixSku('XT1-XT3', true)).toBe(false);
    expect(isValidCommercialMatrixSku('XT5-XT6', true)).toBe(false);

    // Legitimate hyphenated and compact SKUs must remain accepted
    expect(isStrongPartNumberToken('140G-H6H3-C60')).toBe(true);
    expect(isStrongPartNumberToken('KXT5MOE110-125')).toBe(true);
    expect(isStrongPartNumberToken('3VA6115-5KM31-2AA0')).toBe(true);
    expect(isStrongPartNumberToken('A1A060TW-2')).toBe(true);
    expect(isValidCommercialMatrixSku('KXTASORCFPG', true)).toBe(true);
  });

  it('rejects DIN/EN/IEC60947-2 standards, CAD drawing IDs (CDB500640/637), ordinals/prose, TOC refs, and ABB-01 Wire Range tokens', () => {
    expect(isValidCommercialMatrixSku('DIN50022', true)).toBe(false);
    expect(isValidCommercialMatrixSku('EN60947', true)).toBe(false);
    expect(isValidCommercialMatrixSku('IEC60947-2', true)).toBe(false);
    expect(isStrongPartNumberToken('IEC60947-2')).toBe(false);
    // SCH-01 / SCH-09 CAD drawing IDs
    expect(isStrongPartNumberToken('CDB500640')).toBe(false);
    expect(isStrongPartNumberToken('CDB500641')).toBe(false);
    expect(isValidCommercialMatrixSku('CDB500637', true)).toBe(false);
    expect(isValidCommercialMatrixSku('CDB500638', true)).toBe(false);
    // Eaton ordinary text & ordinals + Schneider TOC refs
    expect(isStrongPartNumberToken('20-digit')).toBe(false);
    expect(isStrongPartNumberToken('18-Inch')).toBe(false);
    expect(isStrongPartNumberToken('14th')).toBe(false);
    expect(isStrongPartNumberToken('A-26')).toBe(false);
    expect(isStrongPartNumberToken('A-30')).toBe(false);
    // ABB-01 Wire Range
    expect(isStrongPartNumberToken('8-3 Cu/8-3 Al')).toBe(false);
    expect(isValidCommercialMatrixSku('8-3 Cu/8-3 Al', false)).toBe(false);
    // Valid Eaton SKUs must remain accepted
    expect(isStrongPartNumberToken('T125EF')).toBe(true);
    expect(isValidCommercialMatrixSku('DIGIVIEWR06', true)).toBe(true);
  });

  it('recovers Legrand 5-digit Cat.Nos (254 43 / 254 48) in passthrough Pack | Cat.Nos tables', () => {
    const input: OrchestratorInput = {
      tableId: 'P25-T0',
      page: 25,
      tableIndex: 0,
      columns: [],
      columnClassifications: [
        { tableIndex: 0, columnIndex: 0, headerText: 'Pack', headerItemIndices: [], role: 'unknown', attributeKey: null, variantModifiers: [], confidence: 0.5, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: ['1'] } },
        { tableIndex: 0, columnIndex: 1, headerText: 'Cat.Nos 3P', headerItemIndices: [], role: 'unknown', attributeKey: null, variantModifiers: [], confidence: 0.5, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: ['254 43'] } },
        { tableIndex: 0, columnIndex: 2, headerText: 'Cat.Nos 4P', headerItemIndices: [], role: 'unknown', attributeKey: null, variantModifiers: [], confidence: 0.5, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: ['254 48'] } },
        { tableIndex: 0, columnIndex: 3, headerText: 'In (A)', headerItemIndices: [], role: 'specification', attributeKey: 'current', variantModifiers: [], confidence: 0.9, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: ['250'] } },
      ],
      rows: [
        {
          rowId: 'P25-T0-R0',
          rowIndex: 0,
          tableId: 'P25-T0',
          sectionId: 'P25-T0-S0',
          role: 'table_header',
          isHeaderCandidate: true,
          rawText: 'Pack | Cat.Nos | 3P | 4P | In (A)',
          cells: [
            { columnIndex: 0, text: 'Pack' },
            { columnIndex: 1, text: 'Cat.Nos 3P' },
            { columnIndex: 2, text: 'Cat.Nos 4P' },
            { columnIndex: 3, text: 'In (A)' },
          ],
        },
        {
          rowId: 'P25-T0-R23',
          rowIndex: 23,
          tableId: 'P25-T0',
          sectionId: 'P25-T0-S0',
          role: 'unknown',
          rawText: '1 | 254 43 | 254 48 | 250',
          cells: [
            { columnIndex: 0, cellId: 'C0', text: '1' },
            { columnIndex: 1, cellId: 'C1', text: '254 43' },
            { columnIndex: 2, cellId: 'C2', text: '254 48' },
            { columnIndex: 3, cellId: 'C3', text: '250' },
          ],
        },
      ],
    };

    const out = orchestrateEntityAssembly(input);
    const skus = out.acceptedEntities.map((e) => e.explicitSku);
    expect(skus).toEqual(['254 43', '254 48']);
  });

  it('recovers single-row Schneider compact SKUs (EZAPLUG3H) in passthrough tables with Cat. no. header', () => {
    const input: OrchestratorInput = {
      tableId: 'P28-T1',
      page: 28,
      tableIndex: 1,
      columns: [],
      columnClassifications: [
        { tableIndex: 1, columnIndex: 0, headerText: 'Cat. no.', headerItemIndices: [], role: 'unknown', attributeKey: null, variantModifiers: [], confidence: 0.5, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: ['EZAPLUG3H'] } },
        { tableIndex: 1, columnIndex: 1, headerText: 'Description', headerItemIndices: [], role: 'unknown', attributeKey: null, variantModifiers: [], confidence: 0.5, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 1, populatedCells: 1, sampleValues: ['Kit, plug-in base 3P 60 A-100/125 A'] } },
      ],
      rows: [
        {
          rowId: 'P28-T1-R13',
          rowIndex: 13,
          tableId: 'P28-T1',
          sectionId: 'P28-T1-S0',
          role: 'product_row',
          rawText: 'EZAPLUG3H | Kit, plug-in base 3P 60 A-100/125 A',
          cells: [
            { columnIndex: 0, cellId: 'C0', text: 'EZAPLUG3H' },
            { columnIndex: 1, cellId: 'C1', text: 'Kit, plug-in base 3P 60 A-100/125 A' },
          ],
        },
      ],
    };

    const out = orchestrateEntityAssembly(input);
    expect(out.acceptedEntities.map((e) => e.explicitSku)).toEqual(['EZAPLUG3H']);
  });

  it('recovers Rockwell P91-T1 (VAL2-ROC-15: 140G-N-RMY) in headerless dense SKU columns', () => {
    const input: OrchestratorInput = {
      tableId: 'P91-T1',
      page: 91,
      tableIndex: 1,
      columns: [],
      columnClassifications: [
        { tableIndex: 1, columnIndex: 2, headerText: '', headerItemIndices: [], role: 'unknown', attributeKey: null, variantModifiers: [], confidence: 0.4, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 2, populatedCells: 2, sampleValues: ['Black', 'Red/yellow'] } },
        { tableIndex: 1, columnIndex: 3, headerText: '', headerItemIndices: [], role: 'unknown', attributeKey: null, variantModifiers: [], confidence: 0.4, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 2, populatedCells: 2, sampleValues: ['140G-N-RMB', '140G-N-RMY'] } },
      ],
      rows: [
        {
          rowId: 'P91-T1-R10',
          rowIndex: 10,
          tableId: 'P91-T1',
          sectionId: 'P91-T1-S0',
          role: 'unknown',
          rawText: 'Black | 140G-N-RMB',
          cells: [
            { columnIndex: 2, cellId: 'C2-10', text: 'Black' },
            { columnIndex: 3, cellId: 'C3-10', text: '140G-N-RMB' },
          ],
        },
        {
          rowId: 'P91-T1-R12',
          rowIndex: 12,
          tableId: 'P91-T1',
          sectionId: 'P91-T1-S0',
          role: 'unknown',
          rawText: 'Red/yellow | 140G-N-RMY',
          cells: [
            { columnIndex: 2, cellId: 'C2-12', text: 'Red/yellow' },
            { columnIndex: 3, cellId: 'C3-12', text: '140G-N-RMY' },
          ],
        },
      ],
    };

    const out = orchestrateEntityAssembly(input);
    expect(out.acceptedEntities.map((e) => e.explicitSku)).toEqual(['140G-N-RMB', '140G-N-RMY']);
  });

  it('recovers Eaton P228-T1 (T125EF) in Terminations Included columns without admitting prose/ordinals', () => {
    const input: OrchestratorInput = {
      tableId: 'P228-T1',
      page: 228,
      tableIndex: 1,
      columns: [],
      columnClassifications: [
        { tableIndex: 1, columnIndex: 1, headerText: 'Line Side Mounted Current Limiter', headerItemIndices: [], role: 'unknown', attributeKey: null, variantModifiers: [], confidence: 0.5, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 2, populatedCells: 2, sampleValues: ['EGC3015FFGQ01', 'EGC3016FFGQ01'] } },
        { tableIndex: 1, columnIndex: 3, headerText: 'Terminations Included', headerItemIndices: [], role: 'unknown', attributeKey: null, variantModifiers: [], confidence: 0.5, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 2, populatedCells: 2, sampleValues: ['T125EF', 'T125EF'] } },
      ],
      rows: [
        {
          rowId: 'P228-T1-R4',
          rowIndex: 4,
          tableId: 'P228-T1',
          sectionId: 'P228-T1-S0',
          role: 'table_header',
          isHeaderCandidate: true,
          rawText: 'Current Limiter | Terminations Included',
          cells: [
            { columnIndex: 1, text: 'Current Limiter' },
            { columnIndex: 3, text: 'Terminations Included' },
          ],
        },
        {
          rowId: 'P228-T1-R5',
          rowIndex: 5,
          tableId: 'P228-T1',
          sectionId: 'P228-T1-S0',
          role: 'unknown',
          rawText: 'EGC3015FFGQ01 | T125EF',
          cells: [
            { columnIndex: 1, cellId: 'C1-5', text: 'EGC3015FFGQ01' },
            { columnIndex: 3, cellId: 'C3-5', text: 'T125EF' },
          ],
        },
        {
          rowId: 'P228-T1-R6',
          rowIndex: 6,
          tableId: 'P228-T1',
          sectionId: 'P228-T1-S0',
          role: 'unknown',
          rawText: 'EGC3016FFGQ01 | T125EF',
          cells: [
            { columnIndex: 1, cellId: 'C1-6', text: 'EGC3016FFGQ01' },
            { columnIndex: 3, cellId: 'C3-6', text: 'T125EF' },
          ],
        },
      ],
    };

    const out = orchestrateEntityAssembly(input);
    expect(out.acceptedEntities.map((e) => e.explicitSku)).toEqual([
      'EGC3015FFGQ01', 'T125EF',
      'EGC3016FFGQ01', 'T125EF',
    ]);
  });

  it('routes Rockwell P23-T1 multi-SKU rows to PASSTHROUGH_ONLY and preserves all 6 SKUs per row', () => {
    const input: OrchestratorInput = {
      tableId: 'P23-T1',
      page: 23,
      tableIndex: 1,
      columns: [],
      columnClassifications: [
        { tableIndex: 1, columnIndex: 1, headerText: 'Rated Current', headerItemIndices: [], role: 'specification', attributeKey: 'current', variantModifiers: [], confidence: 0.9, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 3, populatedCells: 3, sampleValues: ['15', '16'] } },
        { tableIndex: 1, columnIndex: 7, headerText: '', headerItemIndices: [], role: 'unknown', attributeKey: null, variantModifiers: [], confidence: 0.4, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 3, populatedCells: 3, sampleValues: ['100', '140G-H2C3-C15'] } },
        { tableIndex: 1, columnIndex: 13, headerText: 'Breaking Capacity (DC),', headerItemIndices: [], role: 'specification', attributeKey: null, variantModifiers: [], confidence: 0.6, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 3, populatedCells: 3, sampleValues: ['140G-H3C4-C15'] } },
        { tableIndex: 1, columnIndex: 17, headerText: 'Interrupting', headerItemIndices: [], role: 'unknown', attributeKey: null, variantModifiers: [], confidence: 0.4, isAmbiguous: false, evidence: [], warnings: [], dataCellSummary: { totalCells: 2, populatedCells: 2, sampleValues: ['140G-H6C4-C15'] } },
      ],
      rows: [
        {
          rowId: 'P23-T1-R11',
          rowIndex: 11,
          tableId: 'P23-T1',
          sectionId: 'P23-T1-S0',
          role: 'data',
          rawText: '65 | 100',
          cells: [
            { columnIndex: 1, text: '65' },
            { columnIndex: 7, text: '100' },
          ],
        },
        {
          rowId: 'P23-T1-R21',
          rowIndex: 21,
          tableId: 'P23-T1',
          sectionId: 'P23-T1-S0',
          role: 'unknown',
          rawText: 'Cat. No. | Cat. No.',
          cells: [
            { columnIndex: 7, text: 'Cat. No.' },
            { columnIndex: 13, text: 'Cat. No.' },
          ],
        },
        {
          rowId: 'P23-T1-R24',
          rowIndex: 24,
          tableId: 'P23-T1',
          sectionId: 'P23-T1-S0',
          role: 'data',
          rawText: '15 | 140G-H2C3-C15 | 140G-H3C4-C15 | 140G-H6C4-C15',
          cells: [
            { columnIndex: 1, cellId: 'C1-24', text: '15' },
            { columnIndex: 7, cellId: 'C7-24', text: '140G-H2C3-C15' },
            { columnIndex: 13, cellId: 'C13-24', text: '140G-H3C4-C15' },
            { columnIndex: 17, cellId: 'C17-24', text: '140G-H6C4-C15' },
          ],
        },
        {
          rowId: 'P23-T1-R25',
          rowIndex: 25,
          tableId: 'P23-T1',
          sectionId: 'P23-T1-S0',
          role: 'data',
          rawText: '16 | 140G-H2C3-C16 | 140G-H3C4-C16 | 140G-H6C4-C16',
          cells: [
            { columnIndex: 1, cellId: 'C1-25', text: '16' },
            { columnIndex: 7, cellId: 'C7-25', text: '140G-H2C3-C16' },
            { columnIndex: 13, cellId: 'C13-25', text: '140G-H3C4-C16' },
            { columnIndex: 17, cellId: 'C17-25', text: '140G-H6C4-C16' },
          ],
        },
      ],
    };

    const out = orchestrateEntityAssembly(input);
    expect(out.sectionRoutes['P23-T1-S0']?.route).toBe('PASSTHROUGH_ONLY');
    expect(out.acceptedEntities.map((e) => e.explicitSku)).toEqual([
      '140G-H2C3-C15', '140G-H3C4-C15', '140G-H6C4-C15',
      '140G-H2C3-C16', '140G-H3C4-C16', '140G-H6C4-C16',
    ]);
  });
});
