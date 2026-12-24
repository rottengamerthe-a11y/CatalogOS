import ExcelJS from 'exceljs';
import { ATTRIBUTE_BY_KEY, type AttributeDefinition } from '@catalogos/shared';
import { clampContext } from './evidence.js';
import { CORE_KEYS, type ExtractedField, type ExtractedProduct, type SheetData } from './types.js';
import { definitionFor, isBlank, parseValue, resolveHeader } from './value.js';

function cellText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(obj['richText'])) {
      return (obj['richText'] as { text?: string }[]).map((r) => r.text ?? '').join('').trim();
    }
    if (typeof obj['text'] === 'string') return obj['text'].trim();
    if ('result' in obj) return cellText(obj['result']);
    if (typeof obj['hyperlink'] === 'string') return obj['hyperlink'].trim();
    if (obj['error']) return '';
  }
  return String(value).trim();
}

function columnLetter(index: number): string {
  let n = index;
  let letters = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function parseCsvWithLines(text: string): { rows: string[][]; rowNumbers: number[] } {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const sample = clean.split('\n').slice(0, 20).join('\n');
  const counts: Record<string, number> = { ',': 0, ';': 0, '\t': 0, '|': 0 };
  let quoted = false;
  for (const ch of sample) {
    if (ch === '"') quoted = !quoted;
    if (!quoted && counts[ch] !== undefined) counts[ch]! += 1;
  }
  const delimiter = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]![0];

  const rows: string[][] = [];
  const rowNumbers: number[] = [];
  let row: string[] = [];
  let field = '';
  const lines = clean.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const startLine = i + 1;
    let inQuotes = false;
    field = '';
    row = [];
    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!;
      if (inQuotes) {
        if (ch === '"') {
          if (line[j + 1] === '"') {
            field += '"';
            j++;
          } else inQuotes = false;
        } else field += ch;
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === delimiter) {
        row.push(field.trim());
        field = '';
      } else field += ch;
    }
    if (inQuotes && i + 1 < lines.length) {
      // Unterminated quote: treat the newline as part of the field and continue.
      field += '\n';
      i++;
      while (i < lines.length) {
        const next = lines[i]!;
        const close = next.indexOf('"');
        if (close === -1) {
          field += next + '\n';
          i++;
        } else {
          field += next.slice(0, close);
          row.push(field.trim());
          field = '';
          const rest = next.slice(close + 1).replace(/^[^,;\t|]*?/, '');
          for (const extra of rest.split(delimiter)) row.push(extra.trim());
          break;
        }
      }
    }
    row.push(field.trim());
    // Blank lines are not product rows, but later rows keep their physical line
    // number so evidence points at the line the user sees in the CSV file.
    if (!row.some((c) => c !== '')) continue;
    rows.push(row);
    rowNumbers.push(startLine);
  }
  return { rows, rowNumbers };
}

export function parseCsv(text: string): string[][] {
  return parseCsvWithLines(text).rows;
}

export async function readSheets(buffer: Buffer, fileName: string): Promise<SheetData[]> {
  const ext = fileName.split('.').pop()?.toLowerCase();
  if (ext === 'csv') {
    const text = buffer.toString('utf8');
    const parsed = parseCsvWithLines(text);
    return [{ name: 'CSV', rows: parsed.rows, rowNumbers: parsed.rowNumbers, sourceType: 'spreadsheet' }];
  }

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  const sheets: SheetData[] = [];
  workbook.eachSheet((worksheet) => {
    const rows: string[][] = [];
    const rowNumbers: number[] = [];
    worksheet.eachRow({ includeEmpty: false }, (row) => {
      const values: string[] = [];
      row.eachCell({ includeEmpty: true }, (cell) => {
        values.push(cellText(cell.value));
      });
      if (values.some((v) => v !== '')) {
        rows.push(values);
        rowNumbers.push(row.number);
      }
    });
    if (rows.length > 0) {
      sheets.push({ name: worksheet.name, rows, rowNumbers, sourceType: 'spreadsheet' });
    }
  });
  return sheets;
}

interface ColumnMapping {
  key: string;
  header: string;
  confidence: number;
  index: number;
}

export interface HeaderDetection {
  headerIndex: number;
  columns: ColumnMapping[];
  score: number;
}

export function detectHeader(rows: string[][]): HeaderDetection | null {
  let best: HeaderDetection | null = null;
  const limit = Math.min(rows.length, 30);
  for (let r = 0; r < limit; r++) {
    const row = rows[r]!;
    const columns: ColumnMapping[] = [];
    const seen = new Set<string>();
    row.forEach((cell, index) => {
      if (!cell || cell.length > 80) return;
      const resolved = resolveHeader(cell);
      if (!resolved || seen.has(resolved.key)) return;
      seen.add(resolved.key);
      columns.push({ key: resolved.key, header: cell, confidence: resolved.confidence, index });
    });
    if (columns.length < 2) continue;
    const identity = columns.filter((c) => c.key === 'sku' || c.key === 'name').length;
    const score = columns.length + identity * 2 + Math.min(r, 5) * 0.05 * -1;
    if (!best || score > best.score) best = { headerIndex: r, columns, score };
  }
  return best;
}

function normaliseCoreValue(def: AttributeDefinition, text: string, confidence: number): ExtractedField | null {
  const parsed = parseValue(def, text);
  if (!parsed.value.trim()) return null;
  return {
    key: def.key,
    label: def.label,
    group: def.group,
    unit: parsed.unit,
    dataType: def.dataType,
    value: parsed.value,
    rawValue: text,
    confidence: Math.min(1, confidence * (parsed.confidence || 0.5)),
    locator: {},
    warning: parsed.warning,
  };
}

export function extractFromSheet(sheet: SheetData): { products: ExtractedProduct[]; sheets: string[]; rowsSeen: number; warnings: string[] } {
  const detection = detectHeader(sheet.rows);
  if (!detection) return { products: [], sheets: [], rowsSeen: 0, warnings: [] };

  const products: ExtractedProduct[] = [];
  const warnings: string[] = [];
  let rowsSeen = 0;

  for (let r = detection.headerIndex + 1; r < sheet.rows.length; r++) {
    const row = sheet.rows[r]!;
    const rowNumber = sheet.rowNumbers?.[r] ?? r + 1;
    if (row.every((c) => isBlank(c))) continue;
    rowsSeen++;

    // Skip repeated header rows caused by page breaks in printed catalogues.
    const headerish = detection.columns.filter((c) => {
      const text = (row[c.index] ?? '').toLowerCase().trim();
      return text && text === c.header.toLowerCase().trim();
    });
    if (headerish.length >= 2) continue;

    const fields: ExtractedField[] = [];
    for (const column of detection.columns) {
      const raw = row[column.index]?.trim() ?? '';
      if (!raw) continue;
      const def = definitionFor(column.key);
      if (!def) continue;
      const field = normaliseCoreValue(def, raw, column.confidence);
      if (!field) continue;
      field.locator = {
        sheet: sheet.name,
        row: rowNumber,
        column: columnLetter(column.index + 1),
        cell: `${columnLetter(column.index + 1)}${rowNumber}`,
      };
      field.extractionMethod = 'deterministic';
      fields.push(field);
    }
    if (fields.length === 0) continue;

    // The row is the context that makes a bare value meaningful ("230" only means
    // voltage because the row's other cells and headers say so).
    const rowContext = clampContext(fields.map((f) => `${f.label}: ${f.rawValue}`).join(' | '), 700);
    for (const field of fields) field.sourceContext = rowContext;

    const core = new Map(fields.filter((f) => CORE_KEYS.has(f.key)).map((f) => [f.key, f]));
    const sku = core.get('sku')?.value ?? '';
    const name = core.get('name')?.value ?? '';
    if (!sku && !name) {
      warnings.push(`Row ${rowNumber} on "${sheet.name}" has no part number or name and was skipped`);
      continue;
    }

    const attributes = fields.filter((f) => !CORE_KEYS.has(f.key));
    const identityConfidence =
      fields.reduce((sum, f) => sum + f.confidence, 0) / Math.max(fields.length, 1);

    const productWarnings: string[] = [];
    for (const f of fields) {
      if (f.warning) productWarnings.push(`${f.label}: ${f.warning}`);
    }
    if (!sku) productWarnings.push('Manufacturer part number is missing in the source');
    if (!name) productWarnings.push('Product name is missing in the source');

    products.push({
      sku,
      name,
      description: core.get('description')?.value ?? null,
      brand: core.get('brand')?.value ?? null,
      category: core.get('category')?.value ?? null,
      attributes,
      sources: fields,
      confidence: Math.round(identityConfidence * 1000) / 1000,
      locator: { sheet: sheet.name, row: rowNumber },
      warnings: productWarnings,
      extractionMethod: 'deterministic',
    });
  }

  if (products.length === 0) {
    const headerNumber = sheet.rowNumbers?.[detection.headerIndex] ?? detection.headerIndex + 1;
    warnings.push(
      `No product rows were recognised on sheet "${sheet.name}". Detected ${detection.columns.length} mapped columns starting at row ${headerNumber}.`,
    );
  }
  return { products, sheets: [sheet.name], rowsSeen, warnings };
}

export function describeSheet(sheet: SheetData): string {
  const detection = detectHeader(sheet.rows);
  if (!detection) return '';
  return `${sheet.name}: ${detection.columns.map((c) => headerRowLabel(c)).join(', ')}`;
  function headerRowLabel(c: ColumnMapping) {
    return `${c.header} -> ${ATTRIBUTE_BY_KEY[c.key]?.label ?? c.key}`;
  }
}
