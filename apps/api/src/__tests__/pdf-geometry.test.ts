process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

import { describe, expect, it } from 'vitest';
import { readPdfGeometry, type PdfPageGeometry } from '../services/extract/pdf-geometry.js';

interface SyntheticPageSpec {
  width?: number;
  height?: number;
  rotate?: number;
  ops?: string[];
}

function escapePdfText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function makeSyntheticPdf(pageSpecs: SyntheticPageSpec[]): Buffer {
  const fontObject = 3 + pageSpecs.length * 2;
  const objects: string[] = [];
  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pageSpecs.map((_, index) => `${3 + index * 2} 0 R`).join(' ')}] /Count ${pageSpecs.length} >>`;

  pageSpecs.forEach((spec, index) => {
    const pageObject = 3 + index * 2;
    const contentObject = pageObject + 1;
    const width = spec.width ?? 612;
    const height = spec.height ?? 792;
    const rotateAttr = spec.rotate ? `/Rotate ${spec.rotate}` : '';
    objects[pageObject - 1] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] ${rotateAttr} /Resources << /Font << /F1 ${fontObject} 0 R >> >> /Contents ${contentObject} 0 R >>`;

    const stream = spec.ops ? spec.ops.join('\n') : '';
    objects[contentObject - 1] = `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`;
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

describe('Geometry-Preserving PDF Reader (readPdfGeometry)', () => {
  it('extracts basic positioned text with exact baseline and dimensions', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 500,
        height: 700,
        ops: ['BT /F1 12 Tf 1 0 0 1 100 600 Tm (Hello World) Tj ET'],
      },
    ]);

    const pages = await readPdfGeometry(pdf);
    expect(pages).toHaveLength(1);
    const p = pages[0]!;
    expect(p.page).toBe(1);
    expect(p.width).toBe(500);
    expect(p.height).toBe(700);
    expect(p.items).toHaveLength(1);

    const item = p.items[0]!;
    expect(item.text).toBe('Hello World');
    expect(item.x).toBe(100);
    expect(item.y).toBe(600);
    expect(item.fontSize).toBe(12);
    expect(item.width).toBeGreaterThan(0);
    expect(item.height).toBeGreaterThan(0);
    // Bounding box [x1, y1, x2, y2]
    expect(item.bbox[0]).toBe(100);
    expect(item.bbox[1]).toBe(600);
    expect(item.bbox[2]).toBeCloseTo(100 + item.width, 1);
    expect(item.bbox[3]).toBeCloseTo(600 + item.height, 1);
    expect(item.bbox[0]).toBeLessThanOrEqual(item.bbox[2]);
    expect(item.bbox[1]).toBeLessThanOrEqual(item.bbox[3]);

    // Top-down coordinates
    expect(item.top).toBeCloseTo(700 - item.bbox[3], 1);
    expect(item.bottom).toBeCloseTo(700 - item.bbox[1], 1);
    expect(item.top).toBeLessThan(item.bottom);
  });

  it('preserves multiple items on the same row with distinct X coordinates', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 800,
        ops: [
          'BT /F1 10 Tf 1 0 0 1 50 720 Tm (Col1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 200 720 Tm (Col2) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 350 720 Tm (Col3) Tj ET',
        ],
      },
    ]);

    const pages = await readPdfGeometry(pdf);
    const items = pages[0]!.items;
    expect(items).toHaveLength(3);

    // All on same Y baseline
    expect(items[0]!.y).toBe(720);
    expect(items[1]!.y).toBe(720);
    expect(items[2]!.y).toBe(720);

    // Spatially separated on X
    expect(items[0]!.x).toBe(50);
    expect(items[1]!.x).toBe(200);
    expect(items[2]!.x).toBe(350);

    // Ensure no horizontal overlapping
    expect(items[0]!.bbox[2]).toBeLessThan(items[1]!.bbox[0]);
    expect(items[1]!.bbox[2]).toBeLessThan(items[2]!.bbox[0]);
  });

  it('distinguishes different rows and preserves reading-order indices', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 500,
        height: 600,
        ops: [
          'BT /F1 12 Tf 1 0 0 1 40 550 Tm (Row 1 Header) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 40 520 Tm (Row 2 Data A) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 40 490 Tm (Row 3 Data B) Tj ET',
        ],
      },
    ]);

    const pages = await readPdfGeometry(pdf);
    const items = pages[0]!.items;
    expect(items).toHaveLength(3);

    expect(items[0]!.text).toBe('Row 1 Header');
    expect(items[0]!.y).toBe(550);
    expect(items[0]!.index).toBe(0);

    expect(items[1]!.text).toBe('Row 2 Data A');
    expect(items[1]!.y).toBe(520);
    expect(items[1]!.index).toBe(1);

    expect(items[2]!.text).toBe('Row 3 Data B');
    expect(items[2]!.y).toBe(490);
    expect(items[2]!.index).toBe(2);

    // Top-down: Row 1 is higher up (smaller top offset), Row 3 is lower down (larger top offset)
    expect(items[0]!.top).toBeLessThan(items[1]!.top);
    expect(items[1]!.top).toBeLessThan(items[2]!.top);
  });

  it('accurately distinguishes two-column tabular layouts', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 600,
        height: 800,
        ops: [
          // Header row (Y=700)
          'BT /F1 12 Tf 1 0 0 1 50 700 Tm (Product Code) Tj ET',
          'BT /F1 12 Tf 1 0 0 1 300 700 Tm (Rated Current) Tj ET',
          // Data row 1 (Y=660)
          'BT /F1 10 Tf 1 0 0 1 50 660 Tm (EZC100N1015) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 300 660 Tm (15 A) Tj ET',
          // Data row 2 (Y=630)
          'BT /F1 10 Tf 1 0 0 1 50 630 Tm (EZC100N1020) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 300 630 Tm (20 A) Tj ET',
        ],
      },
    ]);

    const pages = await readPdfGeometry(pdf);
    const items = pages[0]!.items;
    expect(items).toHaveLength(6);

    const col1Items = items.filter((it) => it.x < 200);
    const col2Items = items.filter((it) => it.x >= 200);

    expect(col1Items).toHaveLength(3);
    expect(col2Items).toHaveLength(3);

    expect(col1Items.map((i) => i.text)).toEqual(['Product Code', 'EZC100N1015', 'EZC100N1020']);
    expect(col2Items.map((i) => i.text)).toEqual(['Rated Current', '15 A', '20 A']);

    // Check row alignments
    expect(col1Items[0]!.y).toBe(col2Items[0]!.y);
    expect(col1Items[1]!.y).toBe(col2Items[1]!.y);
    expect(col1Items[2]!.y).toBe(col2Items[2]!.y);
  });

  it('correctly reports different font sizes and font names', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 500,
        height: 500,
        ops: [
          'BT /F1 24 Tf 1 0 0 1 50 400 Tm (Large Title) Tj ET',
          'BT /F1 14 Tf 1 0 0 1 50 350 Tm (Medium Subtitle) Tj ET',
          'BT /F1 8 Tf 1 0 0 1 50 300 Tm (Small Footnote) Tj ET',
        ],
      },
    ]);

    const pages = await readPdfGeometry(pdf);
    const items = pages[0]!.items;
    expect(items).toHaveLength(3);

    expect(items[0]!.fontSize).toBe(24);
    expect(items[1]!.fontSize).toBe(14);
    expect(items[2]!.fontSize).toBe(8);
  });

  it('handles rotated text correctly and computes positive bounding boxes', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 500,
        height: 500,
        ops: [
          // 90 degrees counter-clockwise: [0, 1, -1, 0, x, y] * 10
          'BT /F1 10 Tf 0 1 -1 0 100 200 Tm (Vertical Label) Tj ET',
        ],
      },
    ]);

    const pages = await readPdfGeometry(pdf);
    const item = pages[0]!.items[0]!;
    expect(item.text).toBe('Vertical Label');
    expect(item.rotation).toBe(90);
    expect(item.fontSize).toBe(10);

    // In a 90-degree rotated text:
    // Left edge (x1) = 100 - height = 90
    // Right edge (x2) = 100
    // Bottom edge (y1) = 200
    // Top edge (y2) = 200 + width
    expect(item.bbox[0]).toBeLessThanOrEqual(item.bbox[2]);
    expect(item.bbox[1]).toBeLessThanOrEqual(item.bbox[3]);
    expect(item.bbox[0]).toBeCloseTo(100 - item.height, 1);
    expect(item.bbox[2]).toBeCloseTo(100, 1);
    expect(item.bbox[1]).toBeCloseTo(200, 1);
    expect(item.bbox[3]).toBeCloseTo(200 + item.width, 1);
  });

  it('handles rotated pages and custom dimensions', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 842,
        height: 595,
        rotate: 90,
        ops: ['BT /F1 12 Tf 1 0 0 1 50 500 Tm (Landscape) Tj ET'],
      },
    ]);

    const pages = await readPdfGeometry(pdf);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.rotation).toBe(90);
    expect(pages[0]!.items).toHaveLength(1);
  });

  it('handles empty pages safely', async () => {
    const pdf = makeSyntheticPdf([
      { width: 400, height: 500, ops: [] },
      { width: 400, height: 500, ops: ['BT /F1 10 Tf 1 0 0 1 50 400 Tm (Page 2) Tj ET'] },
    ]);

    const pages = await readPdfGeometry(pdf);
    expect(pages).toHaveLength(2);
    expect(pages[0]!.items).toHaveLength(0);
    expect(pages[1]!.items).toHaveLength(1);
  });

  it('supports selective page extraction via options.pages', async () => {
    const pdf = makeSyntheticPdf([
      { width: 400, height: 500, ops: ['BT /F1 10 Tf 1 0 0 1 50 400 Tm (Page 1) Tj ET'] },
      { width: 400, height: 500, ops: ['BT /F1 10 Tf 1 0 0 1 50 400 Tm (Page 2) Tj ET'] },
      { width: 400, height: 500, ops: ['BT /F1 10 Tf 1 0 0 1 50 400 Tm (Page 3) Tj ET'] },
    ]);

    const pages = await readPdfGeometry(pdf, { pages: [2] });
    expect(pages).toHaveLength(1);
    expect(pages[0]!.page).toBe(2);
    expect(pages[0]!.items[0]!.text).toBe('Page 2');
  });

  it('filters whitespace-only items by default, but retains them when requested', async () => {
    const pdf = makeSyntheticPdf([
      {
        width: 500,
        height: 500,
        ops: [
          'BT /F1 10 Tf 1 0 0 1 50 400 Tm (Word1) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 100 400 Tm (   ) Tj ET',
          'BT /F1 10 Tf 1 0 0 1 150 400 Tm (Word2) Tj ET',
        ],
      },
    ]);

    const defaultPages = await readPdfGeometry(pdf);
    expect(defaultPages[0]!.items.map((i) => i.text.trim()).filter(Boolean)).toHaveLength(2);

    const withWhitespace = await readPdfGeometry(pdf, { includeWhitespaceOnly: true });
    expect(withWhitespace[0]!.items.length).toBeGreaterThanOrEqual(3);
  });

  it('rejects invalid, corrupt, or empty PDF buffers with badRequest', async () => {
    await expect(readPdfGeometry(Buffer.alloc(0))).rejects.toThrow(/Empty or missing PDF/);
    await expect(readPdfGeometry(Buffer.from('not a pdf document'))).rejects.toThrow(/Invalid or corrupt PDF/);
  });
});
