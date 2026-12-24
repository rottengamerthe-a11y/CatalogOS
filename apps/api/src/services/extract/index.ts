import type { DocumentFormat } from '@catalogos/shared';
import { unzipSync } from 'fflate';
import { env } from '../../env.js';
import { badRequest } from '../../lib/errors.js';
import { getModelProvider, type ModelProvider } from '../../providers/llm.js';
import { extractWithModel } from './ai.js';
import { extractFromPdfPages, extractPdfTables, readPdf } from './pdf.js';
import { mergeSamePageNarrativeProducts, runPdfEntityAssembly } from './pdf-entity-pipeline.js';
import { extractFromSheet, readSheets } from './spreadsheet.js';
import type { EntityAssemblySummary, ExtractionDocumentStats, ExtractionResult, LlmUsageSnapshot, PersistedRowOutcomeRecord } from './types.js';
import type { ExtractedProduct } from './types.js';

export interface ExtractOptions {
  /**
   * Test seam. `undefined` resolves the configured provider; `null` disables the
   * model-assisted fallback entirely.
   */
  provider?: ModelProvider | null;
  /** Rollout mode override (defaults to `env.pdfEntityAssemblyMode`). */
  pdfEntityAssemblyMode?: 'legacy' | 'shadow' | 'enabled';
}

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

function addUsage(total: LlmUsageSnapshot | undefined, extra: LlmUsageSnapshot | undefined): LlmUsageSnapshot | undefined {
  if (!extra) return total;
  if (!total) return { ...extra };
  return {
    provider: extra.provider,
    model: extra.model,
    requests: total.requests + extra.requests,
    retries: total.retries + extra.retries,
    promptTokens: total.promptTokens + extra.promptTokens,
    completionTokens: total.completionTokens + extra.completionTokens,
    totalTokens: total.totalTokens + extra.totalTokens,
    latencyMs: total.latencyMs + extra.latencyMs,
  };
}

function maxColumnCount(sheets: { rows: string[][] }[]): number {
  return sheets.reduce((max, sheet) => Math.max(max, ...sheet.rows.map((row) => row.length)), 0);
}

async function extractSpreadsheet(buffer: Buffer, fileName: string, format: DocumentFormat): Promise<ExtractionResult> {
  const sheets = await readSheets(buffer, fileName);
  if (sheets.length === 0) throw badRequest('The workbook contains no readable rows');
  const products: ExtractedProduct[] = [];
  const warnings: string[] = [];
  const sheetNames: string[] = [];
  const sheetRows: Record<string, number> = {};
  const rowCounts: number[] = [];
  let rowsSeen = 0;
  for (const sheet of sheets) {
    const res = extractFromSheet(sheet);
    products.push(...res.products);
    warnings.push(...res.warnings);
    sheetNames.push(...res.sheets);
    sheetRows[sheet.name] = sheet.rows.length;
    rowCounts.push(sheet.rows.length);
    rowsSeen += res.rowsSeen;
  }

  const document: ExtractionDocumentStats = {
    format,
    sheetNames,
    sheetRows,
    rowCount: rowCounts.reduce((sum, count) => sum + count, 0),
    columnCount: maxColumnCount(sheets),
    hasText: true,
  };

  if (products.length === 0) {
    warnings.push(
      'No product table was recognised. Expected a header row with columns such as SKU, Product name, Voltage or Current.',
    );
  }

  return {
    products,
    warnings,
    sheets: sheetNames,
    rowsSeen,
    provider: 'deterministic',
    aiUsed: false,
    document,
    recognized: products.length > 0,
  };
}

export function isSufficientExtraction(products: ExtractedProduct[]): boolean {
  if (products.length === 0) return false;
  // A candidate with a verified, non-empty SKU and confidence >= 0.5 is sufficient.
  const hasReliableIdentifier = products.some(
    (p) => p.sku.trim().length > 0 && p.confidence >= 0.5,
  );
  if (hasReliableIdentifier) return true;

  // Without a SKU, all products must have non-empty name, at least 2 technical attributes,
  // and high confidence (>= 0.7).
  return products.every(
    (p) => p.name.trim().length > 0 && p.attributes.length >= 2 && p.confidence >= 0.7,
  );
}

async function extractPdf(
  buffer: Buffer,
  fileName: string,
  format: DocumentFormat,
  options: ExtractOptions,
): Promise<ExtractionResult> {
  const mode = options.pdfEntityAssemblyMode ?? env.pdfEntityAssemblyMode;

  let products: ExtractedProduct[];
  let warnings: string[];
  let sheets: string[];
  let rowsSeen: number;
  let pageTexts: { page: number; text: string }[];
  let pagesCount: number;
  let sheetRows: Record<string, number>;
  let rowOutcomes: PersistedRowOutcomeRecord[] | undefined;
  let entityAssemblySummary: EntityAssemblySummary | undefined;

  if (mode === 'enabled') {
    const assembled = await runPdfEntityAssembly(buffer);
    if (assembled.pageTexts.length === 0) throw badRequest('The PDF contains no readable pages');
    const kv = extractFromPdfPages(assembled.unconsumedNarrativePages);
    products = mergeSamePageNarrativeProducts(assembled.products, kv.products);
    warnings = [...assembled.warnings, ...kv.warnings];
    sheets = [...new Set([...assembled.sheets, ...kv.sheets])];
    rowsSeen = assembled.rowsSeen + kv.rowsSeen;
    pageTexts = assembled.pageTexts;
    pagesCount = assembled.pageTexts.length;
    sheetRows = assembled.sheetRows;
    rowOutcomes = assembled.rowOutcomes;
    entityAssemblySummary = assembled.summary;
  } else {
    const pages = await readPdf(buffer);
    if (pages.length === 0) throw badRequest('The PDF contains no readable pages');
    const table = extractPdfTables(pages);
    const kv = extractFromPdfPages(pages);
    products = [...table.products, ...kv.products];
    warnings = [...table.warnings, ...kv.warnings];
    sheets = [...new Set([...table.sheets, ...kv.sheets])];
    rowsSeen = table.rowsSeen + kv.rowsSeen;
    pageTexts = pages.map((p) => ({ page: p.page, text: p.lines.join('\n') }));
    pagesCount = pages.length;
    sheetRows = Object.fromEntries(pages.map((p) => [`page ${p.page}`, p.lines.length]));

    if (mode === 'shadow') {
      try {
        const shadow = await runPdfEntityAssembly(buffer);
        const shadowKv = extractFromPdfPages(shadow.unconsumedNarrativePages);
        const shadowProducts = mergeSamePageNarrativeProducts(shadow.products, shadowKv.products);
        const legacySkus = new Set(products.map((p) => p.sku.trim()).filter(Boolean));
        const shadowSkus = new Set(shadowProducts.map((p) => p.sku.trim()).filter(Boolean));
        entityAssemblySummary = {
          ...shadow.summary,
          mode: 'shadow',
          shadowDiff: {
            legacyProductCount: products.length,
            shadowProductCount: shadowProducts.length,
            onlyInLegacySkus: [...legacySkus].filter((s) => !shadowSkus.has(s)),
            onlyInShadowSkus: [...shadowSkus].filter((s) => !legacySkus.has(s)),
          },
        };
      } catch (err) {
        entityAssemblySummary = {
          mode: 'shadow',
          extractorVersion: 'pdf-entity-v2.15.1',
          tableCount: 0,
          inputRowCount: 0,
          totalPrimaryOutcomeCount: 0,
          acceptedEntitiesCount: 0,
          acceptedAssociationsCount: 0,
          provisionalCount: 0,
          rejectedCount: 0,
          unresolvedCount: 0,
          conflictCount: 0,
          routeRowCounts: {},
          shadowDiff: {
            legacyProductCount: products.length,
            shadowProductCount: 0,
            onlyInLegacySkus: [],
            onlyInShadowSkus: [],
            shadowError: (err as Error).message,
          },
        };
      }
    }
  }

  const hasText = pageTexts.some((p) => p.text.trim() !== '');

  const document: ExtractionDocumentStats = {
    format,
    pages: pagesCount,
    sheetNames: sheets,
    sheetRows,
    hasText,
    rowCount: rowsSeen,
    columnCount: 0,
  };

  const sufficient = isSufficientExtraction(products);

  if (sufficient) {
    return {
      products,
      warnings,
      sheets,
      rowsSeen,
      provider: 'deterministic',
      aiUsed: false,
      document,
      recognized: true,
      rowOutcomes,
      entityAssemblySummary,
    };
  }

  // Deterministic extraction produced no or insufficient/dubious candidates.
  if (products.length > 0) {
    warnings.push(
      `Deterministic extraction identified ${products.length} candidate(s) without reliable product identifiers (SKU); falling back to model-assisted extraction.`,
    );
  }

  const provider = options.provider !== undefined ? options.provider : getModelProvider();
  if (!provider) {
    if (!hasText) {
      warnings.push('The PDF has no selectable text. Scanned pages need OCR before extraction.');
    } else if (env.aiProvider === 'local') {
      warnings.push(
        "No product records were reliably recognised by deterministic rules (missing part numbers/SKUs). Model-assisted fallback was not run because AI_PROVIDER is 'local', which is not a supported LLM provider. Configure OPENAI_API_KEY or ANTHROPIC_API_KEY with a supported provider, or upload the catalogue as XLSX/CSV.",
      );
    } else {
      warnings.push(
        `No product records were reliably recognised by deterministic rules. Model-assisted fallback was not run because AI provider '${env.aiProvider}' is not configured or missing API credentials. Configure an API key for model-assisted interpretation, or upload the catalogue as XLSX/CSV.`,
      );
    }
    return {
      products: [],
      warnings,
      sheets,
      rowsSeen,
      provider: 'deterministic',
      aiUsed: false,
      document,
      recognized: false,
      rowOutcomes,
      entityAssemblySummary,
    };
  }

  if (!hasText) {
    warnings.push('The PDF has no selectable text, so the model-assisted fallback was not called. Scanned pages need OCR.');
    return {
      products: [],
      warnings,
      sheets,
      rowsSeen,
      provider: provider.name,
      aiUsed: false,
      document,
      recognized: false,
      rowOutcomes,
      entityAssemblySummary,
    };
  }

  const result = await extractWithModel(provider, fileName, pageTexts);
  warnings.push(...result.warnings);
  return {
    products: result.products,
    warnings,
    sheets,
    rowsSeen,
    provider: provider.name,
    aiUsed: result.products.length > 0,
    usage: result.usage,
    document,
    recognized: result.products.length > 0,
    rowOutcomes,
    entityAssemblySummary,
  };
}

async function extractZip(
  buffer: Buffer,
  fileName: string,
  options: ExtractOptions,
): Promise<ExtractionResult> {
  void fileName;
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
  const sheetRows: Record<string, number> = {};
  let rowsSeen = 0;
  let provider = 'deterministic';
  let aiUsed = false;
  let usage: LlmUsageSnapshot | undefined;
  let pages = 0;
  let rowCount = 0;
  let columnCount = 0;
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
      const result = await extractFromBuffer(Buffer.from(data), base, false, options);
      products.push(...withEntry(result.products, name));
      warnings.push(...result.warnings.map((w) => `${name}: ${w}`));
      sheets.push(...result.sheets.map((s) => `${name} › ${s}`));
      for (const [sheetName, count] of Object.entries(result.document.sheetRows ?? {})) {
        sheetRows[`${name} › ${sheetName}`] = count;
      }
      rowsSeen += result.rowsSeen;
      pages += result.document.pages ?? 0;
      rowCount += result.document.rowCount ?? 0;
      columnCount = Math.max(columnCount, result.document.columnCount ?? 0);
      aiUsed = aiUsed || result.aiUsed;
      usage = addUsage(usage, result.usage);
      if (result.provider !== 'deterministic') provider = result.provider;
    } catch (err) {
      warnings.push(`${name}: ${(err as Error).message}`);
    }
  }

  const document: ExtractionDocumentStats = {
    format: 'zip',
    pages: pages || undefined,
    sheetNames: sheets,
    sheetRows,
    rowCount: rowCount || undefined,
    columnCount: columnCount || undefined,
    hasText: products.length > 0,
  };

  if (products.length === 0) {
    warnings.push('No products could be extracted from the archive');
  }

  return {
    products,
    warnings,
    sheets,
    rowsSeen,
    provider,
    aiUsed,
    usage,
    document,
    recognized: products.length > 0,
  };
}

export async function extractFromBuffer(
  buffer: Buffer,
  fileName: string,
  allowZip = true,
  options: ExtractOptions = {},
): Promise<ExtractionResult> {
  const ext = extensionOf(fileName);
  if (ext === 'csv' || ext === 'xlsx') return extractSpreadsheet(buffer, fileName, ext);
  if (ext === 'pdf') return extractPdf(buffer, fileName, ext, options);
  if (ext === 'zip') {
    if (!allowZip) throw badRequest('Nested ZIP archives are not supported');
    return extractZip(buffer, fileName, options);
  }
  if (ext === 'xls') {
    // Phase 3A still records .xls metadata, so the document remains traceable even
    // though its rows cannot be read safely. Completing without products is kinder
    // than failing the whole job and discarding the parsed metadata.
    return {
      products: [],
      warnings: [
        'Legacy .xls workbooks are stored for reference but cannot be parsed for products. Re-save the workbook as .xlsx to extract data.',
      ],
      sheets: [],
      rowsSeen: 0,
      provider: 'deterministic',
      aiUsed: false,
      document: { format: 'xls', hasText: false },
      recognized: false,
    };
  }
  throw badRequest(`Unsupported file type: .${ext || 'unknown'}. Supported types: ${env.allowedExtensions.join(', ')}`);
}
