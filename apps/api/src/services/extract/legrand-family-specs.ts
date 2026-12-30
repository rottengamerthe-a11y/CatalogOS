import { ATTRIBUTE_BY_KEY } from '@catalogos/shared';
import type { OrchestratorInputRow } from './pdf-entity-orchestrator.js';
import type { ExtractedField } from './types.js';

export interface LegrandSpecEntry {
  key: string;
  value: string;
  unit: string | null;
  rawValue: string;
  sourceRowIndex: number;
  sourceRowId: string;
  onlyWhenCurrentIn?: number[];
}

export interface LegrandRowSpecContext {
  breakingCapacity: LegrandSpecEntry | null;
  current: LegrandSpecEntry | null;
  polesByCol: Map<number, LegrandSpecEntry>;
}

export interface LegrandTableFamilySpecs {
  tableId: string;
  page: number;
  familySpecs: LegrandSpecEntry[];
  byRowId: Map<string, LegrandRowSpecContext>;
}

const ICU_HEADING_RE = /Breaking\s+capacity\s+Icu\s+(\d+(?:[.,]\d+)?)\s*kA\b/i;
const FOOTER_STOP_RE =
  /^(?:MCCBs\s+for\s+switching|Supplied\s+with|Can\s+be\s+fitted|Conform\s+to\s+IEC|Technical\s+characteristics|Dimensions\s*\(|Can\s+be\s+mounted|Communication\s+interface)/i;

function makeField(
  entry: LegrandSpecEntry,
  page: number,
  tableId: string,
  productRowIndex: number,
): ExtractedField | null {
  const def = ATTRIBUTE_BY_KEY[entry.key];
  if (!def) return null;
  return {
    key: def.key,
    label: def.label,
    group: def.group,
    unit: entry.unit,
    dataType: def.dataType,
    value: entry.value,
    rawValue: entry.rawValue,
    sourceContext: `${entry.rawValue} [spec row ${entry.sourceRowIndex + 1} -> product row ${productRowIndex + 1}]`.slice(0, 800),
    confidence: 0.9,
    locator: {
      page,
      sheet: tableId,
      row: entry.sourceRowIndex + 1,
    },
    extractionMethod: 'deterministic',
    conditionSignature: '',
  };
}

/**
 * Extract structured family-block, Icu group-heading, and In(A) sub-header specifications
 * from Legrand Main DPX MCCB ordering tables without altering table routing or other manufacturers.
 */
export function extractLegrandTableFamilySpecs(
  rows: OrchestratorInputRow[],
  page: number,
  tableId: string,
): LegrandTableFamilySpecs | null {
  if (rows.length < 4) return null;

  const hasCatNosHeader = rows.slice(0, 3).some((r) =>
    r.cells.some((c) => /\bcat\.?\s*nos\.?\b/i.test(c.text)),
  );
  if (!hasCatNosHeader) return null;

  const hasIcuOrIn = rows.some((r) =>
    r.cells.some((c) => ICU_HEADING_RE.test(c.text) || /\bIn\s*\(A\)/i.test(c.text)),
  );
  if (!hasIcuOrIn) return null;

  // Locate subheader row containing "In (A)" in any column and map preceding pole columns (e.g. 3P, 4P).
  let subheaderIdx = -1;
  let inColIdx: number | null = null;
  const polesByColIdx = new Map<number, '1' | '2' | '3' | '4'>();
  let hasInSubheader = false;
  for (const r of rows) {
    const inCell = r.cells.find((c) => /\bIn\s*\(A\)/i.test(c.text.trim()));
    if (inCell) {
      subheaderIdx = r.rowIndex;
      inColIdx = inCell.columnIndex;
      hasInSubheader = true;
      for (const c of r.cells) {
        if (c.columnIndex >= inColIdx) continue;
        const poleMatch = c.text.trim().match(/^([1-4])P\b/i);
        if (poleMatch) {
          polesByColIdx.set(c.columnIndex, poleMatch[1] as '1' | '2' | '3' | '4');
        }
      }
      break;
    }
  }

  const headerEndIdx = subheaderIdx >= 0 ? subheaderIdx : rows.length;
  const headerProseRows = rows
    .filter((r) => r.rowIndex < headerEndIdx)
    .map((r) => ({
      rowIndex: r.rowIndex,
      rowId: r.rowId,
      text: r.cells
        .filter((c) => c.columnIndex >= 2 || (r.rowIndex > 0 && c.text.trim().length > 0))
        .map((c) => c.text.trim())
        .filter(Boolean)
        .join(' '),
    }))
    .filter((r) => r.text.length > 0);

  // Join header prose lines while tracking character offsets back to source rowIndex/rowId.
  let joined = '';
  const spans: Array<{ start: number; end: number; rowIndex: number; rowId: string; text: string }> = [];
  for (const hr of headerProseRows) {
    if (joined.length > 0) joined += ' ';
    const start = joined.length;
    joined += hr.text;
    const end = joined.length;
    spans.push({ start, end, rowIndex: hr.rowIndex, rowId: hr.rowId, text: hr.text });
  }

  const findRowForOffset = (offset: number): { rowIndex: number; rowId: string } => {
    const hit = spans.find((s) => offset >= s.start && offset <= s.end) ?? spans[0]!;
    return { rowIndex: hit.rowIndex, rowId: hit.rowId };
  };

  const candidatesByKey = new Map<string, LegrandSpecEntry[]>();
  const addCandidate = (entry: LegrandSpecEntry) => {
    const list = candidatesByKey.get(entry.key) ?? [];
    list.push(entry);
    candidatesByKey.set(entry.key, list);
  };

  // 1. Thermal adjustment: "Thermal adjustable from 0,8 to 1 In"
  for (const m of joined.matchAll(/Thermal\s+adjustable\s+from\s+(\d+(?:[.,]\d+)?\s+to\s+\d+(?:[.,]\d+)?)\s*In\b/gi)) {
    const loc = findRowForOffset(m.index ?? 0);
    addCandidate({
      key: 'thermal_adjustment',
      value: m[1]!.replace(/\s+/g, ' ').trim(),
      unit: 'In',
      rawValue: m[0],
      sourceRowIndex: loc.rowIndex,
      sourceRowId: loc.rowId,
    });
  }

  // 2. Magnetic setting: "Magnetic fixed at 10 In (fixed at 400 A for In 16 A and 25 A)"
  for (const m of joined.matchAll(/Magnetic\s+fixed\s+at\s+(\d+(?:[.,]\d+)?)\s*In\b(?:\s*\(fixed\s+at\s+(\d+(?:[.,]\d+)?)\s*A\s+for\s+In\s+([^)]+)\))?/gi)) {
    const loc = findRowForOffset(m.index ?? 0);
    addCandidate({
      key: 'magnetic_setting',
      value: m[1]!.trim(),
      unit: 'In',
      rawValue: m[0],
      sourceRowIndex: loc.rowIndex,
      sourceRowId: loc.rowId,
    });
    if (m[2] && m[3]) {
      const currents = Array.from(m[3].matchAll(/\b(\d+(?:[.,]\d+)?)\s*A\b/gi)).map((cm) =>
        Number(cm[1]!.replace(',', '.')),
      );
      if (currents.length > 0 && currents.every(Number.isFinite)) {
        addCandidate({
          key: 'magnetic_setting_fixed_value',
          value: m[2].trim(),
          unit: 'A',
          rawValue: `fixed at ${m[2].trim()} A for In ${m[3].trim()}`,
          sourceRowIndex: loc.rowIndex,
          sourceRowId: loc.rowId,
          onlyWhenCurrentIn: currents,
        });
      }
    }
  }

  // 3. Earth leakage display, sensitivity, tripping delay, and condition
  for (const m of joined.matchAll(/Equipped\s+with\s+earth\s+leakage\s+module\s+with\s+(LCD\s+screen)\b/gi)) {
    const loc = findRowForOffset(m.index ?? 0);
    addCandidate({
      key: 'earth_leakage_module_display',
      value: m[1]!.replace(/\s+/g, ' ').trim(),
      unit: null,
      rawValue: m[0],
      sourceRowIndex: loc.rowIndex,
      sourceRowId: loc.rowId,
    });
  }
  for (const m of joined.matchAll(/Adjustable\s+sensitivity:\s*([0-9.,\s-]+?)\s*A\b/gi)) {
    const loc = findRowForOffset(m.index ?? 0);
    addCandidate({
      key: 'earth_leakage_sensitivity',
      value: m[1]!.replace(/\s+/g, ' ').trim(),
      unit: 'A',
      rawValue: m[0],
      sourceRowIndex: loc.rowIndex,
      sourceRowId: loc.rowId,
    });
  }
  for (const m of joined.matchAll(/Adjustable\s+tripping:\s*([0-9.,\s-]+?)\s*s\b(?:\s*\(([^)]+)\))?/gi)) {
    const loc = findRowForOffset(m.index ?? 0);
    addCandidate({
      key: 'earth_leakage_tripping_delay',
      value: m[1]!.replace(/\s+/g, ' ').trim(),
      unit: 's',
      rawValue: m[0],
      sourceRowIndex: loc.rowIndex,
      sourceRowId: loc.rowId,
    });
    if (m[2]) {
      addCandidate({
        key: 'earth_leakage_delay_condition',
        value: m[2].replace(/\s+/g, ' ').trim(),
        unit: null,
        rawValue: m[2].trim(),
        sourceRowIndex: loc.rowIndex,
        sourceRowId: loc.rowId,
      });
    }
  }

  // 4. Energy metering / electronic trip unit specs (P32-T0, P32-T1)
  for (const m of joined.matchAll(/\b(?:Ir|lr)\s+adjustable\s+from\s+(\d+(?:[.,]\d+)?\s+to\s+\d+(?:[.,]\d+)?\s*x\s*(?:In|ln))\b/gi)) {
    const loc = findRowForOffset(m.index ?? 0);
    addCandidate({
      key: 'Ir',
      value: m[1]!.replace(/\bx\s*ln\b/i, 'x In').replace(/\s+/g, ' ').trim(),
      unit: null,
      rawValue: m[0],
      sourceRowIndex: loc.rowIndex,
      sourceRowId: loc.rowId,
    });
  }
  for (const m of joined.matchAll(/\bTr\s+adjustable\s+from\s+(\d+(?:[.,]\d+)?\s+to\s+\d+(?:[.,]\d+)?)\s*s\b/gi)) {
    const loc = findRowForOffset(m.index ?? 0);
    addCandidate({
      key: 'Tr',
      value: m[1]!.replace(/\s+/g, ' ').trim(),
      unit: 's',
      rawValue: m[0],
      sourceRowIndex: loc.rowIndex,
      sourceRowId: loc.rowId,
    });
  }
  for (const m of joined.matchAll(/\b(?:Isd|lsd)\s+adjustable\s+from\s+(\d+(?:[.,]\d+)?\s+to\s+\d+(?:[.,]\d+)?\s*x\s*(?:Ir|lr))\b/gi)) {
    const loc = findRowForOffset(m.index ?? 0);
    addCandidate({
      key: 'Isd',
      value: m[1]!.replace(/\bx\s*lr\b/i, 'x Ir').replace(/\s+/g, ' ').trim(),
      unit: null,
      rawValue: m[0],
      sourceRowIndex: loc.rowIndex,
      sourceRowId: loc.rowId,
    });
  }
  for (const m of joined.matchAll(/\bTsd\s+adjustable\s+from\s+(\d+(?:[.,]\d+)?\s+to\s+\d+(?:[.,]\d+)?)\s*s\b/gi)) {
    const loc = findRowForOffset(m.index ?? 0);
    addCandidate({
      key: 'Tsd',
      value: m[1]!.replace(/\s+/g, ' ').trim(),
      unit: 's',
      rawValue: m[0],
      sourceRowIndex: loc.rowIndex,
      sourceRowId: loc.rowId,
    });
  }
  for (const m of joined.matchAll(/Integrated\s+energy\s+metering\s+central\s+unit\s+with\s+LCD\s+screen;\s*([^.;]+?)(?=\s+Breaking\s+capacity\b|[.;]|$)/gi)) {
    const loc = findRowForOffset(m.index ?? 0);
    addCandidate({
      key: 'energy_metering_functions',
      value: m[1]!.replace(/\s+/g, ' ').trim(),
      unit: null,
      rawValue: m[0],
      sourceRowIndex: loc.rowIndex,
      sourceRowId: loc.rowId,
    });
  }

  // Conflict guard: keep only keys whose extracted candidates agree on value+unit.
  const familySpecs: LegrandSpecEntry[] = [];
  for (const [, entries] of candidatesByKey.entries()) {
    const distinct = new Set(entries.map((e) => `${e.value}::${e.unit ?? ''}`));
    if (distinct.size === 1) {
      familySpecs.push(entries[0]!);
    }
  }

  // 5. Walk rows in order to track active Icu group heading and In(A) row ratings.
  const byRowId = new Map<string, LegrandRowSpecContext>();
  let activeIcu: LegrandSpecEntry | null = null;
  let stopped = false;

  for (const r of rows) {
    const rowText = r.cells.map((c) => c.text.trim()).filter(Boolean).join(' ');
    if (r.rowIndex > headerEndIdx && FOOTER_STOP_RE.test(rowText)) {
      stopped = true;
      activeIcu = null;
      continue;
    }
    if (stopped) continue;

    const icuMatch = rowText.match(ICU_HEADING_RE);
    if (icuMatch) {
      activeIcu = {
        key: 'breaking_capacity',
        value: icuMatch[1]!.replace(',', '.').trim(),
        unit: 'kA',
        rawValue: icuMatch[0],
        sourceRowIndex: r.rowIndex,
        sourceRowId: r.rowId,
      };
      continue;
    }

    if (r.rowIndex <= headerEndIdx) continue;

    let rowCurrent: LegrandSpecEntry | null = null;
    if (hasInSubheader && inColIdx !== null) {
      const inText = r.cells.find((c) => c.columnIndex === inColIdx)?.text.trim() ?? '';
      // Strip optional 6-digit spaced SKU prefix (e.g. "420 010 16" -> "16")
      const withoutSku = inText.replace(/^\d{3}\s+\d{3}\s+/, '').trim();
      const curMatch = withoutSku.match(/^(\d{1,4})$/);
      if (curMatch) {
        const num = Number(curMatch[1]);
        if (Number.isFinite(num) && num >= 1 && num <= 6300) {
          rowCurrent = {
            key: 'current',
            value: String(num),
            unit: 'A',
            rawValue: `${num} A`,
            sourceRowIndex: r.rowIndex,
            sourceRowId: r.rowId,
          };
        }
      }
    }

    const polesByCol = new Map<number, LegrandSpecEntry>();
    for (const [colIdx, poleVal] of polesByColIdx.entries()) {
      polesByCol.set(colIdx, {
        key: 'poles',
        value: poleVal,
        unit: null,
        rawValue: `${poleVal}P`,
        sourceRowIndex: subheaderIdx,
        sourceRowId: rows[subheaderIdx]?.rowId ?? r.rowId,
      });
    }

    byRowId.set(r.rowId, {
      breakingCapacity: activeIcu,
      current: rowCurrent,
      polesByCol,
    });
  }

  return { tableId, page, familySpecs, byRowId };
}

/**
 * Attach verified Legrand Main family-block, group-heading, and sub-header attributes
 * to a product without duplicating or overriding existing row-level fields.
 */
export function applyLegrandFamilySpecsToFields(
  specs: LegrandTableFamilySpecs | null,
  anchorRowId: string,
  anchorRowIndex: number,
  skuColumnIndex: number | null,
  fieldsByKey: Map<string, ExtractedField>,
): void {
  if (!specs) return;
  const rowCtx = specs.byRowId.get(anchorRowId);
  if (!rowCtx) return;

  const tryAdd = (entry: LegrandSpecEntry | null) => {
    if (!entry) return;
    if (fieldsByKey.has(entry.key)) return;
    const f = makeField(entry, specs.page, specs.tableId, anchorRowIndex);
    if (f) fieldsByKey.set(entry.key, f);
  };

  tryAdd(rowCtx.current);
  if (skuColumnIndex !== null) {
    tryAdd(rowCtx.polesByCol.get(skuColumnIndex) ?? null);
  }
  tryAdd(rowCtx.breakingCapacity);

  const productCurrent = Number(fieldsByKey.get('current')?.value ?? NaN);
  for (const fSpec of specs.familySpecs) {
    if (fSpec.onlyWhenCurrentIn && (!Number.isFinite(productCurrent) || !fSpec.onlyWhenCurrentIn.includes(productCurrent))) {
      continue;
    }
    tryAdd(fSpec);
  }
}
