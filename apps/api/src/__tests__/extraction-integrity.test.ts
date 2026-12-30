// Must set DATABASE_URL = '' before any module loads env.ts so tests run on isolated local PGlite
// without modifying .env or connecting to the remote database.
process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

import { describe, expect, it } from 'vitest';
import { parseLabelValue, resolveLabel, extractFromPdfPages, isGenericHeading } from '../services/extract/pdf.js';
import { parseValue, resolveHeader } from '../services/extract/value.js';
import { isSufficientExtraction, extractFromBuffer } from '../services/extract/index.js';
import { persistExtraction } from '../services/ingestion.js';
import { getDb, migrate } from '../db/index.js';
import type { ModelProvider, LlmCompletionRequest, LlmCompletionResult } from '../providers/llm.js';
import type { ExtractedProduct } from '../services/extract/types.js';

function escapePdfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function makePdfPages(pages: string[][]): Buffer {
  const fontObject = 3 + pages.length * 2;
  const objects: string[] = [];
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pages.map((_, index) => `${3 + index * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  pages.forEach((lines, index) => {
    const pageObject = 3 + index * 2;
    const contentObject = pageObject + 1;
    objects[pageObject - 1] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObject} 0 R >> >> /Contents ${contentObject} 0 R >>`;
    const content = lines
      .map((line, lineIndex) => `BT /F1 10 Tf 40 ${760 - lineIndex * 16} Td (${escapePdfText(line)}) Tj ET`)
      .join('\n');
    objects[contentObject - 1] = `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`;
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

function makeFakeProvider(responseText: string): ModelProvider {
  return {
    name: 'fake-test-provider',
    model: 'fake-model',
    available: () => true,
    complete: async (_req: LlmCompletionRequest): Promise<LlmCompletionResult> => ({
      text: responseText,
      usage: {
        provider: 'fake-test-provider',
        model: 'fake-model',
        promptTokens: 10,
        completionTokens: 20,
        totalTokens: 30,
        requests: 1,
        retries: 0,
        latencyMs: 5,
      },
    }),
  };
}

describe('Batch 1: Extraction Integrity Regression Tests', () => {
  describe('1. Dangerous LABEL_VALUE and attribute parsing', () => {
    it('does not parse alphanumeric codes like "Current-limiting Curves B-2 1" as current = -2', () => {
      const parsed = parseLabelValue('Current-limiting Curves B-2 1');
      if (parsed) {
        const resolved = resolveLabel(parsed.label);
        if (resolved) {
          const attribute = parseValue(resolved.key, parsed.rawValue);
          expect(resolved.key === 'current' && Number(attribute.value) === -2).toBe(false);
        }
      }
      const direct = parseValue('current', 'Curves B-2 1');
      expect(Number(direct.value)).not.toBe(-2);
    });

    it('preserves negative temperature ranges (e.g. "-35 °C to -25 °C") and never yields positive 35', () => {
      const res1 = parseValue('operating_temperature', '-35 °C to -25 °C');
      expect(res1.value).toBe('-35');
      expect(res1.unit).toBe('°C');

      const res2 = parseValue('operating_temperature', '-40 to +85 °C');
      expect(res2.value).toBe('-40');
      expect(res2.unit).toBe('°C');

      const res3 = parseValue('operating_temperature', '-25 ... +70 °C');
      expect(res3.value).toBe('-25');
      expect(res3.unit).toBe('°C');
    });

    it('rejects sentences matching attribute aliases from becoming label-value pairs', () => {
      const longSentence = 'be put into service when the ambient temperature is between -35 °C and -25 °C.';
      const resolved = resolveHeader(longSentence);
      expect(resolved).toBeNull();
    });

    it('rejects non-numeric dimensions like "combination" or "combination mm"', () => {
      const res = parseValue('dimensions', 'combination mm');
      expect(res.value).toBe('');
      expect(res.confidence).toBe(0);

      const parsed = parseLabelValue('Dimensions - combination');
      if (parsed) {
        const resolved = resolveLabel(parsed.label);
        if (resolved) {
          const attr = parseValue(resolved.key, parsed.rawValue);
          expect(attr.value).toBe('');
        }
      }

      const valid = parseValue('dimensions', '120 x 80 x 50 mm');
      expect(valid.value).toBe('120 x 80 x 50');
      expect(valid.unit).toBe('mm');
    });

    it('parses colon-delimited and strict spaced dash-delimited key-values but not hyphenated words', () => {
      const colon = parseLabelValue('Rated voltage: 230 V');
      expect(colon).not.toBeNull();
      expect(colon!.label).toBe('Rated voltage');
      expect(colon!.rawValue).toBe('230 V');
      const colonResolved = resolveLabel(colon!.label);
      expect(colonResolved).not.toBeNull();
      expect(colonResolved!.key).toBe('voltage');

      const spacedDash = parseLabelValue('Rated voltage - 230 V');
      expect(spacedDash).not.toBeNull();
      expect(spacedDash!.label).toBe('Rated voltage');
      expect(spacedDash!.rawValue).toBe('230 V');

      const hyphenWord = parseLabelValue('Current-limiting');
      expect(hyphenWord).toBeNull();

      const numberRange = parseLabelValue('Operating voltage: 110-240 V');
      expect(numberRange).not.toBeNull();
      expect(numberRange!.label).toBe('Operating voltage');
      expect(numberRange!.rawValue).toBe('110-240 V');
    });
  });

  describe('2. Restrict product-name inference', () => {
    it('rejects generic headings from being treated as product names', () => {
      const genericHeadings = [
        'Installation Guide',
        'Installation Instructions',
        'Contents',
        'Table of Contents',
        'General Information',
        'Dimensions',
        'Presentation',
        'Selection Table',
        'Overview',
        'User Manual',
        'Operating Instructions',
        'Warranty Information',
      ];

      for (const heading of genericHeadings) {
        expect(isGenericHeading(heading)).toBe(true);
      }

      expect(isGenericHeading('EasyPact EZC100 Molded Case Circuit Breaker')).toBe(false);
      expect(isGenericHeading('Contactor LC1D09BD')).toBe(false);
    });

    it('does not extract products from pages containing only generic titles and notes', () => {
      const pages = [
        {
          page: 1,
          lines: [
            'Installation Guide',
            'Schneider Electric',
            'General Information',
            'Important notice: read carefully before installation.',
            'Current-limiting Curves B-2 1',
          ],
        },
      ];
      const result = extractFromPdfPages(pages);
      expect(result.products).toHaveLength(0);
    });
  });

  describe('3. Prevent unsafe SKU-less merging', () => {
    it('creates distinct product records for separate candidates with empty SKUs and identical names', async () => {
      const db = await getDb();
      await migrate(db);
      const runId = Math.floor(Math.random() * 10000000);
      const org = await db.one<{ id: string }>(
        `insert into organizations (name, slug)
         values ('Merge Test Org ${runId}', 'merge-test-${runId}')
         returning id`,
      );
      expect(org).not.toBeNull();

      const user = await db.one<{ id: string }>(
        `insert into users (email, full_name)
         values ('mergetest-${runId}@example.com', 'Test User')
         returning id`,
      );
      expect(user).not.toBeNull();

      await db.query(
        `insert into organization_members (organization_id, user_id, role)
         values ($1, $2, 'admin')`,
        [org!.id, user!.id],
      );

      const project = await db.one<{ id: string }>(
        `insert into catalogue_projects (organization_id, name)
         values ($1, 'Merge Test Project')
         returning id`,
        [org!.id],
      );
      expect(project).not.toBeNull();

      const file = await db.one<{ id: string }>(
        `insert into uploaded_files (organization_id, project_id, file_name, size_bytes, checksum, mime_type, storage_key, uploaded_by)
         values ($1, $2, 'catalog.pdf', 1024, 'checksum-123', 'application/pdf', 'catalog-key', $3)
         returning id`,
        [org!.id, project!.id, user!.id],
      );
      expect(file).not.toBeNull();

      const candidate1: ExtractedProduct = {
        sku: '',
        name: 'Installation Guide',
        description: 'First section extraction',
        brand: 'Acme',
        category: 'Guides',
        confidence: 0.4,
        locator: { page: 1 },
        warnings: [],
        attributes: [
          {
            key: 'voltage',
            label: 'Voltage',
            group: 'electrical',
            rawValue: '230 V',
            value: '230',
            unit: 'V',
            confidence: 0.8,
            dataType: 'number',
            locator: { page: 1 },
          },
        ],
        sources: [
          {
            key: 'voltage',
            label: 'Voltage',
            group: 'electrical',
            unit: 'V',
            dataType: 'number' as const,
            value: '230',
            rawValue: '230 V',
            sourceContext: 'Rated voltage: 230 V',
            confidence: 0.8,
            locator: { page: 1 },
            extractionMethod: 'deterministic' as const,
          },
        ],
      };

      const res1 = await persistExtraction({
        organizationId: org!.id,
        projectId: project!.id,
        fileId: file!.id,
        userId: user!.id,
        product: candidate1,
      });

      expect(res1.created).toBe(true);

      const candidate2: ExtractedProduct = {
        sku: '',
        name: 'Installation Guide',
        description: 'Second section extraction',
        brand: 'Acme',
        category: 'Guides',
        confidence: 0.4,
        locator: { page: 2 },
        warnings: [],
        attributes: [
          {
            key: 'current',
            label: 'Current',
            group: 'electrical',
            rawValue: '16 A',
            value: '16',
            unit: 'A',
            confidence: 0.8,
            dataType: 'number',
            locator: { page: 2 },
          },
        ],
        sources: [
          {
            key: 'current',
            label: 'Current',
            group: 'electrical',
            unit: 'A',
            dataType: 'number' as const,
            value: '16',
            rawValue: '16 A',
            sourceContext: 'Rated current: 16 A',
            confidence: 0.8,
            locator: { page: 2 },
            extractionMethod: 'deterministic' as const,
          },
        ],
      };

      const res2 = await persistExtraction({
        organizationId: org!.id,
        projectId: project!.id,
        fileId: file!.id,
        userId: user!.id,
        product: candidate2,
      });

      // Crucial assertion: Candidate 2 must be created as a separate record, NOT merged into Candidate 1
      expect(res2.created).toBe(true);
      expect(res2.productId).not.toBe(res1.productId);

      // Verify that candidate 1 did NOT acquire candidate 2's current attribute
      const p1Attributes = await db.query<{ key: string }>(
        `select key from product_attributes where product_id = $1`,
        [res1.productId],
      );
      expect(p1Attributes.map((a) => a.key)).toEqual(['voltage']);

      const p2Attributes = await db.query<{ key: string }>(
        `select key from product_attributes where product_id = $1`,
        [res2.productId],
      );
      expect(p2Attributes.map((a) => a.key)).toEqual(['current']);
    }, 30000);
  });

  describe('4. Extraction success and fallback gating', () => {
    it('evaluates extraction sufficiency correctly', () => {
      expect(isSufficientExtraction([])).toBe(false);

      // Candidate missing SKU with only 1 attribute or low confidence is insufficient
      const dubious: ExtractedProduct[] = [
        {
          sku: '',
          name: 'Installation Guide',
          description: null,
          brand: null,
          category: null,
          confidence: 0.38,
          locator: { page: 1 },
          warnings: [],
          sources: [],
          attributes: [{ key: 'operating_temperature', label: 'Operating temperature', group: 'other', rawValue: '35', value: '35', unit: '°C', confidence: 0.38, dataType: 'number', locator: { page: 1 } }],
        },
      ];
      expect(isSufficientExtraction(dubious)).toBe(false);

      // Candidate with valid SKU is sufficient
      const identified: ExtractedProduct[] = [
        {
          sku: 'EZC100H3050',
          name: 'Circuit Breaker EZC100H',
          description: null,
          brand: 'Schneider Electric',
          category: 'Circuit Breakers',
          confidence: 0.9,
          locator: { page: 1 },
          warnings: [],
          sources: [],
          attributes: [{ key: 'current', label: 'Current', group: 'electrical', rawValue: '50 A', value: '50', unit: 'A', confidence: 0.9, dataType: 'number', locator: { page: 1 } }],
        },
      ];
      expect(isSufficientExtraction(identified)).toBe(true);
    });

    it('returns recognized: false and honest warning when deterministic extraction fails and AI provider is local/unavailable', async () => {
      const pdfBuffer = makePdfPages([
        [
          'Installation Guide',
          'General Information',
          'Please read instructions before operating.',
        ],
      ]);

      const result = await extractFromBuffer(pdfBuffer, 'catalogue.pdf', true, { provider: null });
      expect(result.recognized).toBe(false);
      expect(result.aiUsed).toBe(false);
      expect(result.products).toHaveLength(0);
      expect(result.warnings.some((w) => w.includes('No product records were reliably'))).toBe(true);
    });

    it('invokes fallback when deterministic extraction yields insufficient candidates and provider is provided', async () => {
      const line1 = 'Overview and selection of circuit breaker range.';
      const line2 = 'The EasyPact EZC100F has rated current 15 A and order code EZC100F3015.';
      const pdfBuffer = makePdfPages([[line1, line2]]);

      const fakeLlmJson = JSON.stringify({
        products: [
          {
            sku: 'EZC100F3015',
            name: 'EasyPact EZC100F',
            page: 1,
            fields: [
              { key: 'sku', rawValue: 'EZC100F3015', quote: line2, page: 1 },
              { key: 'name', rawValue: 'EasyPact EZC100F', quote: line2, page: 1 },
              { key: 'current', rawValue: '15 A', quote: line2, page: 1 },
            ],
          },
        ],
      });

      const fakeProvider = makeFakeProvider(fakeLlmJson);
      const result = await extractFromBuffer(pdfBuffer, 'catalogue.pdf', true, { provider: fakeProvider });

      expect(result.aiUsed).toBe(true);
      expect(result.recognized).toBe(true);
      expect(result.products).toHaveLength(1);
      expect(result.products[0]!.sku).toBe('EZC100F3015');
    });

    it('succeeds deterministically when valid product datasheet is parsed', async () => {
      const pdfBuffer = makePdfPages([
        [
          'Industrial Contactor ACME-K12',
          'Order code: ACME-K12',
          'Rated voltage: 400 V',
          'Rated current: 25 A',
        ],
      ]);

      const result = await extractFromBuffer(pdfBuffer, 'datasheet.pdf', true, { provider: null });
      expect(result.recognized).toBe(true);
      expect(result.provider).toBe('deterministic');
      expect(result.aiUsed).toBe(false);
      expect(result.products.length).toBeGreaterThan(0);
      expect(result.products[0]!.sku).toBe('ACME-K12');
      expect(result.products[0]!.attributes.some((a) => a.key === 'voltage' && a.value === '400')).toBe(true);
      expect(result.products[0]!.attributes.some((a) => a.key === 'current' && a.value === '25')).toBe(true);
    });

    it('succeeds with spreadsheet / CSV extraction', async () => {
      const csvBuffer = Buffer.from('SKU,Name,Voltage\nSENS-01,Pressure Sensor,24 V\nSENS-02,Temp Sensor,24 V\n');
      const result = await extractFromBuffer(csvBuffer, 'sensors.csv', true);
      expect(result.recognized).toBe(true);
      expect(result.provider).toBe('deterministic');
      expect(result.products).toHaveLength(2);
      expect(result.products[0]!.sku).toBe('SENS-01');
      expect(result.products[1]!.sku).toBe('SENS-02');
    });
  });

  describe('Test Database Isolation & Hygiene Safeguards', () => {
    it('strictly isolates test database to embedded PGlite and ensures DATABASE_URL is null', async () => {
      const { env } = await import('../env.js');
      expect(env.databaseUrl).toBeNull();
      const db = await getDb();
      expect(db.dialect).toBe('pglite');
    });
  });
});
