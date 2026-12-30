import { badRequest } from '../../lib/errors.js';

export interface CsvMetadata {
  rows: number;
  columns: number;
  delimiter: string;
  hasText: boolean;
  warnings: string[];
}

const CANDIDATES = [',', ';', '\t', '|'] as const;

function decodeText(buffer: Buffer): string {
  if (buffer.includes(0)) throw badRequest('The CSV file contains binary data, not text');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    throw badRequest('The CSV file is not valid UTF-8 text');
  }
  const clean = text.replace(/^\uFEFF/, '');
  if (!clean.trim()) throw badRequest('The CSV file is empty');
  // C0 controls other than tab, newline and carriage return indicate a binary payload.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(clean)) {
    throw badRequest('The CSV file contains control characters and does not look like text');
  }
  return clean;
}

function detectDelimiter(sample: string): string {
  const counts = new Map<string, number>(CANDIDATES.map((candidate) => [candidate, 0]));
  let quoted = false;
  for (let i = 0; i < sample.length; i++) {
    const char = sample[i]!;
    if (char === '"') {
      if (quoted && sample[i + 1] === '"') i++;
      else quoted = !quoted;
      continue;
    }
    if (!quoted && counts.has(char)) counts.set(char, counts.get(char)! + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
}

/**
 * Bounded CSV structure scan. Quoted newlines are counted as part of a field and an
 * unterminated quote is rejected instead of being silently repaired.
 */
export function inspectCsv(buffer: Buffer): CsvMetadata {
  const text = decodeText(buffer);
  const sample = text.split(/\r?\n/).slice(0, 20).join('\n');
  const delimiter = detectDelimiter(sample);

  let rows = 0;
  let columns = 0;
  let currentColumns = 1;
  let inQuotes = false;
  let rowHasContent = false;
  let sawAnyContent = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') i++;
        else inQuotes = false;
      } else if (char !== '\r' && char !== '\n') {
        rowHasContent = true;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      rowHasContent = true;
    } else if (char === delimiter) {
      currentColumns++;
      rowHasContent = true;
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i++;
      if (rowHasContent) {
        rows++;
        columns = Math.max(columns, currentColumns);
        sawAnyContent = true;
      }
      currentColumns = 1;
      rowHasContent = false;
    } else if (!/\s/.test(char)) {
      rowHasContent = true;
    }
  }

  if (inQuotes) throw badRequest('The CSV file contains an unterminated quoted field');
  if (rowHasContent) {
    rows++;
    columns = Math.max(columns, currentColumns);
    sawAnyContent = true;
  }
  if (!sawAnyContent) throw badRequest('The CSV file contains no readable rows');

  const warnings: string[] = [];
  if (rows === 1) warnings.push('The CSV contains a header or a single data row; no product rows were detected');
  if (columns < 2) warnings.push('The CSV contains only one column');

  return { rows, columns, delimiter, hasText: true, warnings };
}
