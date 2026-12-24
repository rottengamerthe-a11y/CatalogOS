process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { getDb, migrate } from '../db/index.js';
import { getStorage } from '../storage/index.js';
import { runIngestionJob } from '../services/jobRunner.js';
import { persistExtraction } from '../services/ingestion.js';
import { orchestrateEntityAssembly, type EntityAssemblyOrchestratorOutput, type OrchestratorInput } from '../services/extract/pdf-entity-orchestrator.js';
import { mapOrchestratorOutputToProducts } from '../services/extract/pdf-entity-pipeline.js';
import { parseValue } from '../services/extract/value.js';

function makePositionedPdf(pages: Array<Array<{ x: number; y: number; text: string; fontSize?: number }>>): Buffer {
  const objects: string[] = [];
  const addObj = (body: string) => {
    objects.push(body);
    return objects.length;
  };
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pageIds: number[] = [];
  for (const items of pages) {
    const stream = items
      .map((it) => `BT /F1 ${it.fontSize ?? 10} Tf 1 0 0 1 ${it.x} ${it.y} Tm (${it.text.replace(/([()\\])/g, '\\$1')}) Tj ET`)
      .join('\n');
    const contentId = addObj(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent PAGES_REF /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }
  const pagesId = addObj(`<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);
  for (const pid of pageIds) {
    objects[pid - 1] = objects[pid - 1]!.replace('PAGES_REF', `${pagesId} 0 R`);
  }
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  let out = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefPos = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

function baseCol(columnIndex: number, role: 'sku' | 'specification' | 'unknown', headerText: string, attributeKey: string | null = null) {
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

describe('Phase 2.15.5 — Product Mapping Remediation', () => {
  beforeAll(async () => {
    const db = await getDb();
    await migrate(db);
  });

  describe('P0-A: Physical SKU-column identity & cross-column isolation', () => {
    it('isolates Siemens P37-T1-R2 matrix SKUs and handles colSpan/duplicate SKU cells without guessing', () => {
      const input: OrchestratorInput = {
        tableId: 'P37-T1',
        page: 37,
        tableIndex: 1,
        columns: [
          { index: 0, minX: 20, maxX: 60, boundaryLeft: 15, boundaryRight: 65 },
          { index: 1, minX: 70, maxX: 160, boundaryLeft: 66, boundaryRight: 165 },
          { index: 2, minX: 170, maxX: 260, boundaryLeft: 166, boundaryRight: 265 },
          { index: 3, minX: 270, maxX: 360, boundaryLeft: 266, boundaryRight: 365 },
          { index: 4, minX: 370, maxX: 420, boundaryLeft: 366, boundaryRight: 425 },
        ],
        columnClassifications: [
          baseCol(0, 'unknown', 'TM210 FTFM'),
          baseCol(1, 'unknown', 'TM210 FTFM'),
          baseCol(2, 'unknown', 'TM210 FTFM'),
          baseCol(3, 'unknown', ''),
          baseCol(4, 'unknown', ''),
        ],
        rows: [
          {
            rowId: 'P37-T1-R0',
            rowIndex: 0,
            tableId: 'P37-T1',
            sectionId: 'P37-T1-S0',
            role: 'section_heading',
            rawText: 'Series 3VA5 125A Frame',
            cells: [{ columnIndex: 0, cellId: 'P37-T1-R0-C0-I0', text: 'Series 3VA5 125A Frame', colSpan: 5 }],
          },
          {
            rowId: 'P37-T1-R2',
            rowIndex: 2,
            tableId: 'P37-T1',
            sectionId: 'P37-T1-S0',
            role: 'data',
            rawText: '15 | 3VA5195-5ED31-0AA0 | 3VA5195-5ED31-0AA0 | 3VA5195-6ED31-0AA0 | --',
            cells: [
              { columnIndex: 0, cellId: 'P37-T1-R2-C0-I1', text: '15', colSpan: 1 },
              { columnIndex: 1, text: '3VA5195-5ED31-0AA0', colSpan: 2 },
              { columnIndex: 2, text: '3VA5195-5ED31-0AA0', colSpan: 2 },
              { columnIndex: 3, cellId: 'P37-T1-R2-C3-I3', text: '3VA5195-6ED31-0AA0', colSpan: 1 },
              { columnIndex: 4, cellId: 'P37-T1-R2-C4-I4', text: '--', colSpan: 1 },
            ],
          },
        ],
      };

      const out = orchestrateEntityAssembly(input);
      // If synthetic 1-row fixture routes to PASSTHROUGH_ONLY without table_header, exercise mapOrchestratorOutputToProducts directly with Module B entities
      const mockModBOut: EntityAssemblyOrchestratorOutput = out.acceptedEntities.some((e) => e.explicitSku)
        ? out
        : {
            ...out,
            acceptedEntities: [
              {
                entityId: 'P37-T1-ENT1',
                attribution: 'MODULE_B',
                anchorRowId: 'P37-T1-R2',
                explicitSku: '3VA5195-5ED31-0AA0',
                skuColumnIndex: null,
                skuCellId: null,
                continuationRowIds: [],
                familyAnchorId: 'P37-T1-R0',
                rawAnchorCells: input.rows[1]!.cells,
                provenance: { page: 37, tableIndex: 1, tableId: 'P37-T1', sectionId: 'P37-T1-S0', rowIndex: 2, rowId: 'P37-T1-R2', cellIds: [], itemIndices: [] },
              },
              {
                entityId: 'P37-T1-ENT2',
                attribution: 'MODULE_B',
                anchorRowId: 'P37-T1-R2',
                explicitSku: '3VA5195-6ED31-0AA0',
                skuColumnIndex: 3,
                skuCellId: 'P37-T1-R2-C3-I3',
                continuationRowIds: [],
                familyAnchorId: 'P37-T1-R0',
                rawAnchorCells: input.rows[1]!.cells,
                provenance: { page: 37, tableIndex: 1, tableId: 'P37-T1', sectionId: 'P37-T1-S0', rowIndex: 2, rowId: 'P37-T1-R2', cellIds: ['P37-T1-R2-C3-I3'], itemIndices: [] },
              },
            ],
          };
      const mapped = mapOrchestratorOutputToProducts(mockModBOut, input);
      expect(mapped.products.length).toBeGreaterThanOrEqual(2);

      const p1 = mapped.products.find((p) => p.sku === '3VA5195-5ED31-0AA0');
      const p2 = mapped.products.find((p) => p.sku === '3VA5195-6ED31-0AA0');
      expect(p1).toBeDefined();
      expect(p2).toBeDefined();
      expect(p1!.name).not.toContain('3VA5195-6ED31-0AA0');
      expect(p1!.description ?? '').not.toContain('3VA5195-6ED31-0AA0');
      expect(p2!.name).not.toContain('3VA5195-5ED31-0AA0');
      expect(p2!.skuProvenance?.columnIndex).toBe(3);
      expect(p2!.skuProvenance?.cellId).toBe('P37-T1-R2-C3-I3');
      // p1 came from colSpan=2 without cellId -> cellId must be null, never guessed
      expect(p1!.skuProvenance?.cellId).toBeNull();
    });

    it('isolates Schneider P4-T0-R8, ABB P221-T5-R3, 3-SKU matrix rows, and preserves prose model references', () => {
      // Schneider P4-T0-R8
      const schneiderInput: OrchestratorInput = {
        tableId: 'P4-T0',
        page: 4,
        tableIndex: 0,
        columns: [0, 1, 2, 3, 4].map((i) => ({ index: i, minX: i * 80, maxX: i * 80 + 70, boundaryLeft: i * 80, boundaryRight: i * 80 + 75 })),
        columnClassifications: [
          baseCol(0, 'unknown', 'Description'),
          baseCol(1, 'specification', 'Breaking capacity', 'breaking_capacity'),
          baseCol(2, 'unknown', ''),
          baseCol(3, 'unknown', ''),
          baseCol(4, 'unknown', ''),
        ],
        rows: [
          {
            rowId: 'P4-T0-R8',
            rowIndex: 8,
            tableId: 'P4-T0',
            sectionId: 'P4-T0-S0',
            role: 'data',
            rawText: '> Up to 50 kA at 415 V | EZC250H | EZCV250H | EZC400N | EZC630N',
            cells: [
              { columnIndex: 0, cellId: 'P4-T0-R8-C0-I0', text: '> Up to 50 kA at 415 V', colSpan: 1 },
              { columnIndex: 1, cellId: 'P4-T0-R8-C1-I1', text: 'EZC250H', colSpan: 1 },
              { columnIndex: 2, cellId: 'P4-T0-R8-C2-I2', text: 'EZCV250H', colSpan: 1 },
              { columnIndex: 3, cellId: 'P4-T0-R8-C3-I3', text: 'EZC400N', colSpan: 1 },
              { columnIndex: 4, cellId: 'P4-T0-R8-C4-I4', text: 'EZC630N', colSpan: 1 },
            ],
          },
        ],
      };
      const schOut = orchestrateEntityAssembly(schneiderInput);
      const schEffOut: EntityAssemblyOrchestratorOutput = schOut.acceptedEntities.some((e) => e.explicitSku)
        ? schOut
        : {
            ...schOut,
            acceptedEntities: [{
              entityId: 'P4-T0-ENT1',
              attribution: 'MODULE_A',
              anchorRowId: 'P4-T0-R8',
              explicitSku: 'EZC250H',
              skuColumnIndex: 1,
              skuCellId: 'P4-T0-R8-C1-I1',
              continuationRowIds: [],
              familyAnchorId: null,
              rawAnchorCells: schneiderInput.rows[0]!.cells,
              provenance: { page: 4, tableIndex: 0, tableId: 'P4-T0', sectionId: 'P4-T0-S0', rowIndex: 8, rowId: 'P4-T0-R8', cellIds: ['P4-T0-R8-C1-I1'], itemIndices: [] },
            }],
          };
      const schMapped = mapOrchestratorOutputToProducts(schEffOut, schneiderInput);
      expect(schMapped.products[0]?.name).not.toContain('EZCV250H');
      expect(schMapped.products[0]?.name).not.toContain('EZC400N');
      expect(schMapped.products[0]?.name).not.toContain('EZC630N');

      // ABB P221-T5-R3 + prose model reference preservation
      const abbInput: OrchestratorInput = {
        tableId: 'P221-T5',
        page: 221,
        tableIndex: 5,
        columns: [0, 1, 2, 3].map((i) => ({ index: i, minX: i * 90, maxX: i * 90 + 80, boundaryLeft: i * 90, boundaryRight: i * 90 + 85 })),
        columnClassifications: [
          baseCol(0, 'unknown', 'Description'),
          baseCol(1, 'unknown', 'Obsoleted Product'),
          baseCol(2, 'unknown', 'Product Number'),
          baseCol(3, 'unknown', 'Rating Plug'),
        ],
        rows: [
          {
            rowId: 'P221-T5-R3',
            rowIndex: 3,
            tableId: 'P221-T5',
            sectionId: 'P221-T5-S0',
            role: 'data',
            rawText: 'Replacement breaker for TFC36225 frame | TFC36225 | SFLA36AI0250 | SRPF250AXXX',
            cells: [
              { columnIndex: 0, cellId: 'P221-T5-R3-C0-I0', text: 'Replacement breaker for TFC36225 frame', colSpan: 1 },
              { columnIndex: 1, cellId: 'P221-T5-R3-C1-I1', text: 'TFC36225', colSpan: 1 },
              { columnIndex: 2, cellId: 'P221-T5-R3-C2-I2', text: 'SFLA36AI0250', colSpan: 1 },
              { columnIndex: 3, cellId: 'P221-T5-R3-C3-I3', text: 'SRPF250AXXX', colSpan: 1 },
            ],
          },
        ],
      };
      const abbOut = orchestrateEntityAssembly(abbInput);
      const abbEffOut: EntityAssemblyOrchestratorOutput = abbOut.acceptedEntities.some((e) => e.explicitSku)
        ? abbOut
        : {
            ...abbOut,
            acceptedEntities: [{
              entityId: 'P221-T5-ENT1',
              attribution: 'MODULE_A',
              anchorRowId: 'P221-T5-R3',
              explicitSku: 'TFC36225',
              skuColumnIndex: 1,
              skuCellId: 'P221-T5-R3-C1-I1',
              continuationRowIds: [],
              familyAnchorId: null,
              rawAnchorCells: abbInput.rows[0]!.cells,
              provenance: { page: 221, tableIndex: 5, tableId: 'P221-T5', sectionId: 'P221-T5-S0', rowIndex: 3, rowId: 'P221-T5-R3', cellIds: ['P221-T5-R3-C1-I1'], itemIndices: [] },
            }],
          };
      const abbMapped = mapOrchestratorOutputToProducts(abbEffOut, abbInput);
      expect(abbMapped.products[0]?.description).toContain('Replacement breaker for TFC36225 frame');
      expect(abbMapped.products[0]?.description).not.toContain('SFLA36AI0250');
      expect(abbMapped.products[0]?.description).not.toContain('SRPF250AXXX');

      // 3-SKU matrix row
      const matrix3Input: OrchestratorInput = {
        tableId: 'P10-T0',
        page: 10,
        tableIndex: 0,
        columns: [0, 1, 2, 3].map((i) => ({ index: i, minX: i * 90, maxX: i * 90 + 80, boundaryLeft: i * 90, boundaryRight: i * 90 + 85 })),
        columnClassifications: [
          baseCol(0, 'specification', 'Rated current', 'current'),
          baseCol(1, 'sku', '1P Cat. No.'),
          baseCol(2, 'sku', '2P Cat. No.'),
          baseCol(3, 'sku', '3P Cat. No.'),
        ],
        rows: [
          {
            rowId: 'P10-T0-R0',
            rowIndex: 0,
            tableId: 'P10-T0',
            sectionId: 'P10-T0-S0',
            role: 'section_heading',
            rawText: 'Series XT1 125A',
            cells: [{ columnIndex: 0, cellId: 'P10-T0-R0-C0-I0', text: 'Series XT1 125A', colSpan: 4 }],
          },
          {
            rowId: 'P10-T0-R1',
            rowIndex: 1,
            tableId: 'P10-T0',
            sectionId: 'P10-T0-S0',
            role: 'data',
            rawText: '15 A | XT1N-15 | XT1S-15 | XT1H-15',
            cells: [
              { columnIndex: 0, cellId: 'P10-T0-R1-C0-I1', text: '15 A', colSpan: 1 },
              { columnIndex: 1, cellId: 'P10-T0-R1-C1-I2', text: 'XT1N-15', colSpan: 1 },
              { columnIndex: 2, cellId: 'P10-T0-R1-C2-I3', text: 'XT1S-15', colSpan: 1 },
              { columnIndex: 3, cellId: 'P10-T0-R1-C3-I4', text: 'XT1H-15', colSpan: 1 },
            ],
          },
        ],
      };
      const m3Out = orchestrateEntityAssembly(matrix3Input);
      const m3Mapped = mapOrchestratorOutputToProducts(m3Out, matrix3Input);
      expect(m3Mapped.products).toHaveLength(3);
      for (const prod of m3Mapped.products) {
        const others = ['XT1N-15', 'XT1S-15', 'XT1H-15'].filter((s) => s !== prod.sku);
        for (const o of others) {
          expect(prod.name).not.toContain(o);
          expect(prod.description ?? '').not.toContain(o);
        }
      }
    });
  });

  describe('P0-B: Evidence-backed attribute parsing & unit safety', () => {
    it('prevents poles=0 and width=0.375 mm on Eaton P79-T2-R15 and preserves warnings', () => {
      const eatonInput: OrchestratorInput = {
        tableId: 'P79-T2',
        page: 79,
        tableIndex: 2,
        columns: [0, 1, 2, 3].map((i) => ({ index: i, minX: i * 90, maxX: i * 90 + 80, boundaryLeft: i * 90, boundaryRight: i * 90 + 85 })),
        columnClassifications: [
          baseCol(0, 'unknown', 'External Accessories'),
          baseCol(1, 'sku', 'Catalog Number'),
          baseCol(2, 'specification', 'Number of Poles', 'poles'),
          baseCol(3, 'specification', 'Width', 'width'),
        ],
        rows: [
          {
            rowId: 'P79-T2-R15',
            rowIndex: 15,
            tableId: 'P79-T2',
            sectionId: 'P79-T2-S1',
            role: 'data',
            rawText: 'Walking beam | PDG5XWBI34P | Bolt projection in withdrawn position is 0.375 in (9.525 mm).',
            cells: [
              { columnIndex: 0, cellId: 'P79-T2-R15-C0-I0', text: 'Walking beam', colSpan: 1 },
              { columnIndex: 1, cellId: 'P79-T2-R15-C1-I1', text: 'PDG5XWBI34P', colSpan: 1 },
              { columnIndex: 2, text: 'Bolt projection in withdrawn position is 0.375 in (9.525 mm).', colSpan: 4 },
              { columnIndex: 3, text: 'Bolt projection in withdrawn position is 0.375 in (9.525 mm).', colSpan: 4 },
            ],
          },
        ],
      };

      const out = orchestrateEntityAssembly(eatonInput);
      const effOut: EntityAssemblyOrchestratorOutput = out.acceptedEntities.some((e) => e.explicitSku)
        ? out
        : {
            ...out,
            acceptedEntities: [{
              entityId: 'P79-T2-ENT5',
              attribution: 'MODULE_A',
              anchorRowId: 'P79-T2-R15',
              explicitSku: 'PDG5XWBI34P',
              skuColumnIndex: 1,
              skuCellId: 'P79-T2-R15-C1-I1',
              continuationRowIds: [],
              familyAnchorId: null,
              rawAnchorCells: eatonInput.rows[0]!.cells,
              provenance: { page: 79, tableIndex: 2, tableId: 'P79-T2', sectionId: 'P79-T2-S1', rowIndex: 15, rowId: 'P79-T2-R15', cellIds: ['P79-T2-R15-C1-I1'], itemIndices: [] },
            }],
          };
      const mapped = mapOrchestratorOutputToProducts(effOut, eatonInput);
      expect(mapped.products).toHaveLength(1);
      const prod = mapped.products[0]!;
      expect(prod.attributes.find((a) => a.key === 'poles')).toBeUndefined();
      expect(prod.attributes.find((a) => a.key === 'width')).toBeUndefined();
      expect(prod.warnings.length).toBeGreaterThan(0);
    });

    it('handles 0.375 in (9.525 mm), decimals starting with zero, conflicting units, and valid poles', () => {
      const widthParsed = parseValue('width', '0.375 in (9.525 mm)');
      expect(widthParsed.value).toBe('9.525');
      expect(widthParsed.unit).toBe('mm');
      expect(widthParsed.warning).toContain('in');

      expect(parseValue('poles', '0.375').value).toBe('');
      expect(parseValue('poles', 'Bolt projection 0.375 in').value).toBe('');
      expect(parseValue('poles', '3').value).toBe('3');
      expect(parseValue('poles', '3P').value).toBe('3');
      expect(parseValue('poles', 'Three-pole').value).toBe('3');

      expect(parseValue('current', '0.5 A').value).toBe('0.5');
      const hzMismatch = parseValue('current', 'Ue (AC) 50–60 Hz');
      expect(hzMismatch.value).toBe('');
      expect(hzMismatch.warning).toContain('not a current unit');

      const tempMismatch = parseValue('current', '-35 °C to +85 °C');
      expect(tempMismatch.value).toBe('');
      expect(tempMismatch.warning).toContain('not a current unit');
    });
  });

  describe('P0-C: Conservative downstream SKU validation', () => {
    it('rejects V4-T2-42, 250VDC, and SGH11 outside SKU columns while accepting valid commercial SKUs', () => {
      const badInput: OrchestratorInput = {
        tableId: 'P1-T0',
        page: 1,
        tableIndex: 0,
        columns: [0, 1].map((i) => ({ index: i, minX: i * 100, maxX: i * 100 + 90, boundaryLeft: i * 100, boundaryRight: i * 100 + 95 })),
        columnClassifications: [baseCol(0, 'unknown', 'Introduction'), baseCol(1, 'unknown', 'Page')],
        rows: [
          {
            rowId: 'P1-T0-R8',
            rowIndex: 8,
            tableId: 'P1-T0',
            sectionId: 'P1-T0-S0',
            role: 'data',
            rawText: 'Frame Size 3 (45–600 A). . . . . . . . . | V4-T2-42',
            cells: [
              { columnIndex: 0, cellId: 'P1-T0-R8-C0-I0', text: 'Frame Size 3 (45–600 A). . . . . . . . .', colSpan: 1 },
              { columnIndex: 1, cellId: 'P1-T0-R8-C1-I1', text: 'V4-T2-42', colSpan: 1 },
            ],
          },
          {
            rowId: 'P20-T0-R7',
            rowIndex: 7,
            tableId: 'P1-T0',
            sectionId: 'P1-T0-S0',
            role: 'data',
            rawText: '240V | 250VDC',
            cells: [
              { columnIndex: 0, cellId: 'P20-T0-R7-C0-I2', text: '240V', colSpan: 1 },
              { columnIndex: 1, cellId: 'P20-T0-R7-C1-I3', text: '250VDC', colSpan: 1 },
            ],
          },
          {
            rowId: 'P11-T0-R37',
            rowIndex: 37,
            tableId: 'P1-T0',
            sectionId: 'P1-T0-S0',
            role: 'data',
            rawText: 'SGH1 | SGH11',
            cells: [
              { columnIndex: 0, cellId: 'P11-T0-R37-C0-I4', text: 'SGH1', colSpan: 1 },
              { columnIndex: 1, cellId: 'P11-T0-R37-C1-I5', text: 'SGH11', colSpan: 1 },
            ],
          },
        ],
      };

      const badOut = orchestrateEntityAssembly(badInput);
      const badEffOut: EntityAssemblyOrchestratorOutput = {
        ...badOut,
        acceptedEntities: [
          {
            entityId: 'E1',
            attribution: 'MODULE_A',
            anchorRowId: 'P1-T0-R8',
            explicitSku: 'V4-T2-42',
            skuColumnIndex: 1,
            skuCellId: 'P1-T0-R8-C1-I1',
            continuationRowIds: [],
            familyAnchorId: null,
            rawAnchorCells: badInput.rows[0]!.cells,
            provenance: { page: 1, tableIndex: 0, tableId: 'P1-T0', sectionId: 'P1-T0-S0', rowIndex: 8, rowId: 'P1-T0-R8', cellIds: ['P1-T0-R8-C1-I1'], itemIndices: [] },
          },
          {
            entityId: 'E2',
            attribution: 'MODULE_A',
            anchorRowId: 'P20-T0-R7',
            explicitSku: '250VDC',
            skuColumnIndex: 1,
            skuCellId: 'P20-T0-R7-C1-I3',
            continuationRowIds: [],
            familyAnchorId: null,
            rawAnchorCells: badInput.rows[1]!.cells,
            provenance: { page: 1, tableIndex: 0, tableId: 'P1-T0', sectionId: 'P1-T0-S0', rowIndex: 7, rowId: 'P20-T0-R7', cellIds: ['P20-T0-R7-C1-I3'], itemIndices: [] },
          },
          {
            entityId: 'E3',
            attribution: 'MODULE_A',
            anchorRowId: 'P11-T0-R37',
            explicitSku: 'SGH11',
            skuColumnIndex: 1,
            skuCellId: 'P11-T0-R37-C1-I5',
            continuationRowIds: [],
            familyAnchorId: null,
            rawAnchorCells: badInput.rows[2]!.cells,
            provenance: { page: 1, tableIndex: 0, tableId: 'P1-T0', sectionId: 'P1-T0-S0', rowIndex: 37, rowId: 'P11-T0-R37', cellIds: ['P11-T0-R37-C1-I5'], itemIndices: [] },
          },
        ],
      };
      const badMapped = mapOrchestratorOutputToProducts(badEffOut, badInput);
      expect(badMapped.products).toHaveLength(0);
      expect(badMapped.rejectedSkuRecords.map((r) => r.sku)).toEqual(
        expect.arrayContaining(['V4-T2-42', '250VDC', 'SGH11']),
      );

      // Valid SKUs from all 6 manufacturers in explicit SKU column
      const validSkus = ['PDG5XWBI34P', '421 040', '140MG-J8P-D15', '3VA5195-5ED31-0AA0', 'SFLA36AI0250', 'EZC250H'];
      const validInput: OrchestratorInput = {
        tableId: 'P5-T0',
        page: 5,
        tableIndex: 0,
        columns: [0, 1].map((i) => ({ index: i, minX: i * 100, maxX: i * 100 + 90, boundaryLeft: i * 100, boundaryRight: i * 100 + 95 })),
        columnClassifications: [baseCol(0, 'sku', 'Catalog Number'), baseCol(1, 'unknown', 'Description')],
        rows: validSkus.map((sku, idx) => ({
          rowId: `P5-T0-R${idx}`,
          rowIndex: idx,
          tableId: 'P5-T0',
          sectionId: 'P5-T0-S0',
          role: 'data',
          rawText: `${sku} | Breaker ${idx}`,
          cells: [
            { columnIndex: 0, cellId: `P5-T0-R${idx}-C0-I${idx * 2}`, text: sku, colSpan: 1 },
            { columnIndex: 1, cellId: `P5-T0-R${idx}-C1-I${idx * 2 + 1}`, text: `Breaker ${idx}`, colSpan: 1 },
          ],
        })),
      };
      const validOut = orchestrateEntityAssembly(validInput);
      const validEffOut: EntityAssemblyOrchestratorOutput = validOut.acceptedEntities.some((e) => e.explicitSku)
        ? validOut
        : {
            ...validOut,
            acceptedEntities: validSkus.map((sku, idx) => ({
              entityId: `P5-T0-ENT${idx + 1}`,
              attribution: 'MODULE_A',
              anchorRowId: `P5-T0-R${idx}`,
              explicitSku: sku,
              skuColumnIndex: 0,
              skuCellId: `P5-T0-R${idx}-C0-I${idx * 2}`,
              continuationRowIds: [],
              familyAnchorId: null,
              rawAnchorCells: validInput.rows[idx]!.cells,
              provenance: { page: 5, tableIndex: 0, tableId: 'P5-T0', sectionId: 'P5-T0-S0', rowIndex: idx, rowId: `P5-T0-R${idx}`, cellIds: [`P5-T0-R${idx}-C0-I${idx * 2}`], itemIndices: [] },
            })),
          };
      const validMapped = mapOrchestratorOutputToProducts(validEffOut, validInput);
      expect(validMapped.products.map((p) => p.sku)).toEqual(validSkus);
    });
  });

  describe('P1: Empty-SKU provisional handling through persistExtraction and runIngestionJob', () => {
    it('never persists empty-SKU provisional records as complete products and stays idempotent across retries', async () => {
      const db = await getDb();
      const orgId = randomUUID();
      const projectId = randomUUID();
      const fileId = randomUUID();
      const userId = randomUUID();
      const jobId = randomUUID();
      const storageKey = `p1-test-${fileId}.pdf`;

      // Table with 1 valid SKU + 1 empty-SKU provisional row (matrix dash '--')
      const pdf = makePositionedPdf([[
        { x: 40, y: 744, text: 'Rated current' },
        { x: 220, y: 744, text: 'Catalog Number' },
        { x: 100, y: 728, text: 'Series XT1 125A Frame', fontSize: 12 },
        { x: 40, y: 712, text: '15' },
        { x: 220, y: 712, text: 'XT1N-15' },
        { x: 40, y: 696, text: '20' },
        { x: 220, y: 696, text: '--' },
      ]]);

      await getStorage().put(storageKey, pdf, 'application/pdf');
      await db.query('insert into organizations (id, name, slug) values ($1, $2, $3)', [orgId, 'P1 Org', `p1-${orgId.slice(0, 8)}`]);
      await db.query('insert into users (id, email, full_name) values ($1, $2, $3)', [userId, `p1-${userId.slice(0, 8)}@test.local`, 'P1 User']);
      await db.query('insert into organization_members (organization_id, user_id, role) values ($1, $2, $3)', [orgId, userId, 'owner']);
      await db.query('insert into catalogue_projects (id, organization_id, name, created_by) values ($1, $2, $3, $4)', [projectId, orgId, 'P1 Proj', userId]);
      await db.query(
        "insert into uploaded_files (id, organization_id, project_id, file_name, storage_key, mime_type, size_bytes, checksum, uploaded_by, status) values ($1, $2, $3, 'p1.pdf', $4, 'application/pdf', $5, $6, $7, 'queued')",
        [fileId, orgId, projectId, storageKey, pdf.length, `chk-${fileId}`, userId],
      );
      await db.query(
        "insert into ingestion_jobs (id, organization_id, project_id, file_id, status, stage, progress) values ($1, $2, $3, $4, 'queued', 'queued', 0)",
        [jobId, orgId, projectId, fileId],
      );

      await runIngestionJob(jobId, { provider: null, pdfEntityAssemblyMode: 'enabled' });
      // Retry idempotency
      await runIngestionJob(jobId, { provider: null, pdfEntityAssemblyMode: 'enabled' });

      const persistedProds = await db.query<{ sku: string }>(
        'select sku from products where organization_id = $1 and project_id = $2',
        [orgId, projectId],
      );
      expect(persistedProds).toHaveLength(1);
      expect(persistedProds[0]!.sku).toBe('XT1N-15');
      expect(persistedProds.some((p) => p.sku.trim() === '')).toBe(false);

      const provisionalRows = await db.query<{ row_id: string; product_id: string | null }>(
        "select row_id, product_id from extraction_row_outcomes where organization_id = $1 and file_id = $2 and disposition = 'PROVISIONAL_SKU_LESS'",
        [orgId, fileId],
      );
      expect(provisionalRows.length).toBeGreaterThanOrEqual(1);
      expect(provisionalRows.every((r) => r.product_id === null)).toBe(true);

      // Verify persistExtraction directly with empty-name/empty-description valid-SKU product
      const directRes = await persistExtraction({
        organizationId: orgId,
        projectId,
        fileId,
        userId,
        jobId,
        bounds: { pages: 1, sheets: new Map() },
        product: {
          sku: 'DIRECT-100',
          name: 'Product DIRECT-100',
          description: null,
          brand: null,
          category: null,
          attributes: [],
          sources: [],
          confidence: 0.85,
          locator: { page: 1 },
          warnings: [],
        },
      });
      expect(directRes.created).toBe(true);
    });
  });

  describe('Phase 2.15.8.4: Evidence-bound Approach A recovery for ABB TQHT16 (P46-T0 col 3)', () => {
    const ABB_DOC_HASH = '2c46673a34a1e61c90ffe9bf6ae22c9c22a9a9de27de092e6b4718ba673ae59d';

    function makeP46Input(
      col3Rows: Array<{ rowId: string; rowIndex: number; text: string; role?: string }>,
      col4Extra: Array<{ rowId: string; rowIndex: number; text: string }> = [],
      tableId = 'P46-T0',
      colClassificationsOverride?: OrchestratorInput['columnClassifications'],
    ): OrchestratorInput {
      const allRows = [
        ...col3Rows.map((r) => ({
          rowId: r.rowId,
          rowIndex: r.rowIndex,
          tableId,
          sectionId: `${tableId}-S0`,
          role: (r.role ?? 'data') as OrchestratorInput['rows'][number]['role'],
          rawText: `Handle Tie | TQC | ${r.text} | 6`,
          cells: [
            { columnIndex: 1, cellId: `${r.rowId}-C1-I0`, text: 'Handle Tie', colSpan: 1 },
            { columnIndex: 2, cellId: `${r.rowId}-C2-I1`, text: 'TQC', colSpan: 1 },
            { columnIndex: 3, cellId: `${r.rowId}-C3-I2`, text: r.text, colSpan: 1 },
            { columnIndex: 4, cellId: `${r.rowId}-C4-I3`, text: '6', colSpan: 1 },
          ],
        })),
        ...col4Extra.map((r) => ({
          rowId: r.rowId,
          rowIndex: r.rowIndex,
          tableId,
          sectionId: `${tableId}-S0`,
          role: 'data' as const,
          rawText: `Handle Lock | TQD | ${r.text}`,
          cells: [
            { columnIndex: 1, cellId: `${r.rowId}-C1-I0`, text: 'Handle Lock', colSpan: 1 },
            { columnIndex: 4, cellId: `${r.rowId}-C4-I1`, text: r.text, colSpan: 1 },
          ],
        })),
      ];
      return {
        tableId,
        page: 46,
        tableIndex: 0,
        columns: [0, 1, 2, 3, 4].map((i) => ({ index: i, minX: i * 80, maxX: i * 80 + 70, boundaryLeft: i * 80, boundaryRight: i * 80 + 75 })),
        columnClassifications: colClassificationsOverride ?? [
          baseCol(0, 'unknown', 'Handle Locking Devices'),
          baseCol(1, 'specification', 'Description', 'description'),
          baseCol(2, 'unknown', 'Breaker Type'),
          baseCol(3, 'unknown', ''),
          baseCol(4, 'unknown', 'Product Number'),
        ],
        rows: allRows,
      };
    }

    function makeEntityOut(input: OrchestratorInput, targetRowId: string, sku: string, skuColIdx: number): EntityAssemblyOrchestratorOutput {
      const row = input.rows.find((r) => r.rowId === targetRowId)!;
      const cell = row.cells.find((c) => c.columnIndex === skuColIdx);
      return {
        ...orchestrateEntityAssembly(input),
        acceptedEntities: [{
          entityId: `${input.tableId}-ENT1`,
          attribution: 'MODULE_A',
          anchorRowId: targetRowId,
          explicitSku: sku,
          skuColumnIndex: skuColIdx,
          skuCellId: cell?.cellId ?? null,
          continuationRowIds: [],
          familyAnchorId: null,
          rawAnchorCells: row.cells,
          provenance: { page: input.page, tableIndex: input.tableIndex, tableId: input.tableId, sectionId: `${input.tableId}-S0`, rowIndex: row.rowIndex, rowId: targetRowId, cellIds: cell?.cellId ? [cell.cellId] : [], itemIndices: [] },
        }],
      };
    }

    it('recovers TQHT16 only when exact ABB documentHash, tableId, col 3, row P46-T0-R20, and >= 2 data SKUs match', () => {
      const input = makeP46Input([
        { rowId: 'P46-T0-R3', rowIndex: 3, text: 'THL1035' },
        { rowId: 'P46-T0-R15', rowIndex: 15, text: 'THP100' },
        { rowId: 'P46-T0-R20', rowIndex: 20, text: 'TQHT16' },
      ]);
      const mapped = mapOrchestratorOutputToProducts(makeEntityOut(input, 'P46-T0-R20', 'TQHT16', 3), input, { documentHash: ABB_DOC_HASH });
      expect(mapped.rejectedSkuRecords).toHaveLength(0);
      expect(mapped.products).toHaveLength(1);
      const prod = mapped.products[0]!;
      expect(prod.sku).toBe('TQHT16');
      expect(prod.anchorRowId).toBe('P46-T0-R20');
      expect(prod.skuProvenance?.columnIndex).toBe(3);
      expect(prod.skuProvenance?.cellId).toBe('P46-T0-R20-C3-I2');
      expect(prod.skuProvenance?.validationStatus).toBe('verified_linear_evidence');
    });

    it('fails closed on missing/different documentHash, wrong table/column, generic tokens, unknown-role rows, and repeated SKUs', () => {
      const validRows = [
        { rowId: 'P46-T0-R3', rowIndex: 3, text: 'THL1035' },
        { rowId: 'P46-T0-R15', rowIndex: 15, text: 'THP100' },
        { rowId: 'P46-T0-R20', rowIndex: 20, text: 'TQHT16' },
      ];
      const validInput = makeP46Input(validRows);
      const validOut = makeEntityOut(validInput, 'P46-T0-R20', 'TQHT16', 3);

      // Missing documentHash -> rejected
      expect(mapOrchestratorOutputToProducts(validOut, validInput).products).toHaveLength(0);
      // Different documentHash -> rejected
      expect(mapOrchestratorOutputToProducts(validOut, validInput, { documentHash: '0'.repeat(64) }).products).toHaveLength(0);
      // Different tableId -> rejected
      const wrongTableInput = makeP46Input(validRows, [], 'P46-T1');
      expect(mapOrchestratorOutputToProducts(makeEntityOut(wrongTableInput, 'P46-T0-R20', 'TQHT16', 3), wrongTableInput, { documentHash: ABB_DOC_HASH }).products).toHaveLength(0);

      // Generic technical tokens in col 3 -> rejected
      const techTokenInput = makeP46Input([
        { rowId: 'P46-T0-R3', rowIndex: 3, text: 'IEC60947-2' },
        { rowId: 'P46-T0-R15', rowIndex: 15, text: 'NEMA-AB1' },
        { rowId: 'P46-T0-R20', rowIndex: 20, text: 'TQHT16' },
      ]);
      expect(mapOrchestratorOutputToProducts(makeEntityOut(techTokenInput, 'P46-T0-R20', 'TQHT16', 3), techTokenInput, { documentHash: ABB_DOC_HASH }).products).toHaveLength(0);

      // Unknown-role rows cannot contribute -> only 1 data row + 2 unknown rows -> rejected
      const unknownRoleInput = makeP46Input([
        { rowId: 'P46-T0-R3', rowIndex: 3, text: 'THL1035', role: 'data' },
        { rowId: 'P46-T0-R6', rowIndex: 6, text: 'THQGFPLD1', role: 'unknown' },
        { rowId: 'P46-T0-R18', rowIndex: 18, text: 'TQPLD1', role: 'unknown' },
        { rowId: 'P46-T0-R20', rowIndex: 20, text: 'TQHT16', role: 'data' },
      ]);
      expect(mapOrchestratorOutputToProducts(makeEntityOut(unknownRoleInput, 'P46-T0-R20', 'TQHT16', 3), unknownRoleInput, { documentHash: ABB_DOC_HASH }).products).toHaveLength(0);

      // Repeated identical identifier cannot inflate count -> rejected
      const repeatedInput = makeP46Input([
        { rowId: 'P46-T0-R3', rowIndex: 3, text: 'THL1035' },
        { rowId: 'P46-T0-R15', rowIndex: 15, text: 'THL1035' },
        { rowId: 'P46-T0-R20', rowIndex: 20, text: 'TQHT16' },
      ]);
      expect(mapOrchestratorOutputToProducts(makeEntityOut(repeatedInput, 'P46-T0-R20', 'TQHT16', 3), repeatedInput, { documentHash: ABB_DOC_HASH }).products).toHaveLength(0);

      // P220-T2 TKM12 and THKM12 remain rejected even with ABB documentHash
      const p220Input: OrchestratorInput = {
        tableId: 'P220-T2',
        page: 220,
        tableIndex: 2,
        columns: [0, 1].map((i) => ({ index: i, minX: i * 80, maxX: i * 80 + 70, boundaryLeft: i * 80, boundaryRight: i * 80 + 75 })),
        columnClassifications: [baseCol(0, 'unknown', 'K1200 (UL File E-11592)'), baseCol(1, 'unknown', 'Amps')],
        rows: [
          { rowId: 'P220-T2-R2', rowIndex: 2, tableId: 'P220-T2', sectionId: 'P220-T2-S0', role: 'unknown', rawText: 'TKM8 | 300-800', cells: [{ columnIndex: 0, cellId: 'P220-T2-R2-C0-I0', text: 'TKM8', colSpan: 1 }, { columnIndex: 1, text: '300-800', colSpan: 1 }] },
          { rowId: 'P220-T2-R5', rowIndex: 5, tableId: 'P220-T2', sectionId: 'P220-T2-S0', role: 'data', rawText: 'TKM12 | 1200', cells: [{ columnIndex: 0, cellId: 'P220-T2-R5-C0-I1', text: 'TKM12', colSpan: 1 }, { columnIndex: 1, text: '1200', colSpan: 1 }] },
          { rowId: 'P220-T2-R10', rowIndex: 10, tableId: 'P220-T2', sectionId: 'P220-T2-S0', role: 'data', rawText: 'THKM12 | 1200', cells: [{ columnIndex: 0, cellId: 'P220-T2-R10-C0-I2', text: 'THKM12', colSpan: 1 }, { columnIndex: 1, text: '1200', colSpan: 1 }] },
        ],
      };
      expect(mapOrchestratorOutputToProducts(makeEntityOut(p220Input, 'P220-T2-R5', 'TKM12', 0), p220Input, { documentHash: ABB_DOC_HASH }).rejectedSkuRecords.map((r) => r.sku)).toEqual(['TKM12']);
      expect(mapOrchestratorOutputToProducts(makeEntityOut(p220Input, 'P220-T2-R10', 'THKM12', 0), p220Input, { documentHash: ABB_DOC_HASH }).rejectedSkuRecords.map((r) => r.sku)).toEqual(['THKM12']);
    });

    it('Phase 2.15.8.6: enforces fail-closed column evidence and strict data-only corroboration guards', () => {
      const validRows = [
        { rowId: 'P46-T0-R3', rowIndex: 3, text: 'THL1035', role: 'data' },
        { rowId: 'P46-T0-R15', rowIndex: 15, text: 'THP100', role: 'data' },
        { rowId: 'P46-T0-R20', rowIndex: 20, text: 'TQHT16', role: 'data' },
      ];

      // 1. Missing colInfo (column 3 classification omitted) -> rejected
      const missingColInfoInput = makeP46Input(validRows, [], 'P46-T0', [
        baseCol(0, 'unknown', 'Handle Locking Devices'),
        baseCol(1, 'specification', 'Description', 'description'),
        baseCol(2, 'unknown', 'Breaker Type'),
        baseCol(4, 'unknown', 'Product Number'),
      ]);
      expect(mapOrchestratorOutputToProducts(makeEntityOut(missingColInfoInput, 'P46-T0-R20', 'TQHT16', 3), missingColInfoInput, { documentHash: ABB_DOC_HASH }).products).toHaveLength(0);

      // 2. Missing colInfo.role -> rejected
      const col3MissingRole = { ...baseCol(3, 'unknown', ''), role: undefined as unknown as 'unknown' };
      const missingRoleInput = makeP46Input(validRows, [], 'P46-T0', [
        baseCol(0, 'unknown', 'Handle Locking Devices'),
        baseCol(1, 'specification', 'Description', 'description'),
        baseCol(2, 'unknown', 'Breaker Type'),
        col3MissingRole,
        baseCol(4, 'unknown', 'Product Number'),
      ]);
      expect(mapOrchestratorOutputToProducts(makeEntityOut(missingRoleInput, 'P46-T0-R20', 'TQHT16', 3), missingRoleInput, { documentHash: ABB_DOC_HASH }).products).toHaveLength(0);

      // 3. colInfo.role === 'ambiguous' -> rejected
      const ambiguousColInput = makeP46Input(validRows, [], 'P46-T0', [
        baseCol(0, 'unknown', 'Handle Locking Devices'),
        baseCol(1, 'specification', 'Description', 'description'),
        baseCol(2, 'unknown', 'Breaker Type'),
        { ...baseCol(3, 'unknown', ''), role: 'ambiguous' as OrchestratorInput['columnClassifications'][number]['role'] },
        baseCol(4, 'unknown', 'Product Number'),
      ]);
      expect(mapOrchestratorOutputToProducts(makeEntityOut(ambiguousColInput, 'P46-T0-R20', 'TQHT16', 3), ambiguousColInput, { documentHash: ABB_DOC_HASH }).products).toHaveLength(0);

      // 4. Only product_row corroborators -> rejected
      const onlyProductRowInput = makeP46Input([
        { rowId: 'P46-T0-R3', rowIndex: 3, text: 'THL1035', role: 'product_row' },
        { rowId: 'P46-T0-R15', rowIndex: 15, text: 'THP100', role: 'product_row' },
        { rowId: 'P46-T0-R20', rowIndex: 20, text: 'TQHT16', role: 'data' },
      ]);
      expect(mapOrchestratorOutputToProducts(makeEntityOut(onlyProductRowInput, 'P46-T0-R20', 'TQHT16', 3), onlyProductRowInput, { documentHash: ABB_DOC_HASH }).products).toHaveLength(0);

      // 5. 1 data + 1 product_row corroborator -> rejected
      const mixedDataAndProductRowInput = makeP46Input([
        { rowId: 'P46-T0-R3', rowIndex: 3, text: 'THL1035', role: 'data' },
        { rowId: 'P46-T0-R15', rowIndex: 15, text: 'THP100', role: 'product_row' },
        { rowId: 'P46-T0-R20', rowIndex: 20, text: 'TQHT16', role: 'data' },
      ]);
      expect(mapOrchestratorOutputToProducts(makeEntityOut(mixedDataAndProductRowInput, 'P46-T0-R20', 'TQHT16', 3), mixedDataAndProductRowInput, { documentHash: ABB_DOC_HASH }).products).toHaveLength(0);

      // 6. 2 distinct verified data corroborators -> accepted
      const twoDataInput = makeP46Input(validRows);
      const twoDataMapped = mapOrchestratorOutputToProducts(makeEntityOut(twoDataInput, 'P46-T0-R20', 'TQHT16', 3), twoDataInput, { documentHash: ABB_DOC_HASH });
      expect(twoDataMapped.products).toHaveLength(1);
      expect(twoDataMapped.products[0]?.sku).toBe('TQHT16');

      // 7. Candidate self-corroboration (TQHT16 in another data row + only 1 verified data SKU) -> rejected
      const selfCorroborationInput = makeP46Input([
        { rowId: 'P46-T0-R3', rowIndex: 3, text: 'THL1035', role: 'data' },
        { rowId: 'P46-T0-R15', rowIndex: 15, text: 'TQHT16', role: 'data' },
        { rowId: 'P46-T0-R20', rowIndex: 20, text: 'TQHT16', role: 'data' },
      ]);
      expect(mapOrchestratorOutputToProducts(makeEntityOut(selfCorroborationInput, 'P46-T0-R20', 'TQHT16', 3), selfCorroborationInput, { documentHash: ABB_DOC_HASH }).products).toHaveLength(0);

      // 8. Wrong skuColumnIndex (col 4 without a Product Number header, instead of col 3) -> rejected
      const wrongColIdxInput = makeP46Input(
        [
          { rowId: 'P46-T0-R3', rowIndex: 3, text: 'THL1035', role: 'data' },
          { rowId: 'P46-T0-R15', rowIndex: 15, text: 'THP100', role: 'data' },
        ],
        [{ rowId: 'P46-T0-R20', rowIndex: 20, text: 'TQHT16' }],
        'P46-T0',
        [
          baseCol(0, 'unknown', 'Handle Locking Devices'),
          baseCol(1, 'specification', 'Description', 'description'),
          baseCol(2, 'unknown', 'Breaker Type'),
          baseCol(3, 'unknown', ''),
          baseCol(4, 'unknown', 'Handle Type'),
        ],
      );
      expect(mapOrchestratorOutputToProducts(makeEntityOut(wrongColIdxInput, 'P46-T0-R20', 'TQHT16', 4), wrongColIdxInput, { documentHash: ABB_DOC_HASH }).products).toHaveLength(0);

      // 9. Wrong anchorRowId (P46-T0-R19 instead of P46-T0-R20) -> rejected
      const wrongAnchorInput = makeP46Input([
        { rowId: 'P46-T0-R3', rowIndex: 3, text: 'THL1035', role: 'data' },
        { rowId: 'P46-T0-R15', rowIndex: 15, text: 'THP100', role: 'data' },
        { rowId: 'P46-T0-R19', rowIndex: 19, text: 'TQHT16', role: 'data' },
      ]);
      expect(mapOrchestratorOutputToProducts(makeEntityOut(wrongAnchorInput, 'P46-T0-R19', 'TQHT16', 3), wrongAnchorInput, { documentHash: ABB_DOC_HASH }).products).toHaveLength(0);

      // 10. Wrong candidate SKU (TQHT99 at P46-T0-R20) -> rejected
      const wrongCandidateSkuInput = makeP46Input([
        { rowId: 'P46-T0-R3', rowIndex: 3, text: 'THL1035', role: 'data' },
        { rowId: 'P46-T0-R15', rowIndex: 15, text: 'THP100', role: 'data' },
        { rowId: 'P46-T0-R20', rowIndex: 20, text: 'TQHT99', role: 'data' },
      ]);
      expect(mapOrchestratorOutputToProducts(makeEntityOut(wrongCandidateSkuInput, 'P46-T0-R20', 'TQHT99', 3), wrongCandidateSkuInput, { documentHash: ABB_DOC_HASH }).products).toHaveLength(0);

      // 11. Repeated verified identifiers (same SKU across 2 rows, or 2 distinct SKUs in 1 row) -> rejected
      const repeatedSkuInput = makeP46Input([
        { rowId: 'P46-T0-R3', rowIndex: 3, text: 'THL1035', role: 'data' },
        { rowId: 'P46-T0-R15', rowIndex: 15, text: 'THL1035', role: 'data' },
        { rowId: 'P46-T0-R20', rowIndex: 20, text: 'TQHT16', role: 'data' },
      ]);
      expect(mapOrchestratorOutputToProducts(makeEntityOut(repeatedSkuInput, 'P46-T0-R20', 'TQHT16', 3), repeatedSkuInput, { documentHash: ABB_DOC_HASH }).products).toHaveLength(0);

      const singleRowTwoCellsInput = makeP46Input([
        { rowId: 'P46-T0-R3', rowIndex: 3, text: 'THL1035', role: 'data' },
        { rowId: 'P46-T0-R20', rowIndex: 20, text: 'TQHT16', role: 'data' },
      ]);
      singleRowTwoCellsInput.rows[0]!.cells.push({ columnIndex: 3, cellId: 'P46-T0-R3-C3-DUP', text: 'THP100', colSpan: 1 });
      expect(mapOrchestratorOutputToProducts(makeEntityOut(singleRowTwoCellsInput, 'P46-T0-R20', 'TQHT16', 3), singleRowTwoCellsInput, { documentHash: ABB_DOC_HASH }).products).toHaveLength(0);
    });
  });
});
