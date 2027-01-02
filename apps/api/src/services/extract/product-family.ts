/**
 * Generic, catalog-agnostic helpers for extracting clean product family/series
 * names from raw table banners and section headings.
 */

const GENERIC_CATEGORY_NOUN_RE =
  /^(?:circuit\s+breakers?|molded\s+case\s+circuit\s+breakers?|moulded\s+case\s+circuit\s+breakers?|miniature\s+circuit\s+breakers?|switches|switch[-\s]*disconnectors?|disconnectors?|contactors?|relays?|overload\s+relays?|accessories|enclosures?)$/i;

const TRIP_UNIT_TAIL_RE =
  /\s*\bwith\s+(?:thermal[-\s]*magnetic|electronic|micrologic|magnetic)\s+trip\s+unit\b.*$/i;

const DASH_SCOPED_KA_PAIR_RE =
  /\s+\b[1-4]\s*P\s+\d+(?:[.,]\d+)?\s*kA\s*[-–—]\s*[1-4]\s*P\s+\d+(?:[.,]\d+)?\s*kA\b.*$/i;

const POLE_AND_SPEC_TAIL_RE =
  /\s+\b[1-4]\s*P(?:\s+[1-4][td])?\b(?:\s+\d+(?:[.,]\d+)?\s*(?:kA|A|V|VAC|VDC|kV|Hz)\b.*)?$/i;

const ELECTRICAL_SPEC_TAIL_RE =
  /\s+\b\d+(?:[.,]\d+)?(?:\s*\/\s*\d+(?:[.,]\d+)?)*\s*(?:kA|VAC|VDC|kV|V|Hz)\b.*$/i;

const DESCRIPTIVE_TYPE_TAIL_RE =
  /\s+(?:thermal[-\s]*magnetic(?:\s+and\s+trip-free)?\s+(?:mccbs?|switches|circuit\s+breakers?)|trip-free\s+switches|molded\s+case\s+circuit\s+breakers?|moulded\s+case\s+circuit\s+breakers?)\s*$/i;

/**
 * Returns true when `text` is solely a generic device category noun
 * (e.g. "Circuit breakers", "Switches") with no series/model identifier.
 */
export function isGenericProductCategoryNoun(text: string | null | undefined): boolean {
  if (!text) return false;
  return GENERIC_CATEGORY_NOUN_RE.test(text.replace(/\s+/g, ' ').trim());
}

/**
 * Strips trailing electrical ratings, pole/trip configurations, voltage bands,
 * and trip-unit clauses from a raw table banner or section heading while
 * preserving slash-separated model series tokens (e.g. "EasyPact EZC100/125F").
 */
export function extractCleanProductFamily(rawText: string | null | undefined): string | null {
  if (!rawText) return null;
  let cleaned = rawText
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;

  // Join PDF-split superscript digit between an uppercase series prefix and rating (e.g. "DPX 3 250" -> "DPX3 250")
  cleaned = cleaned.replace(/\b([A-Z]{2,6})\s+([23])\s+(\d{2,4})\b/g, '$1$2 $3');

  // Iteratively strip trailing spec/trip-unit/pole clauses
  let prev = '';
  while (cleaned !== prev) {
    prev = cleaned;
    cleaned = cleaned
      .replace(TRIP_UNIT_TAIL_RE, '')
      .replace(DASH_SCOPED_KA_PAIR_RE, '')
      .replace(POLE_AND_SPEC_TAIL_RE, '')
      .replace(ELECTRICAL_SPEC_TAIL_RE, '')
      .replace(DESCRIPTIVE_TYPE_TAIL_RE, '')
      .trim();
  }

  cleaned = cleaned.replace(/[\s\-–—:,;]+$/, '').trim();
  if (!cleaned || cleaned.length < 2) return null;
  if (!/[A-Za-z]{2,}/.test(cleaned)) return null;
  if (/^(?:rating|ratings|cat\.?\s*nos?\.?|reference\(?s?\)?|in\s*\(a\))$/i.test(cleaned)) return null;
  return cleaned;
}

/**
 * Extracts a clean series/family identifier from a page-header or section-header
 * line that contains an alphanumeric model/series code (e.g. "DPX 3 250" -> "DPX3 250").
 */
export function extractSeriesFromHeaderLine(line: string | null | undefined): string | null {
  if (!line) return null;
  let text = line.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  // Reject postal addresses, contact lines, dates, and document codes
  if (/\b(?:cedex|phone|fax|tel|email|www\.|http|technical\s+sheet|update|creation)\b/i.test(text)) return null;
  if (/^\d{4,5}\s+[A-Z]{3,}/.test(text)) return null;
  // Strip trailing "Reference(s) : ..." if a page header row merged series + reference list
  text = text.replace(/\bReference\(?s?\)?\s*:.*$/i, '').trim();
  // Reject prose sentences (lowercase verbs/prepositions or trailing period)
  if (/[.!?]$/.test(text)) return null;
  if (/\b(?:has\s+been|developed\s+to|provide\s+a|suitable\s+for|in\s+order\s+to)\b/i.test(text)) return null;
  const cleaned = extractCleanProductFamily(text);
  if (!cleaned || isGenericProductCategoryNoun(cleaned)) return null;
  // Must contain both letters and digits (e.g. "DPX3 250", "EasyPact EZC100", "Tmax XT1N")
  if (!/[A-Za-z]{2,}/.test(cleaned) || !/\d/.test(cleaned)) return null;
  if (cleaned.split(/\s+/).length > 6) return null;
  return cleaned;
}

/**
 * Searches upward from `tableTop` (stopping at `prevTableBottom` if a preceding
 * table sits above) for the nearest non-table heading line that identifies a
 * product series/family.
 */
export function findNearestPrecedingSeriesHeading(
  pageItems: ReadonlyArray<{ x: number; top: number; text: string }>,
  tableTop: number,
  prevTableBottom = -Infinity,
): string | null {
  const byLine = new Map<number, Array<{ x: number; text: string }>>();
  for (const item of pageItems) {
    if (!item.text.trim()) continue;
    if (item.top >= tableTop - 1 || item.top <= prevTableBottom + 1) continue;
    const ry = Math.round(item.top / 3) * 3;
    const list = byLine.get(ry) ?? [];
    list.push({ x: item.x, text: item.text });
    byLine.set(ry, list);
  }

  // Search nearest-preceding line first (largest `top` below `tableTop`)
  const sortedLines = [...byLine.entries()].sort((a, b) => b[0] - a[0]);
  for (const [, parts] of sortedLines) {
    const lineText = parts
      .sort((a, b) => a.x - b.x)
      .map((p) => p.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    const series = extractSeriesFromHeaderLine(lineText);
    if (series) return series;
  }
  return null;
}
