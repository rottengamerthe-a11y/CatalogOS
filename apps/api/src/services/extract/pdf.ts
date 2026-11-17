import { ATTRIBUTE_BY_KEY, normaliseHeader, type AttributeDefinition } from '@catalogos/shared';
import { CORE_KEYS, type ExtractedField, type ExtractedProduct, type SheetData } from './types.js';
import { parseValue, resolveHeader } from './value.js';
import { detectHeader, extractFromSheet } from './spreadsheet.js';

export interface PdfPage {
  page: number;
  lines: string[];
}

/** Extracts text lines per page without relying on any AI provider. */
export async function readPdf(buffer: Buffer): Promise<PdfPage[]> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true,
  }).promise;

  const pages: PdfPage[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    const byLine = new Map<number, { x: number; text: string }[]>();
    for (const item of content.items) {
      if (!('str' in item) || !item.str.trim()) continue;
      const transform = item.transform as number[];
      const y = Math.round((transform[5] ?? 0) / 3) * 3;
      const x = transform[4] ?? 0;
      const list = byLine.get(y) ?? [];
      list.push({ x, text: item.str });
      byLine.set(y, list);
    }
    const lines = [...byLine.entries()]
      .sort((a, b) => b[0] - a[0])
      .map(([, parts]) =>
        parts
          .sort((a, b) => a.x - b.x)
          .map((p) => p.text)
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim(),
      )
      .filter(Boolean);
    pages.push({ page: p, lines });
    page.cleanup();
  }
  await doc.destroy();
  return pages;
}

const SKU_LINE =
  /^(?:order(?:\s*(?:no\.?|number|code))?|article(?:\s*(?:no\.?|number|code))?|part(?:\s*(?:no\.?|number))?|catalogue(?:\s*(?:no\.?|number|code))?|catalog(?:\s*(?:no\.?|number|code))?|type|item(?:\s*(?:no\.?|number|code))?|sku|mpn)\s*[:\-]\s*([A-Z0-9][A-Z0-9./_\-]{2,})$/i;

const LABEL_VALUE = /^([A-Za-z][A-Za-z0-9 .()/°²µ%&+\-]{1,60}?)\s*[:\-]\s*(.{1,220})$/;

function resolveLabel(label: string): { key: string; confidence: number } | null {
  const direct = resolveHeader(label);
  if (direct) return direct;
  const normalised = normaliseHeader(label);
  const stripped = normalised.replace(/\b(rated|nominal|max|min|typical|value|per|no)\b/g, '').trim();
  if (stripped && ATTRIBUTE_BY_KEY[stripped.replace(/ /g, '_')]) {
    return { key: stripped.replace(/ /g, '_'), confidence: 0.7 };
  }
  return resolveHeader(stripped);
}

/**
 * Deterministic datasheet parsing: recognises label/value pairs and one product per page.
 * Multi-product pages are flagged rather than guessed, so values are never invented.
 */
export function extractFromPdfPages(pages: PdfPage[]): {
  products: ExtractedProduct[];
  warnings: string[];
  sheets: string[];
  rowsSeen: number;
} {
  const products: ExtractedProduct[] = [];
  const warnings: string[] = [];
  const sheets: string[] = [];
  let rowsSeen = 0;

  for (const page of pages) {
    if (page.lines.length === 0) continue;
    rowsSeen += page.lines.length;
    const fields = new Map<string, ExtractedField>();
    const pageWarnings: string[] = [];
    const skus = new Set<string>();

    for (let i = 0; i < page.lines.length; i++) {
      const line = page.lines[i]!;
      const skuMatch = line.match(SKU_LINE);
      if (skuMatch) skus.add(skuMatch[1]!.trim());

      const kv = line.match(LABEL_VALUE);
      if (!kv) continue;
      const label = kv[1]!.trim();
      const rawValue = kv[2]!.trim();
      if (!rawValue || /^(yes|no)$/i.test(rawValue) === false && rawValue.length < 1) continue;
      const resolved = resolveLabel(label);
      if (!resolved) continue;
      const def = ATTRIBUTE_BY_KEY[resolved.key];
      if (!def || fields.has(def.key)) continue;
      const parsed = parseValue(def, rawValue);
      if (!parsed.value) continue;
      fields.set(def.key, {
        key: def.key,
        label: def.label,
        group: def.group,
        unit: parsed.unit,
        dataType: def.dataType,
        value: parsed.value,
        rawValue,
        confidence: Math.min(0.9, resolved.confidence * parsed.confidence),
        locator: { page: page.page },
        warning: parsed.warning,
      });
    }

    if (fields.size === 0) continue;
    if (skus.size > 1) {
      warnings.push(
        `Page ${page.page} contains ${skus.size} distinct part numbers. Automatic splitting of multi-product datasheet pages is not enabled; the page was skipped rather than merged.`,
      );
      continue;
    }

    const core = new Map([...fields.entries()].filter(([key]) => CORE_KEYS.has(key)));
    if (!core.has('name')) {
      const candidate = page.lines.find(
        (l) => l.length > 4 && l.length < 120 && !l.includes(':') && !SKU_LINE.test(l) && !/^\d+$/.test(l),
      );
      if (candidate) {
        core.set('name', {
          key: 'name',
          label: 'Product name',
          group: 'identification',
          unit: null,
          dataType: 'string',
          value: candidate,
          rawValue: candidate,
          confidence: 0.55,
          locator: { page: page.page },
          warning: 'Product name inferred from the page heading',
        });
      }
    }

    const sku = core.get('sku')?.value ?? [...skus][0] ?? '';
    const name = core.get('name')?.value ?? '';
    if (!sku && !name) continue;

    const attributes = [...fields.values()].filter((f) => !CORE_KEYS.has(f.key));
    for (const f of [...fields.values(), ...attributes]) {
      if (f.warning) pageWarnings.push(`${f.label} (page ${page.page}): ${f.warning}`);
    }
    const all = [...fields.values()];
    const confidence = all.reduce((s, f) => s + f.confidence, 0) / Math.max(all.length, 1);
    products.push({
      sku,
      name,
      description: core.get('description')?.value ?? null,
      brand: core.get('brand')?.value ?? null,
      category: core.get('category')?.value ?? null,
      attributes,
      sources: all,
      confidence: Math.round(confidence * 1000) / 1000,
      locator: { page: page.page },
      warnings: pageWarnings,
    });
    sheets.push(`page ${page.page}`);
  }

  return { products, warnings, sheets, rowsSeen };
}

/** PDFs that actually contain tabular catalogue data are handled by the sheet extractor. */
export function pagesAsSheets(pages: PdfPage[]): SheetData[] {
  return pages
    .map((p) => ({ name: `page ${p.page}`, rows: p.lines.map((line) => line.split(/\s{2,}|\t/)), sourceType: 'pdf' as const }))
    .filter((s) => s.rows.length > 2);
}

export function extractPdfTables(pages: PdfPage[]): {
  products: ExtractedProduct[];
  warnings: string[];
  sheets: string[];
  rowsSeen: number;
} {
  const all: ExtractedProduct[] = [];
  const warnings: string[] = [];
  const sheets: string[] = [];
  let rowsSeen = 0;
  for (const sheet of pagesAsSheets(pages)) {
    if (!detectHeader(sheet.rows)) continue;
    const res = extractFromSheet(sheet);
    all.push(...res.products);
    warnings.push(...res.warnings);
    sheets.push(...res.sheets);
    rowsSeen += res.rowsSeen;
  }
  return { products: all, warnings, sheets, rowsSeen };
}

export function definitionForKey(key: string): AttributeDefinition | undefined {
  return ATTRIBUTE_BY_KEY[key];
}
