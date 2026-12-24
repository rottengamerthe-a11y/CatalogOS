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

const COLON_LABEL_VALUE = /^([A-Za-z][A-Za-z0-9 /°²µ%&()_.-]{1,40}?)\s*:\s*(.{1,220})$/;
const DASH_LABEL_VALUE = /^([A-Za-z][A-Za-z0-9 /°²µ%&()_]{1,35}?)\s+[-–—]\s+(.{1,220})$/;

const GENERIC_HEADINGS =
  /^(?:installation(?:\s+(?:guide|instructions?|manual))?|user(?:\s+(?:guide|manual|instructions?))?|operating(?:\s+(?:instructions?|guide|conditions?|manual))?|instruction(?:\s+manual)?|instructions?|table\s+of\s+contents|contents|general(?:\s+(?:contents|information|characteristics|overview|description))?|presentation(?:\s+[ivx0-9]+)?|dimensions?(?:\s+and\s+weights?)?|overview|introduction|safety(?:\s+(?:clearances|instructions?|and\s+minimum\s+distances|information))?|technical\s+specifications?|specifications?|selection\s+table|tripping\s+curves|temperature\s+derating|catalogue\s+numbers?|catalog\s+numbers?|accessories(?:\s+overview)?|notes?|index|annex|appendix|warranty(?:\s+information)?|wiring\s+diagrams?|circuit\s+diagrams?|connections?|functions?\s+and\s+characteristics?)$/i;

export function isGenericHeading(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.length < 3 || trimmed.length > 120) return true;
  if (GENERIC_HEADINGS.test(trimmed)) return true;
  // Section bookmarks or diagram labels like B-1, A-2, DB127543, pure numbers, etc.
  if (/^[A-Z]-\d+$/i.test(trimmed) || /^[A-Z]{1,2}\d{4,8}$/i.test(trimmed) || /^\d+$/.test(trimmed)) return true;
  return false;
}

export function parseLabelValue(line: string): { label: string; rawValue: string; isExplicitColon: boolean } | null {
  // Case A: Prefer explicit colon-based labels
  const colonMatch = line.match(COLON_LABEL_VALUE);
  if (colonMatch) {
    const label = colonMatch[1]!.trim();
    const rawValue = colonMatch[2]!.trim();
    // Reject labels that end with sentence prepositions or conjunctions
    if (/\b(when|where|between|is|are|and|or|the|with|from|to|for|in|on|at|by)\b$/i.test(label)) return null;
    return { label, rawValue, isExplicitColon: true };
  }

  // Case B: Dash-delimited with strict whitespace boundaries
  const dashMatch = line.match(DASH_LABEL_VALUE);
  if (dashMatch) {
    const label = dashMatch[1]!.trim();
    const rawValue = dashMatch[2]!.trim();
    // Must not end with a preposition/conjunction, and must not be a generic document heading
    if (/\b(when|where|between|is|are|and|or|the|with|from|to|for|in|on|at|by)\b$/i.test(label)) return null;
    if (isGenericHeading(label)) return null;
    // Value must not start with another dash (e.g. -25)
    if (/^[-–—]/.test(rawValue)) return null;
    return { label, rawValue, isExplicitColon: false };
  }

  return null;
}

export function resolveLabel(label: string): { key: string; confidence: number } | null {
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
      if (skuMatch) {
        const skuValue = skuMatch[1]!.trim();
        skus.add(skuValue);
        // Preserve the part number as an evidence claim even when it is the only
        // product identifier on the page and no "SKU: ..." label parser ran.
        if (!fields.has('sku')) {
          const def = ATTRIBUTE_BY_KEY['sku'];
          if (def) {
            fields.set('sku', {
              key: 'sku',
              label: def.label,
              group: def.group,
              unit: null,
              dataType: def.dataType,
              value: skuValue,
              rawValue: line,
              sourceContext: line.slice(0, 800),
              confidence: 0.8,
              locator: { page: page.page },
              extractionMethod: 'deterministic',
            });
          }
        }
      }

      const kv = parseLabelValue(line);
      if (!kv) continue;
      const label = kv.label;
      const rawValue = kv.rawValue;
      if (!rawValue || (/^(yes|no)$/i.test(rawValue) === false && rawValue.length < 1)) continue;
      const resolved = resolveLabel(label);
      if (!resolved) continue;
      // Dash-delimited labels require higher confidence match to prevent ambiguity
      if (!kv.isExplicitColon && resolved.confidence < 0.8) continue;
      const def = ATTRIBUTE_BY_KEY[resolved.key];
      if (!def || fields.has(def.key)) continue;
      // For numeric attributes in dash-delimited lines, require at least one digit in the value
      if (!kv.isExplicitColon && def.dataType === 'number' && !/\d/.test(rawValue)) continue;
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
        sourceContext: line.slice(0, 800),
        confidence: Math.min(0.9, resolved.confidence * parsed.confidence),
        locator: { page: page.page },
        extractionMethod: 'deterministic',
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
        (l) =>
          l.length > 4 &&
          l.length < 120 &&
          !l.includes(':') &&
          !SKU_LINE.test(l) &&
          !/^\d+$/.test(l) &&
          !isGenericHeading(l),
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
          sourceContext: candidate.slice(0, 800),
          confidence: 0.55,
          locator: { page: page.page },
          extractionMethod: 'deterministic',
          warning: 'Product name inferred from the page heading',
        });
      }
    }

    const sku = core.get('sku')?.value ?? [...skus][0] ?? '';
    const name = core.get('name')?.value ?? (sku ? `Product ${sku}` : '');
    if (!sku && !name) continue;
    if (name && isGenericHeading(name)) continue;

    const attributes = [...fields.values()].filter((f) => !CORE_KEYS.has(f.key));

    // If there is no manufacturer part number/SKU on the page, require strong identity:
    // a non-generic name and at least 2 distinct technical attributes.
    if (!sku) {
      if (attributes.length < 2) continue;
      if (core.get('name')?.warning && (name.length < 5 || isGenericHeading(name))) {
        continue;
      }
    }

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
    const page = Number(/^page (\d+)$/.exec(sheet.name)?.[1] ?? 0) || null;
    const res = extractFromSheet(sheet);
    // Table rows come from one PDF page. Add the page to every locator so a reviewer
    // can open the exact page instead of only a synthetic sheet/row combination.
    for (const product of res.products) {
      if (page != null) {
        product.locator = { ...product.locator, page };
        for (const field of [...product.sources, ...product.attributes]) {
          field.locator = { ...field.locator, page };
        }
        product.extractionMethod = 'deterministic';
      }
    }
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
