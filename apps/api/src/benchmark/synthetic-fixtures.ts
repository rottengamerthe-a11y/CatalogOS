import { sha256Hex } from './evaluator.js';
import {
  DATASET_VERSION,
  EVALUATOR_VERSION,
  type BenchmarkFixtureSpec,
  type BenchmarkManifest,
  type PdfTextRun,
} from './types.js';

function escapePdfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Deterministic, dependency-free %PDF-1.4 generator using Helvetica Type1 font
 * and exact (x, y) text-run coordinates matching pdfjs-dist geometry extraction.
 */
export function buildDeterministicPdf(pages: PdfTextRun[][]): Buffer {
  const fontObject = 3 + pages.length * 2;
  const objects: string[] = new Array(fontObject).fill('');
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pages.map((_, idx) => `${3 + idx * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`;

  pages.forEach((runs, idx) => {
    const pageObj = 3 + idx * 2;
    const contentObj = pageObj + 1;
    objects[pageObj - 1] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontObject} 0 R >> >> /Contents ${contentObj} 0 R >>`;
    const content = runs
      .map((r) => `BT /F1 ${r.fontSize ?? 10} Tf ${r.x} ${r.y} Td (${escapePdfText(r.text)}) Tj ET`)
      .join('\n');
    objects[contentObj - 1] = `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`;
  });
  objects[fontObject - 1] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';

  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

export const SYNTHETIC_FIXTURES: BenchmarkFixtureSpec[] = [
  {
    id: 'syn-01-conventional-alphanumeric',
    title: 'Conventional Product Table (Alphanumeric SKUs)',
    fileName: 'syn-01-conventional-alphanumeric.pdf',
    category: 'conventional_alphanumeric',
    synthetic: true,
    source: 'Authored in-repo synthetic fixture (Phase 3.59)',
    generationMethod: 'Deterministic %PDF-1.4 positioned text runs',
    isZeroProductNegativeControl: false,
    expectedNegativeControls: [],
    pages: [
      [
        { x: 50, y: 740, text: 'ApexLine Moulded Case Breakers', fontSize: 13 },
        { x: 50, y: 700, text: 'SKU' },
        { x: 160, y: 700, text: 'Description' },
        { x: 340, y: 700, text: 'Current' },
        { x: 420, y: 700, text: 'Voltage' },
        { x: 500, y: 700, text: 'Poles' },
        { x: 50, y: 675, text: 'AX-100-3P' },
        { x: 160, y: 675, text: 'ApexLine 100A 3-pole breaker' },
        { x: 340, y: 675, text: '100 A' },
        { x: 420, y: 675, text: '400 V' },
        { x: 500, y: 675, text: '3P' },
        { x: 50, y: 650, text: 'AX-160-4P' },
        { x: 160, y: 650, text: 'ApexLine 160A 4-pole breaker' },
        { x: 340, y: 650, text: '160 A' },
        { x: 420, y: 650, text: '400 V' },
        { x: 500, y: 650, text: '4P' },
      ],
    ],
    expectedProducts: [
      {
        id: 'gt-syn01-1',
        fixtureId: 'syn-01-conventional-alphanumeric',
        page: 1,
        expectedSku: 'AX-100-3P',
        expectedFamily: 'ApexLine Moulded Case Breakers',
        expectedAttributes: [
          { key: 'current', value: '100', unit: 'A' },
          { key: 'voltage', value: '400', unit: 'V' },
          { key: 'poles', value: '3P', unit: null },
        ],
      },
      {
        id: 'gt-syn01-2',
        fixtureId: 'syn-01-conventional-alphanumeric',
        page: 1,
        expectedSku: 'AX-160-4P',
        expectedFamily: 'ApexLine Moulded Case Breakers',
        expectedAttributes: [
          { key: 'current', value: '160', unit: 'A' },
          { key: 'voltage', value: '400', unit: 'V' },
          { key: 'poles', value: '4P', unit: null },
        ],
      },
    ],
  },
  {
    id: 'syn-02-numeric-spaced-sku',
    title: 'Numeric Spaced SKU Table',
    fileName: 'syn-02-numeric-spaced-sku.pdf',
    category: 'numeric_sku',
    synthetic: true,
    source: 'Authored in-repo synthetic fixture (Phase 3.59)',
    generationMethod: 'Deterministic %PDF-1.4 positioned text runs',
    isZeroProductNegativeControl: false,
    expectedNegativeControls: [],
    pages: [
      [
        { x: 50, y: 740, text: 'SwitchLine DIN Isolators', fontSize: 13 },
        { x: 50, y: 700, text: 'Cat.Nos' },
        { x: 160, y: 700, text: 'Description' },
        { x: 350, y: 700, text: 'Current' },
        { x: 440, y: 700, text: 'Breaking capacity' },
        { x: 50, y: 675, text: '810 101' },
        { x: 160, y: 675, text: 'SwitchLine 63A isolator' },
        { x: 350, y: 675, text: '63 A' },
        { x: 440, y: 675, text: '16 kA' },
        { x: 50, y: 650, text: '810 102' },
        { x: 160, y: 650, text: 'SwitchLine 125A isolator' },
        { x: 350, y: 650, text: '125 A' },
        { x: 440, y: 650, text: '25 kA' },
      ],
    ],
    expectedProducts: [
      {
        id: 'gt-syn02-1',
        fixtureId: 'syn-02-numeric-spaced-sku',
        page: 1,
        expectedSku: '810 101',
        expectedFamily: 'SwitchLine DIN Isolators',
        expectedAttributes: [
          { key: 'current', value: '63', unit: 'A' },
          { key: 'breaking_capacity', value: '16', unit: 'kA' },
        ],
      },
      {
        id: 'gt-syn02-2',
        fixtureId: 'syn-02-numeric-spaced-sku',
        page: 1,
        expectedSku: '810 102',
        expectedFamily: 'SwitchLine DIN Isolators',
        expectedAttributes: [
          { key: 'current', value: '125', unit: 'A' },
          { key: 'breaking_capacity', value: '25', unit: 'kA' },
        ],
      },
    ],
  },
  {
    id: 'syn-03-continuation-no-family',
    title: 'Multi-Page Continuation Table Without Repeated Family Heading',
    fileName: 'syn-03-continuation-no-family.pdf',
    category: 'continuation_no_family',
    synthetic: true,
    source: 'Authored in-repo synthetic fixture (Phase 3.59)',
    generationMethod: 'Deterministic %PDF-1.4 positioned text runs',
    isZeroProductNegativeControl: false,
    expectedNegativeControls: [],
    pages: [
      [
        { x: 50, y: 740, text: 'ApexCompact Series MCCB', fontSize: 13 },
        { x: 50, y: 700, text: 'Catalog No' },
        { x: 180, y: 700, text: 'Description' },
        { x: 380, y: 700, text: 'Current' },
        { x: 50, y: 675, text: 'AXC-125' },
        { x: 180, y: 675, text: 'ApexCompact 125A breaker' },
        { x: 380, y: 675, text: '125 A' },
      ],
      [
        { x: 50, y: 700, text: 'Catalog No' },
        { x: 180, y: 700, text: 'Description' },
        { x: 380, y: 700, text: 'Current' },
        { x: 50, y: 675, text: 'AXC-250' },
        { x: 180, y: 675, text: 'ApexCompact 250A breaker' },
        { x: 380, y: 675, text: '250 A' },
      ],
    ],
    expectedProducts: [
      {
        id: 'gt-syn03-1',
        fixtureId: 'syn-03-continuation-no-family',
        page: 1,
        expectedSku: 'AXC-125',
        expectedFamily: 'ApexCompact Series MCCB',
        expectedAttributes: [{ key: 'current', value: '125', unit: 'A' }],
      },
      {
        id: 'gt-syn03-2',
        fixtureId: 'syn-03-continuation-no-family',
        page: 2,
        expectedSku: 'AXC-250',
        expectedFamily: 'ApexCompact Series MCCB',
        expectedAttributes: [{ key: 'current', value: '250', unit: 'A' }],
        notes: 'Continuation page without repeated family heading',
      },
    ],
  },
  {
    id: 'syn-04-multi-table-single-page',
    title: 'Multiple Tables on One Page with Separate Family Headings',
    fileName: 'syn-04-multi-table-single-page.pdf',
    category: 'multi_table_single_page',
    synthetic: true,
    source: 'Authored in-repo synthetic fixture (Phase 3.59)',
    generationMethod: 'Deterministic %PDF-1.4 positioned text runs',
    isZeroProductNegativeControl: false,
    expectedNegativeControls: [],
    pages: [
      [
        { x: 50, y: 740, text: 'CompactLine Miniature Breakers', fontSize: 13 },
        { x: 50, y: 710, text: 'SKU' },
        { x: 170, y: 710, text: 'Description' },
        { x: 360, y: 710, text: 'Current' },
        { x: 50, y: 685, text: 'CLB-16' },
        { x: 170, y: 685, text: 'CompactLine 16A MCB' },
        { x: 360, y: 685, text: '16 A' },
        { x: 50, y: 580, text: 'PowerLine Rotary Isolators', fontSize: 13 },
        { x: 50, y: 550, text: 'SKU' },
        { x: 170, y: 550, text: 'Description' },
        { x: 360, y: 550, text: 'Current' },
        { x: 50, y: 525, text: 'PLR-40' },
        { x: 170, y: 525, text: 'PowerLine 40A isolator' },
        { x: 360, y: 525, text: '40 A' },
      ],
    ],
    expectedProducts: [
      {
        id: 'gt-syn04-1',
        fixtureId: 'syn-04-multi-table-single-page',
        page: 1,
        expectedSku: 'CLB-16',
        expectedFamily: 'CompactLine Miniature Breakers',
        expectedAttributes: [{ key: 'current', value: '16', unit: 'A' }],
      },
      {
        id: 'gt-syn04-2',
        fixtureId: 'syn-04-multi-table-single-page',
        page: 1,
        expectedSku: 'PLR-40',
        expectedFamily: 'PowerLine Rotary Isolators',
        expectedAttributes: [{ key: 'current', value: '40', unit: 'A' }],
      },
    ],
  },
  {
    id: 'syn-05-motor-coordination-ref',
    title: 'Motor-Coordination Reference Table (Negative Control)',
    fileName: 'syn-05-motor-coordination-ref.pdf',
    category: 'reference_table_negative_control',
    synthetic: true,
    source: 'Authored in-repo synthetic fixture (Phase 3.59)',
    generationMethod: 'Deterministic %PDF-1.4 positioned text runs',
    isZeroProductNegativeControl: true,
    expectedNegativeControls: [
      { page: 1, token: 'EZC100N3015', reason: 'Motor-coordination reference cell, not a standalone SKU' },
      { page: 1, token: 'LC1D09', reason: 'Contactor reference cell in coordination table' },
    ],
    pages: [
      [
        { x: 50, y: 740, text: 'Type 2 Motor Coordination Selection Guide (400V AC)', fontSize: 13 },
        { x: 50, y: 700, text: 'Motor kW' },
        { x: 140, y: 700, text: 'Motor FLC' },
        { x: 240, y: 700, text: 'Circuit breaker' },
        { x: 370, y: 700, text: 'Contactor' },
        { x: 470, y: 700, text: 'Thermal overload relay' },
        { x: 50, y: 675, text: '4 kW' },
        { x: 140, y: 675, text: '8.5 A' },
        { x: 240, y: 675, text: 'EZC100N3015' },
        { x: 370, y: 675, text: 'LC1D09' },
        { x: 470, y: 675, text: 'LRD14' },
        { x: 50, y: 650, text: '7.5 kW' },
        { x: 140, y: 650, text: '15.2 A' },
        { x: 240, y: 650, text: 'EZC100N3025' },
        { x: 370, y: 650, text: 'LC1D18' },
        { x: 470, y: 650, text: 'LRD21' },
      ],
    ],
    expectedProducts: [],
  },
  {
    id: 'syn-06-spec-only-negative-control',
    title: 'Technical Specifications Only (Zero-Product Negative Control)',
    fileName: 'syn-06-spec-only-negative-control.pdf',
    category: 'spec_only_negative_control',
    synthetic: true,
    source: 'Authored in-repo synthetic fixture (Phase 3.59)',
    generationMethod: 'Deterministic %PDF-1.4 positioned text runs',
    isZeroProductNegativeControl: true,
    expectedNegativeControls: [],
    pages: [
      [
        { x: 50, y: 740, text: 'General Technical Standards & Compliance', fontSize: 13 },
        { x: 50, y: 700, text: 'Parameter' },
        { x: 260, y: 700, text: 'Value' },
        { x: 50, y: 675, text: 'Rated operational voltage Ue' },
        { x: 260, y: 675, text: '400 V AC' },
        { x: 50, y: 650, text: 'Rated frequency' },
        { x: 260, y: 650, text: '50 Hz' },
        { x: 50, y: 625, text: 'Reference standard' },
        { x: 260, y: 625, text: 'IEC 60947-2' },
      ],
    ],
    expectedProducts: [],
  },
  {
    id: 'syn-07-varied-attribute-terminology',
    title: 'Varied Attribute Header Terminology and Units',
    fileName: 'syn-07-varied-attribute-terminology.pdf',
    category: 'varied_attribute_terminology',
    synthetic: true,
    source: 'Authored in-repo synthetic fixture (Phase 3.59)',
    generationMethod: 'Deterministic %PDF-1.4 positioned text runs',
    isZeroProductNegativeControl: false,
    expectedNegativeControls: [],
    pages: [
      [
        { x: 50, y: 740, text: 'GridGuard Industrial Breakers', fontSize: 13 },
        { x: 50, y: 700, text: 'Cat. No.' },
        { x: 160, y: 700, text: 'Product name' },
        { x: 320, y: 700, text: 'Nominal Current' },
        { x: 430, y: 700, text: 'Short-Circuit Rating' },
        { x: 50, y: 675, text: 'GG-250-3P' },
        { x: 160, y: 675, text: 'GridGuard 250A 3P' },
        { x: 320, y: 675, text: '250 A' },
        { x: 430, y: 675, text: '36 kA' },
      ],
    ],
    expectedProducts: [
      {
        id: 'gt-syn07-1',
        fixtureId: 'syn-07-varied-attribute-terminology',
        page: 1,
        expectedSku: 'GG-250-3P',
        expectedFamily: 'GridGuard Industrial Breakers',
        expectedAttributes: [
          { key: 'current', value: '250', unit: 'A' },
          { key: 'breaking_capacity', value: '36', unit: 'kA' },
        ],
      },
    ],
  },
];

export function buildSyntheticDatasetBundle(): {
  manifest: BenchmarkManifest;
  fixtures: BenchmarkFixtureSpec[];
  pdfBuffers: Map<string, Buffer>;
} {
  const pdfBuffers = new Map<string, Buffer>();
  const manifestFixtures = SYNTHETIC_FIXTURES.map((fixture) => {
    const buf = buildDeterministicPdf(fixture.pages);
    pdfBuffers.set(fixture.id, buf);
    return {
      id: fixture.id,
      title: fixture.title,
      fileName: fixture.fileName,
      category: fixture.category,
      synthetic: true as const,
      source: fixture.source,
      generationMethod: fixture.generationMethod,
      sha256: sha256Hex(buf),
      expectedProductCount: fixture.expectedProducts.length,
      expectedNegativeControlCount: fixture.expectedNegativeControls.length,
      isZeroProductNegativeControl: fixture.isZeroProductNegativeControl,
    };
  });

  const manifest: BenchmarkManifest = {
    datasetVersion: DATASET_VERSION,
    evaluatorVersion: EVALUATOR_VERSION,
    syntheticOnly: true,
    fixtures: manifestFixtures,
    realWorldDatasets: [
      {
        id: 'historical-4mfr-pilot-v2.35.1',
        description: 'Historical 4-manufacturer pilot benchmark (Legrand, Rockwell, Schneider; 336 GT SKUs)',
        status: 'NOT AVAILABLE',
        reason:
          'Historical ground-truth CSV and proprietary manufacturer PDFs are not redistributed in version control.',
      },
    ],
  };

  return {
    manifest,
    fixtures: SYNTHETIC_FIXTURES,
    pdfBuffers,
  };
}
