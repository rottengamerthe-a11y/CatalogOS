import { badRequest } from '../../lib/errors.js';

/**
 * Minimal, read-only OLE2/BIFF8 metadata reader for legacy .xls workbooks.
 *
 * Phase 3A only needs to validate the container and list worksheets. Full cell
 * extraction stays out of this module so Phase 3B can add it without changing the
 * upload or job lifecycle. The parser never evals content and is bounded by the
 * caller's 50 MB upload limit plus the stream caps below.
 */

const OLE_SIGNATURE = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;
const MAX_FAT_SECTORS = 4096;
const MAX_DIRECTORY_ENTRIES = 4096;
const MAX_WORKBOOK_BYTES = 64 * 1024 * 1024;
const MAX_SHEETS = 1000;

export function isOleFile(buffer: Buffer): boolean {
  return buffer.length >= 512 && buffer.subarray(0, 8).equals(OLE_SIGNATURE);
}

interface DirectoryEntry {
  name: string;
  type: number;
  startSector: number;
  size: number;
}

interface CompoundFile {
  sectorSize: number;
  miniSectorSize: number;
  miniCutoff: number;
  fat: number[];
  miniFat: number[];
  miniStream: Buffer;
  entries: DirectoryEntry[];
}

function assertRange(buffer: Buffer, offset: number, length: number): void {
  if (offset < 0 || length < 0 || offset + length > buffer.length) {
    throw badRequest('The .xls file is truncated or corrupt');
  }
}

function u32(buffer: Buffer, offset: number): number {
  assertRange(buffer, offset, 4);
  return buffer.readUInt32LE(offset);
}

function sectorOffset(sector: number, sectorSize: number, fileLength: number): number {
  const offset = (sector + 1) * sectorSize;
  if (!Number.isSafeInteger(offset) || offset < sectorSize || offset >= fileLength) {
    throw badRequest('The .xls file contains an invalid sector reference');
  }
  return offset;
}

function readSector(buffer: Buffer, sector: number, sectorSize: number): Buffer {
  const offset = sectorOffset(sector, sectorSize, buffer.length);
  assertRange(buffer, offset, sectorSize);
  return buffer.subarray(offset, offset + sectorSize);
}

function readChain(
  start: number,
  fat: number[],
  buffer: Buffer,
  sectorSize: number,
  maxSectors: number,
): Buffer[] {
  const sectors: Buffer[] = [];
  const seen = new Set<number>();
  let current = start;
  while (current !== ENDOFCHAIN && current !== FREESECT) {
    if (current >= fat.length || seen.has(current) || sectors.length >= maxSectors) {
      throw badRequest('The .xls file contains a cyclic or oversized sector chain');
    }
    seen.add(current);
    sectors.push(readSector(buffer, current, sectorSize));
    current = fat[current]!;
  }
  return sectors;
}

function readCompoundFile(buffer: Buffer): CompoundFile {
  if (!isOleFile(buffer)) throw badRequest('The .xls file does not contain a valid OLE2 header');

  const sectorShift = buffer.readUInt16LE(0x1e);
  const miniSectorShift = buffer.readUInt16LE(0x20);
  if (sectorShift !== 9 && sectorShift !== 12) {
    throw badRequest('The .xls file uses an unsupported sector size');
  }
  if (miniSectorShift !== 6) {
    throw badRequest('The .xls file uses an unsupported mini-sector size');
  }

  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;
  const miniCutoff = u32(buffer, 0x38);
  const numFatSectors = u32(buffer, 0x2c);
  const firstDirectorySector = u32(buffer, 0x30);
  const firstMiniFatSector = u32(buffer, 0x3c);
  const numMiniFatSectors = u32(buffer, 0x40);
  const firstDifatSector = u32(buffer, 0x44);
  const numDifatSectors = u32(buffer, 0x48);

  if (numFatSectors === 0 || numFatSectors > MAX_FAT_SECTORS) {
    throw badRequest('The .xls file has an invalid FAT size');
  }

  const difat: number[] = [];
  for (let i = 0; i < 109; i++) {
    const sector = u32(buffer, 0x4c + i * 4);
    if (sector !== FREESECT && sector !== ENDOFCHAIN) difat.push(sector);
  }

  let difatSector = firstDifatSector;
  const seenDifat = new Set<number>();
  for (let i = 0; i < numDifatSectors; i++) {
    if (difatSector === ENDOFCHAIN || difatSector === FREESECT) break;
    if (seenDifat.has(difatSector) || i > MAX_FAT_SECTORS) {
      throw badRequest('The .xls file contains a corrupt DIFAT chain');
    }
    seenDifat.add(difatSector);
    const sector = readSector(buffer, difatSector, sectorSize);
    const entries = sectorSize / 4 - 1;
    for (let j = 0; j < entries; j++) {
      const value = sector.readUInt32LE(j * 4);
      if (value !== FREESECT && value !== ENDOFCHAIN) difat.push(value);
    }
    difatSector = sector.readUInt32LE(entries * 4);
  }

  const fat: number[] = [];
  for (const sector of difat) {
    const data = readSector(buffer, sector, sectorSize);
    for (let offset = 0; offset < sectorSize; offset += 4) fat.push(data.readUInt32LE(offset));
  }
  if (fat.length === 0) throw badRequest('The .xls file has no readable FAT');

  const directorySectors = readChain(firstDirectorySector, fat, buffer, sectorSize, MAX_DIRECTORY_ENTRIES);
  const directory = Buffer.concat(directorySectors);
  const entries: DirectoryEntry[] = [];

  for (let offset = 0; offset + 128 <= directory.length; offset += 128) {
    const type = directory[offset + 66]!;
    if (type === 0) continue;
    const nameLength = directory.readUInt16LE(offset + 64);
    const safeLength = Math.min(Math.max(nameLength, 0), 64);
    const name = directory
      .subarray(offset, offset + Math.max(0, safeLength - 2))
      .toString('utf16le')
      .replace(/\0.*$/, '');
    entries.push({
      name,
      type,
      startSector: directory.readUInt32LE(offset + 116),
      size: Number(directory.readBigUInt64LE(offset + 120)),
    });
    if (entries.length >= MAX_DIRECTORY_ENTRIES) break;
  }

  const root = entries.find((entry) => entry.type === 5);
  const miniFat: number[] = [];
  if (firstMiniFatSector !== ENDOFCHAIN && numMiniFatSectors > 0) {
    const miniFatSectors = readChain(firstMiniFatSector, fat, buffer, sectorSize, MAX_FAT_SECTORS * 8);
    const data = Buffer.concat(miniFatSectors);
    for (let offset = 0; offset + 4 <= data.length; offset += 4) miniFat.push(data.readUInt32LE(offset));
  }

  let miniStream = Buffer.alloc(0);
  if (root && root.size > 0 && root.startSector !== ENDOFCHAIN) {
    const rootSectors = readChain(
      root.startSector,
      fat,
      buffer,
      sectorSize,
      Math.ceil(root.size / sectorSize) + 1,
    );
    miniStream = Buffer.concat(rootSectors).subarray(0, root.size);
  }

  return { sectorSize, miniSectorSize, miniCutoff, fat, miniFat, miniStream, entries };
}

function readStream(file: CompoundFile, entry: DirectoryEntry, buffer: Buffer): Buffer {
  if (entry.size < 0 || entry.size > MAX_WORKBOOK_BYTES) {
    throw badRequest('The .xls workbook stream is too large to inspect safely');
  }
  if (entry.size === 0) return Buffer.alloc(0);

  if (entry.size >= file.miniCutoff) {
    const sectors = readChain(
      entry.startSector,
      file.fat,
      buffer,
      file.sectorSize,
      Math.ceil(entry.size / file.sectorSize) + 1,
    );
    return Buffer.concat(sectors).subarray(0, entry.size);
  }

  const chunks: Buffer[] = [];
  const seen = new Set<number>();
  const maxChunks = Math.ceil(entry.size / file.miniSectorSize);
  let current = entry.startSector;
  while (current !== ENDOFCHAIN && current !== FREESECT) {
    if (current >= file.miniFat.length || seen.has(current) || chunks.length >= maxChunks) {
      throw badRequest('The .xls workbook stream contains a corrupt mini-sector chain');
    }
    seen.add(current);
    const offset = current * file.miniSectorSize;
    if (offset + file.miniSectorSize > file.miniStream.length) {
      throw badRequest('The .xls workbook stream is truncated');
    }
    chunks.push(file.miniStream.subarray(offset, offset + file.miniSectorSize));
    current = file.miniFat[current]!;
  }
  return Buffer.concat(chunks).subarray(0, entry.size);
}

function readBiffSheetNames(workbook: Buffer): string[] {
  if (workbook.length < 8) throw badRequest('The .xls workbook is empty or truncated');
  const firstType = workbook.readUInt16LE(0);
  if (firstType !== 0x0809) throw badRequest('The .xls workbook does not contain a valid BIFF stream');

  const sheets: string[] = [];
  let offset = 0;
  while (offset + 4 <= workbook.length) {
    const type = workbook.readUInt16LE(offset);
    const length = workbook.readUInt16LE(offset + 2);
    offset += 4;
    if (offset + length > workbook.length) throw badRequest('The .xls workbook contains a truncated record');

    if (type === 0x002f) throw badRequest('This .xls workbook is password-protected');
    if (type === 0x0085) {
      if (length < 8) throw badRequest('The .xls workbook contains an invalid worksheet record');
      const data = workbook.subarray(offset, offset + length);
      const charCount = data[6]!;
      const flags = data[7]!;
      const byteCount = flags & 0x01 ? charCount * 2 : charCount;
      const nameBytes = data.subarray(8, 8 + byteCount);
      if (nameBytes.length !== byteCount) throw badRequest('The .xls workbook contains a truncated sheet name');
      const name = (flags & 0x01 ? nameBytes.toString('utf16le') : nameBytes.toString('latin1'))
        .replace(/[\u0000-\u001f\u007f]/g, '')
        .trim()
        .slice(0, 200);
      if (name) sheets.push(name);
      if (sheets.length > MAX_SHEETS) throw badRequest('The .xls workbook contains too many worksheets');
    }
    if (type === 0x000a && sheets.length > 0) break;
    offset += length;
  }

  if (sheets.length === 0) throw badRequest('The .xls workbook contains no readable worksheets');
  return sheets;
}

export function readXlsMetadata(buffer: Buffer): { sheets: string[] } {
  const file = readCompoundFile(buffer);
  const workbookEntry = file.entries.find(
    (entry) => entry.type === 2 && ['workbook', 'book'].includes(entry.name.toLowerCase()),
  );
  if (!workbookEntry) throw badRequest('The .xls file does not contain a Workbook stream');
  const workbook = readStream(file, workbookEntry, buffer);
  return { sheets: readBiffSheetNames(workbook) };
}
