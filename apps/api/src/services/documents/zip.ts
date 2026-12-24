import { badRequest } from '../../lib/errors.js';

/**
 * Inspect a ZIP container without decompressing it. XLSX files are ZIP archives;
 * this prevents a small upload from expanding into an unbounded workbook and
 * verifies the package actually looks like an Excel workbook.
 */

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const MAX_ENTRIES = 10_000;
const MAX_TOTAL_UNCOMPRESSED = 256 * 1024 * 1024;
const MAX_ENTRY_UNCOMPRESSED = 128 * 1024 * 1024;
const REQUIRED_ENTRIES = ['[Content_Types].xml', 'xl/workbook.xml'];

export interface ZipInspection {
  entries: string[];
  compressedBytes: number;
  uncompressedBytes: number;
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  const minimum = Math.max(0, buffer.length - 65_557);
  for (let offset = buffer.length - 22; offset >= minimum; offset--) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset;
  }
  throw badRequest('The .xlsx file is not a valid ZIP package');
}

function safeEntryName(name: string): string {
  const normalised = name.replace(/\\/g, '/');
  if (
    !normalised ||
    normalised.startsWith('/') ||
    normalised.split('/').some((part) => part === '..') ||
    normalised.includes('\0')
  ) {
    throw badRequest('The .xlsx package contains an unsafe entry name');
  }
  return normalised;
}

export function inspectZipPackage(buffer: Buffer): ZipInspection {
  if (buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50) {
    throw badRequest('The .xlsx file is not a valid ZIP package');
  }
  const eocd = findEndOfCentralDirectory(buffer);
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);

  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw badRequest('ZIP64 workbooks are not supported');
  }
  if (totalEntries === 0 || totalEntries > MAX_ENTRIES) {
    throw badRequest('The .xlsx package contains an invalid number of entries');
  }
  if (centralOffset + centralSize > buffer.length) {
    throw badRequest('The .xlsx package has a truncated central directory');
  }

  const entries: string[] = [];
  let compressedBytes = 0;
  let uncompressedBytes = 0;
  let offset = centralOffset;

  for (let index = 0; index < totalEntries; index++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
      throw badRequest('The .xlsx package has a corrupt central directory');
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const compressed = buffer.readUInt32LE(offset + 20);
    const uncompressed = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const next = offset + 46 + nameLength + extraLength + commentLength;
    if (next > buffer.length) throw badRequest('The .xlsx package has a truncated entry header');
    if (flags & 0x01) throw badRequest('Encrypted .xlsx workbooks are not supported');
    if (uncompressed > MAX_ENTRY_UNCOMPRESSED) {
      throw badRequest('The .xlsx package contains an entry that is too large to inspect safely');
    }

    const name = safeEntryName(buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'));
    entries.push(name);
    compressedBytes += compressed;
    uncompressedBytes += uncompressed;
    if (uncompressedBytes > MAX_TOTAL_UNCOMPRESSED) {
      throw badRequest('The .xlsx package expands beyond the safe processing limit');
    }
    offset = next;
  }

  for (const required of REQUIRED_ENTRIES) {
    if (!entries.includes(required)) {
      throw badRequest('The .xlsx package is missing its workbook structure');
    }
  }

  return { entries, compressedBytes, uncompressedBytes };
}
