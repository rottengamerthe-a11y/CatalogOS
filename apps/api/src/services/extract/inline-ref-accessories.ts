import { ATTRIBUTE_BY_KEY } from '@catalogos/shared';
import type { OrchestratorInputCell, OrchestratorInputRow } from './pdf-entity-orchestrator.js';
import type { ExtractedField } from './types.js';

export interface InlineRefMatch {
  sku: string;
  columnIndex: number;
  cellId: string | null;
  rawMatch: string;
}

const INLINE_REF_MARKER_RE =
  /\b(?:ref\.?|cat\.?\s*no\.?|cat\.no\.?|part\s*no\.?|order(?:ing)?\s*no\.?|art\.?\s*no\.?)\s*(?::|\.)?\s*/gi;

const CROSS_REF_PROSE_BEFORE_RE =
  /\b(?:see|refer\s+to|compatible\s+with|used\s+with|for\s+use\s+with|replaces|instead\s+of|please\s+refer)\s*$/i;

const SPACED_NUMERIC_SKU_RE = /^(\d{1,2}\s+\d{3}\s+\d{2,3}|\d{3}\s+\d{3})\b/;
const ALPHANUMERIC_SKU_RE = /^([A-Z0-9][A-Z0-9._/-]{3,24})\b/i;

const NON_SKU_AFTER_REF_RE =
  /^(?:IEC\d*|EN\d+|UL\d*|IP\d{2}|p\.\s*\d+|\d+(?:[.,]\d+)?\s*(?:A|V|VA|W|kA|kW|ms|mm|kg|Hz))$/i;

/**
 * Extracts explicit inline catalog-reference SKUs (e.g. `ref. 4 210 12`, `Cat. No. AB-101`)
 * from a single table cell while guarding against narrative cross-references.
 */
export function extractInlineRefMatchesFromCell(
  cellText: string,
  columnIndex: number,
  cellId: string | null,
  prevCellText?: string,
): InlineRefMatch[] {
  const text = cellText.trim();
  if (!text) return [];

  const matches: InlineRefMatch[] = [];
  const seen = new Set<string>();

  for (const m of text.matchAll(INLINE_REF_MARKER_RE)) {
    const markerIdx = m.index ?? 0;
    const before = markerIdx > 0 ? text.slice(Math.max(0, markerIdx - 40), markerIdx) : (prevCellText ?? '');
    if (CROSS_REF_PROSE_BEFORE_RE.test(before.trim())) continue;

    const after = text.slice(markerIdx + m[0].length).trim();
    if (!after) continue;

    let sku: string | null = null;
    const numM = after.match(SPACED_NUMERIC_SKU_RE);
    if (numM) {
      sku = numM[1]!.replace(/\s+/g, ' ').trim();
    } else {
      const alphaM = after.match(ALPHANUMERIC_SKU_RE);
      if (alphaM) {
        const candidate = alphaM[1]!.trim();
        if (/\d/.test(candidate) && !NON_SKU_AFTER_REF_RE.test(candidate)) {
          sku = candidate;
        }
      }
    }

    if (sku && !seen.has(sku)) {
      seen.add(sku);
      matches.push({
        sku,
        columnIndex,
        cellId,
        rawMatch: `${m[0].trim()} ${sku}`.trim(),
      });
    }
  }

  return matches;
}

/**
 * Extracts all inline-reference SKU matches across a PASSTHROUGH_ONLY row,
 * checking every cell regardless of row role.
 */
export function extractInlineRefMatchesFromRow(row: OrchestratorInputRow): InlineRefMatch[] {
  const sortedCells = [...row.cells].sort((a, b) => a.columnIndex - b.columnIndex);
  const out: InlineRefMatch[] = [];
  for (let i = 0; i < sortedCells.length; i++) {
    const cell = sortedCells[i]!;
    const prevText = i > 0 ? sortedCells[i - 1]!.text : '';
    const hits = extractInlineRefMatchesFromCell(cell.text, cell.columnIndex, cell.cellId ?? null, prevText);
    out.push(...hits);
  }
  return out;
}

function cleanBulletDesc(text: string): string {
  return text
    .replace(/^[\s•▪‣◦\-–—*]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isShortSpecOnlyDesc(text: string): boolean {
  const t = cleanBulletDesc(text);
  if (!t) return true;
  if (/^\d+(?:[.,÷–—/-]\d+)*\s*(?:V|Vac|Vdc|VAC|VDC|A|VA|W|ms|mm²?)(?:\s+and\s+(?:ac|dc))?$/i.test(t)) {
    return true;
  }
  if (/^(?:section\s*\(mm²?\)\*?|min\s+cross|max\s+cross|operator)$/i.test(t)) {
    return true;
  }
  return false;
}

/**
 * Collects the local description cells for an inline `ref.` cell at `skuColIdx`,
 * strictly bounded to the same column band (stopping at any earlier `ref.` cell
 * or wide column-band gap).
 */
export function extractLocalBandDescriptionAndHeaders(
  anchorRow: OrchestratorInputRow,
  skuColIdx: number,
  tableRows: OrchestratorInputRow[],
): {
  localDesc: string;
  subsectionHeading: string | null;
  subsectionContextLines: string[];
} {
  const sortedCells = [...anchorRow.cells].sort((a, b) => a.columnIndex - b.columnIndex);
  const refColIndices = new Set<number>();
  for (const c of sortedCells) {
    if (extractInlineRefMatchesFromCell(c.text, c.columnIndex, c.cellId ?? null).length > 0) {
      refColIndices.add(c.columnIndex);
    }
  }

  let bandStartCol = 0;
  for (const rc of refColIndices) {
    if (rc < skuColIdx && rc + 1 > bandStartCol) {
      bandStartCol = rc + 1;
    }
  }

  // Walk backward from skuColIdx - 1 to bandStartCol; stop on a >= 2-column empty gap
  // after we already found a local description cell (prevents 2-column bleed).
  const localCells: OrchestratorInputCell[] = [];
  let lastPopulatedCol = skuColIdx;
  for (let i = sortedCells.length - 1; i >= 0; i--) {
    const c = sortedCells[i]!;
    if (c.columnIndex >= skuColIdx || c.columnIndex < bandStartCol) continue;
    const t = c.text.trim();
    if (!t) continue;
    if (localCells.length > 0 && lastPopulatedCol - c.columnIndex >= 2) {
      break;
    }
    localCells.unshift(c);
    lastPopulatedCol = c.columnIndex;
  }

  const localDesc = localCells.map((c) => cleanBulletDesc(c.text)).filter(Boolean).join(' ');
  const minBandCol = localCells.length > 0 ? Math.min(...localCells.map((c) => c.columnIndex)) : Math.max(bandStartCol, skuColIdx - 2);

  // Look upward in the same horizontal column band for subsection headings / specs
  const subsectionContextLines: string[] = [];
  let subsectionHeading: string | null = null;
  const maxLookback = 12;
  const minRowIdx = Math.max(0, anchorRow.rowIndex - maxLookback);

  const aboveRows = tableRows
    .filter((r) => r.rowIndex < anchorRow.rowIndex && r.rowIndex >= minRowIdx)
    .sort((a, b) => b.rowIndex - a.rowIndex);

  for (const r of aboveRows) {
    const bandCells = r.cells.filter(
      (c) => c.columnIndex >= minBandCol - 1 && c.columnIndex <= skuColIdx && c.text.trim().length > 0,
    );
    if (bandCells.length === 0) continue;
    const bandText = bandCells.map((c) => c.text.trim()).join(' ').replace(/\s+/g, ' ').trim();
    if (!bandText) continue;

    // Stop once we cross into an earlier ref.-bearing item's subsection
    if (bandCells.some((c) => extractInlineRefMatchesFromCell(c.text, c.columnIndex, c.cellId ?? null).length > 0)) {
      if (subsectionContextLines.length > 0) break;
      continue;
    }

    const cleaned = cleanBulletDesc(bandText);
    // Stop once we hit a subsection heading (bulleted or colon-terminated)
    // or a numbered major section heading (e.g. "8.1 Releases").
    // Never bleed a previous subsection's Maximum power / specs across a heading boundary.
    const isSubsectionBoundary =
      /^[•▪‣◦\-–—*]/.test(bandText) ||
      /:\s*$/.test(cleaned) ||
      /^\d+\.\d+\s+[A-Z]/.test(cleaned);

    subsectionContextLines.push(cleaned);

    if (!subsectionHeading && !/^(?:maximum\s+power|opening\s+time)/i.test(cleaned)) {
      subsectionHeading = cleaned;
    }

    if (isSubsectionBoundary) {
      break;
    }
  }

  return { localDesc, subsectionHeading, subsectionContextLines };
}

function makeInlineField(
  key: string,
  value: string,
  unit: string | null,
  rawValue: string,
  sourceContext: string,
  page: number,
  tableId: string,
  row: number,
  customMeta?: { label: string; group: ExtractedField['group']; dataType: 'string' | 'number' },
): ExtractedField | null {
  const def = ATTRIBUTE_BY_KEY[key];
  const label = def?.label ?? customMeta?.label;
  const group: ExtractedField['group'] | undefined = def?.group ?? customMeta?.group;
  const dataType = def?.dataType ?? customMeta?.dataType;
  if (!label || !group || !dataType) return null;
  return {
    key,
    label,
    group,
    unit,
    dataType,
    value,
    rawValue,
    sourceContext: sourceContext.slice(0, 800),
    confidence: 0.88,
    locator: { page, sheet: tableId, row },
    extractionMethod: 'deterministic',
    conditionSignature: '',
  };
}

/**
 * Extracts clean item name and high-precision attributes for an inline-reference
 * accessory entity strictly from its local column band and immediate subsection headers.
 */
export function buildInlineRefAccessoryDetails(
  sku: string,
  anchorRow: OrchestratorInputRow,
  skuColIdx: number,
  tableRows: OrchestratorInputRow[],
  page: number,
  tableId: string,
): {
  name: string;
  attributes: ExtractedField[];
  evidenceContext: string;
} {
  const { localDesc, subsectionHeading, subsectionContextLines } = extractLocalBandDescriptionAndHeaders(
    anchorRow,
    skuColIdx,
    tableRows,
  );

  let name = localDesc;
  if (isShortSpecOnlyDesc(localDesc) && subsectionHeading) {
    const cleanSub = subsectionHeading.replace(/^\d+\.\d+\s+/, '').replace(/:$/, '').trim();
    name = localDesc ? `${cleanSub} — ${localDesc}` : cleanSub;
  }
  if (!name) name = `Accessory ${sku}`;
  name = name.slice(0, 120);

  const evidenceContext = `${localDesc ? `${localDesc} | ` : ''}ref. ${sku}`.slice(0, 800);
  const rowNum = anchorRow.rowIndex + 1;
  const fields: ExtractedField[] = [];
  const seenKeys = new Set<string>();

  const addField = (f: ExtractedField | null) => {
    if (!f || seenKeys.has(f.key)) return;
    seenKeys.add(f.key);
    fields.push(f);
  };

  // 1. Voltage rating from local description only (avoid VA power confusion)
  if (localDesc) {
    const vMatch = localDesc.match(
      /\b(\d+(?:[.,]\d+)?(?:\s*[÷–—/-]\s*\d+(?:[.,]\d+)?)?\s*V(?!A\b)(?:\s*(?:ac|dc|AC|DC))?(?:\s+and\s+(?:ac|dc))?)/i,
    );
    if (vMatch) {
      const rawV = vMatch[1]!.replace(/\s+/g, ' ').trim();
      addField(makeInlineField('voltage', rawV, 'V', rawV, evidenceContext, page, tableId, rowNum));
    }
  }

  // 2. Explicit accessory current (e.g. "3A", "5 A") from local description only
  if (localDesc) {
    const cMatch = localDesc.match(/\b(\d+(?:[.,]\d+)?)\s*A\b/);
    if (cMatch) {
      addField(makeInlineField('current', cMatch[1]!.replace(',', '.'), 'A', `${cMatch[1]!} A`, evidenceContext, page, tableId, rowNum));
    }
  }

  // 3. Explicit single poles (1P..4P) from local description; skip compound ranges like "3P/4P"
  if (localDesc) {
    const isCompoundPole = /\b[1-4]\s*P\s*\/\s*[1-4]\s*P\b/i.test(localDesc);
    if (!isCompoundPole) {
      const pMatch = localDesc.match(/\b([1-4])\s*P\b/i);
      if (pMatch) {
        addField(makeInlineField('poles', pMatch[1]!, null, `${pMatch[1]!}P`, evidenceContext, page, tableId, rowNum));
      }
    }
  }

  // 4. Explicit pack quantity (e.g. "set of 3", "pack of 10") normalized to numeric count
  if (localDesc) {
    const pkMatch = localDesc.match(/\b((?:set|pack|box|lot|bag)\s+of\s+(\d+))\b/i);
    if (pkMatch) {
      const rawPk = pkMatch[1]!.trim();
      const numPk = pkMatch[2]!.trim();
      addField(
        makeInlineField('pack_quantity', numPk, null, rawPk, evidenceContext, page, tableId, rowNum, {
          label: 'Pack quantity',
          group: 'commercial',
          dataType: 'string',
        }),
      );
    }
  }

  // 5. IP rating, explicitly-labeled opening_time, and explicitly-labeled maximum_power
  // strictly from local description or unbroken same-column subsection context.
  const bandSources = [localDesc, ...subsectionContextLines].filter(Boolean);
  for (const src of bandSources) {
    if (!seenKeys.has('ip_rating')) {
      const ipM = src.match(/\b(IP\s*\d{2}[A-Z]?)\b/i);
      if (ipM) {
        const rawIp = ipM[1]!.replace(/\s+/g, '').toUpperCase();
        addField(
          makeInlineField('ip_rating', rawIp, null, rawIp, src, page, tableId, rowNum, {
            label: 'IP rating',
            group: 'mechanical',
            dataType: 'string',
          }),
        );
      }
    }
    if (!seenKeys.has('opening_time')) {
      const otM = src.match(/\bopening\s+time\s*[:=]?\s*([<>≤≥]?\s*\d+(?:[.,]\d+)?\s*ms)\b/i);
      if (otM) {
        const rawOt = otM[1]!.replace(/\s+/g, ' ').trim();
        addField(
          makeInlineField('opening_time', rawOt, 'ms', rawOt, src, page, tableId, rowNum, {
            label: 'Opening time',
            group: 'electrical',
            dataType: 'string',
          }),
        );
      }
    }
    if (!seenKeys.has('maximum_power')) {
      const mpM = src.match(/\bmaximum\s+power\s*[:=]?\s*(\d+(?:[.,]\d+)?\s*VA(?:\s*\/\s*W)?)\b/i);
      if (mpM) {
        const rawMp = mpM[1]!.replace(/\s+/g, ' ').trim();
        addField(
          makeInlineField('maximum_power', rawMp, null, rawMp, src, page, tableId, rowNum, {
            label: 'Maximum power',
            group: 'electrical',
            dataType: 'string',
          }),
        );
      }
    }
  }

  return { name, attributes: fields, evidenceContext };
}
