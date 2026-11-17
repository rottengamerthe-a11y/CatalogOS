import { unzipSync } from 'fflate';
import { env } from '../../env.js';
import { badRequest } from '../../lib/errors.js';
import { getModelProvider } from '../../providers/llm.js';
import { extractFromPdfPages, extractPdfTables, readPdf } from './pdf.js';
import { extractFromSheet, readSheets } from './spreadsheet.js';
import type { ExtractedProduct, ExtractionResult } from './types.js';

function extensionOf(fileName: string): string {
  return fileName.split('.').pop()?.toLowerCase() ?? '';
}

function withEntry(products: ExtractedProduct[], entry: string): ExtractedProduct[] {
  return products.map((p) => ({
    ...p,
    locator: { ...p.locator, entry },
    sources: p.sources.map((s) => ({ ...s, locator: { ...s.locator, entry } })),
    attributes: p.attributes.map((a) => ({ ...a, locator: { ...a.locator, entry } })),
  }));
}

async function extractSpreadsheet(buffer: Buffer, fileName: string): Promise<ExtractionResult> {
  const sheets = await readSheets(buffer, fileName);
  if (sheets.length === 0) throw badRequest('The workbook contains no readable rows');
  const products: ExtractedProduct[] = [];
  const warnings: string[] = [];
  const sheetNames: string[] = [];
  let rowsSeen = 0;
  for (const sheet of sheets) {
    const res = extractFromSheet(sheet);
    products.push(...res.products);
    warnings.push(...res.warnings);
    sheetNames.push(...res.sheets);
    rowsSeen += res.rowsSeen;
  }
  if (products.length === 0) {
    throw badRequest(
      `No product table was recognised in ${fileName}. Expected a header row with columns such as SKU, Product name, Voltage or Current.`,
    );
  }
  return { products, warnings, sheets: sheetNames, rowsSeen, provider: 'deterministic' };
}

async function extractPdf(buffer: Buffer, fileName: string): Promise<ExtractionResult> {
  const pages = await readPdf(buffer);
  if (pages.length === 0) throw badRequest('The PDF contains no readable pages');
  const table = extractPdfTables(pages);
  const kv = extractFromPdfPages(pages);
  const products = [...table.products, ...kv.products];
  const warnings = [...table.warnings, ...kv.warnings];
  const sheets = [...new Set([...table.sheets, ...kv.sheets])];
  const rowsSeen = table.rowsSeen + kv.rowsSeen;

  if (products.length > 0) {
    return { products, warnings, sheets, rowsSeen, provider: 'deterministic' };
  }

  const provider = getModelProvider();
  if (provider) {
    const text = pages.map((p) => `--- page ${p.page} ---\n${p.lines.join('\n')}`).join('\n\n');
    const result = await provider.extractProducts({ text, fileName });
    if (result.products.length > 0) {
      return {
        products: result.products,
        warnings: [...warnings, ...result.warnings],
        sheets,
        rowsSeen,
        provider: provider.name,
      };
    }
    warnings.push(`The ${provider.name} provider did not return any product records`);
  }

  throw badRequest(
    `No product records could be extracted from "${fileName}". The document layout is not a recognised datasheet or table. ` +
      (provider
        ? 'Check that the PDF contains selectable text rather than scanned images.'
        : 'Configure AI_PROVIDER and an API key for model-assisted interpretation, or upload the catalogue as XLSX/CSV.'),
  );
}

async function extractZip(buffer: Buffer, fileName: string): Promise<ExtractionResult> {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(buffer));
  } catch {
    throw badRequest('The ZIP archive is corrupt or password-protected');
  }
  const entries = Object.entries(files).filter(
    ([name, data]) => !name.endsWith('/') && !name.startsWith('__MACOSX') && data.length > 0,
  );
  if (entries.length === 0) throw badRequest('The ZIP archive is empty');

  const products: ExtractedProduct[] = [];
  const warnings: string[] = [];
  const sheets: string[] = [];
  let rowsSeen = 0;
  let provider = 'deterministic';
  const seen = new Set<string>();

  for (const [name, data] of entries) {
    const ext = extensionOf(name);
    const base = name.split('/').pop() ?? name;
    if (!['xlsx', 'csv', 'pdf'].includes(ext)) {
      warnings.push(`Skipped "${name}": .${ext || 'unknown'} is not a supported extraction format`);
      continue;
    }
    if (seen.has(base.toLowerCase())) {
      warnings.push(`Skipped "${name}": a file with the same name already exists in the archive`);
      continue;
    }
    seen.add(base.toLowerCase());
    try {
      const result = await extractFromBuffer(Buffer.from(data), base, false);
      products.push(...withEntry(result.products, name));
      warnings.push(...result.warnings.map((w) => `${name}: ${w}`));
      sheets.push(...result.sheets.map((s) => `${name} › ${s}`));
      rowsSeen += result.rowsSeen;
      if (result.provider !== 'deterministic') provider = result.provider;
    } catch (err) {
      warnings.push(`${name}: ${(err as Error).message}`);
    }
  }

  if (products.length === 0) {
    throw badRequest(
      `No products could be extracted from the archive. ${warnings.slice(0, 5).join(' ')}`.trim(),
    );
  }
  return { products, warnings, sheets, rowsSeen, provider };
}

export async function extractFromBuffer(buffer: Buffer, fileName: string, allowZip = true): Promise<ExtractionResult> {
  const ext = extensionOf(fileName);
  if (ext === 'csv' || ext === 'xlsx') return extractSpreadsheet(buffer, fileName);
  if (ext === 'pdf') return extractPdf(buffer, fileName);
  if (ext === 'zip') {
    if (!allowZip) throw badRequest('Nested ZIP archives are not supported');
    return extractZip(buffer, fileName);
  }
  if (ext === 'xls') {
    throw badRequest('Legacy .xls files are not supported. Re-save the workbook as .xlsx and upload again.');
  }
  throw badRequest(`Unsupported file type: .${ext || 'unknown'}. Supported types: ${env.allowedExtensions.join(', ')}`);
}
