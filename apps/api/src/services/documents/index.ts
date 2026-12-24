import ExcelJS from 'exceljs';
import type { DocumentFormat, DocumentMetadata } from '@catalogos/shared';
import { HttpError, badRequest } from '../../lib/errors.js';
import { inspectCsv } from './csv.js';
import { readPdfMetadata } from './pdf.js';
import { isOleFile, readXlsMetadata } from './xls.js';
import { inspectZipPackage } from './zip.js';

export const DOCUMENT_MIME: Record<DocumentFormat, string> = {
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  csv: 'text/csv',
};

const SUPPORTED = new Set<DocumentFormat>(['pdf', 'xlsx', 'xls', 'csv']);
const MAX_FILE_NAME_LENGTH = 180;
const PDF_HEADER_SCAN = 1024;

export function documentFormatFromFileName(fileName: string): DocumentFormat | null {
  const dot = fileName.lastIndexOf('.');
  if (dot < 0 || dot === fileName.length - 1) return null;
  const extension = fileName.slice(dot + 1).toLowerCase();
  return SUPPORTED.has(extension as DocumentFormat) ? (extension as DocumentFormat) : null;
}

/**
 * Keep only a display-safe basename. The storage key also includes a random UUID,
 * so duplicate names never collide and a crafted path can never reach the filesystem.
 */
export function sanitizeFileName(raw: string): string {
  const basename = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  const cleaned = basename.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') throw badRequest('The file name is invalid');

  const dot = cleaned.lastIndexOf('.');
  if (dot <= 0 || dot === cleaned.length - 1) {
    return Array.from(cleaned).slice(0, MAX_FILE_NAME_LENGTH).join('');
  }
  const stem = Array.from(cleaned.slice(0, dot)).slice(0, MAX_FILE_NAME_LENGTH).join('');
  const extension = cleaned.slice(dot + 1);
  return `${stem}.${extension}`;
}

function looksLikePdf(buffer: Buffer): boolean {
  return buffer.subarray(0, PDF_HEADER_SCAN).includes(Buffer.from('%PDF-'));
}

/**
 * Validate the bytes before persisting them. The declared multipart MIME type is
 * deliberately ignored; only the extension plus content signature decides the format.
 */
export function assertDocumentContent(buffer: Buffer, format: DocumentFormat, maxBytes: number): void {
  if (buffer.length === 0) throw badRequest('The file is empty');
  if (buffer.length > maxBytes) {
    throw badRequest(`The file exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit`);
  }

  if (format === 'pdf') {
    if (!looksLikePdf(buffer)) {
      throw badRequest('This file has a .pdf extension but does not contain a valid PDF header');
    }
    return;
  }
  if (format === 'xlsx') {
    inspectZipPackage(buffer);
    return;
  }
  if (format === 'xls') {
    if (!isOleFile(buffer)) {
      throw badRequest('This file has a .xls extension but does not contain a valid Excel workbook');
    }
    return;
  }
  inspectCsv(buffer);
}

async function readXlsxMetadata(buffer: Buffer): Promise<DocumentMetadata> {
  inspectZipPackage(buffer);
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ArrayBuffer);
  } catch {
    throw badRequest('The .xlsx workbook is malformed or cannot be read');
  }

  const sheets = workbook.worksheets.map((worksheet) => worksheet.name);
  if (sheets.length === 0) throw badRequest('The .xlsx workbook contains no worksheets');
  if (sheets.length > 1000) throw badRequest('The .xlsx workbook contains too many worksheets');

  let rows = 0;
  let columns = 0;
  for (const worksheet of workbook.worksheets) {
    rows += worksheet.rowCount;
    columns = Math.max(columns, worksheet.columnCount);
  }
  if (rows === 0) throw badRequest('The .xlsx workbook contains no readable rows');

  return {
    format: 'xlsx',
    mimeType: DOCUMENT_MIME.xlsx,
    sheets,
    rows,
    columns,
    warnings: [],
  };
}

export async function parseDocumentMetadata(
  buffer: Buffer,
  format: DocumentFormat,
): Promise<DocumentMetadata> {
  try {
    if (format === 'pdf') {
      const metadata = await readPdfMetadata(buffer);
      return {
        format,
        mimeType: DOCUMENT_MIME.pdf,
        pages: metadata.pages,
        hasText: metadata.hasText,
        warnings: metadata.warnings,
      };
    }
    if (format === 'xlsx') return await readXlsxMetadata(buffer);
    if (format === 'xls') {
      const metadata = readXlsMetadata(buffer);
      return {
        format,
        mimeType: DOCUMENT_MIME.xls,
        sheets: metadata.sheets,
        warnings: [],
      };
    }
    const metadata = inspectCsv(buffer);
    return {
      format,
      mimeType: DOCUMENT_MIME.csv,
      rows: metadata.rows,
      columns: metadata.columns,
      delimiter: metadata.delimiter,
      hasText: metadata.hasText,
      warnings: metadata.warnings,
    };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw badRequest('The document could not be parsed safely');
  }
}
