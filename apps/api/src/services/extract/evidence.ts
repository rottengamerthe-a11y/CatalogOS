import type { EvidenceStatus, SourceLocator } from '@catalogos/shared';

/**
 * Evidence rules for extracted claims.
 *
 * A claim is only `verified` when its locator points at a location that existed in
 * the parsed document. Model output is additionally checked against the source text:
 * a quotation that cannot be found verbatim is discarded and the claim is marked
 * `unverified` rather than being given a fabricated page or cell reference.
 */

export interface EvidenceBounds {
  pages: number;
  /** Sheet name -> number of rows that were actually parsed. */
  sheets: Map<string, number>;
}

export function boundsFor(pages: { page: number }[], sheets: { name: string; rows: string[][] }[]): EvidenceBounds {
  return {
    pages: pages.length,
    sheets: new Map(sheets.map((sheet) => [sheet.name, sheet.rows.length])),
  };
}

/**
 * Normalises text for quotation matching only. Curly quotes, dashes and repeated
 * whitespace are common in PDF text extraction and must not make a real quotation
 * look fabricated. Case is folded because catalogue headings vary by layout.
 */
export function normaliseForMatch(text: string): string {
  return text
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function clampContext(text: string | null | undefined, limit = 800): string | null {
  if (text == null) return null;
  const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

export function quoteMatches(quote: string, text: string): boolean {
  const needle = normaliseForMatch(quote);
  if (needle.length < 2) return false;
  return normaliseForMatch(text).includes(needle);
}

/** Returns the first page that genuinely contains the quotation. */
export function resolveQuotePage(quote: string, pages: { page: number; text: string }[]): number | null {
  for (const page of pages) {
    if (quoteMatches(quote, page.text)) return page.page;
  }
  return null;
}

/**
 * Structural locator check. This deliberately does not verify the value itself —
 * deterministic extractors already read the exact cell/line they point at.
 */
export function classifyLocator(locator: SourceLocator, bounds: EvidenceBounds): EvidenceStatus {
  if (typeof locator.page === 'number') {
    const valid = Number.isInteger(locator.page) && locator.page >= 1 && locator.page <= bounds.pages;
    return valid ? 'verified' : 'unverified';
  }
  if (typeof locator.sheet === 'string') {
    const rowCount = bounds.sheets.get(locator.sheet);
    if (rowCount == null) return 'unverified';
    if (locator.row == null) return 'unverified';
    const valid = Number.isInteger(locator.row) && locator.row >= 1 && locator.row <= rowCount;
    return valid ? 'verified' : 'unverified';
  }
  return 'unverified';
}

/** A locator with no usable position is removed so no false reference is stored. */
export function sanitiseLocator(locator: SourceLocator, bounds: EvidenceBounds): SourceLocator {
  const status = classifyLocator(locator, bounds);
  if (status === 'unverified') return {};
  const clean: SourceLocator = {};
  if (typeof locator.page === 'number') clean.page = locator.page;
  if (typeof locator.sheet === 'string') clean.sheet = locator.sheet;
  if (typeof locator.row === 'number') clean.row = locator.row;
  if (typeof locator.column === 'string' && locator.column.length <= 8) clean.column = locator.column;
  if (typeof locator.cell === 'string' && locator.cell.length <= 16) clean.cell = locator.cell;
  if (typeof locator.entry === 'string') clean.entry = locator.entry.slice(0, 400);
  return clean;
}
