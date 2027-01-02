import { ATTRIBUTE_BY_KEY } from '@catalogos/shared';
import { buildConditionSignature } from '../persistence-consolidation.js';
import type { OrchestratorInputRow } from './pdf-entity-orchestrator.js';
import type { ColumnClassification } from './pdf-table-classifier.js';
import { isStrongPartNumberToken } from './pdf-table-classifier.js';
import type { ExtractedField } from './types.js';

export interface BannerSpecCandidate {
  key: 'breaking_capacity' | 'trip_unit';
  value: string;
  unit: string | null;
  rawValue: string;
  sourcePage: number;
  sourceTableId: string;
  sourceRowIndex: number; // 0-based
  pole?: string;
  conditions?: Record<string, string>;
  conditionSignature?: string;
}

export interface TableBannerSpecs {
  tableId: string;
  page: number;
  breakingCapacity: BannerSpecCandidate | null;
  breakingCapacitiesByPole?: Map<string, BannerSpecCandidate>;
  tripUnit: BannerSpecCandidate | null;
}

export interface BannerConditionContextInput {
  text: string;
  page: number;
  sourceTableId?: string;
  row?: number; // 1-based
}

const BANNER_KA_RE = /(?<![~≈<>±\d.])(\d+(?:[.,]\d+)?)\s*kA\b/gi;
const BANNER_POLE_KA_RE = /\b([1-4])\s*P\s+(\d+(?:[.,]\d+)?)\s*kA\b/gi;
const BANNER_TRIP_UNIT_RE = /\bWith\s+([a-z][a-z\s-]{2,35}?)\s+trip\s+unit\b/i;
const BANNER_VOLTAGE_RE = /\b(\d+(?:\s*\/\s*\d+)?\s*V(?:AC|DC|~)?)\b/i;

/**
 * Expand compact family slashes like "EZC100/125H" into ["EZC100H", "EZC125H"].
 */
function expandBannerFamilyPrefixes(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b([A-Z]{2,6})(\d{2,4})\/(\d{2,4})([A-Z]?)\b/g)) {
    const [, alpha, n1, n2, suffix] = m;
    out.push(`${alpha}${n1}${suffix ?? ''}`, `${alpha}${n2}${suffix ?? ''}`);
  }
  for (const m of text.matchAll(/\b([A-Z]{2,6}\d{2,4}[A-Z]?)\b/g)) {
    out.push(m[1]!);
  }
  return Array.from(new Set(out));
}

function skuMatchesBannerFamily(skus: string[], bannerText: string): boolean {
  const prefixes = expandBannerFamilyPrefixes(bannerText);
  if (prefixes.length === 0 || skus.length === 0) return true;
  return skus.some((sku) => {
    if (!sku) return false;
    const normSku = sku.replace(/\s+/g, '').toUpperCase();
    return prefixes.some((p) => normSku.startsWith(p.toUpperCase()));
  });
}

/**
 * Extract bounded pre-data-row banner specifications (`breaking_capacity`, `trip_unit`)
 * from a table's own header rows (strictly before the first SKU data row) or from a
 * validated preceding banner context.
 */
export function extractTableBannerSpecs(
  rows: OrchestratorInputRow[],
  colClassByIdx: Map<number, ColumnClassification>,
  page: number,
  tableId: string,
  inheritedBanner: BannerConditionContextInput | null,
  acceptedSkus: string[],
): TableBannerSpecs {
  // 1. Find the earliest row containing a verified/strong SKU token (hard boundary).
  let firstDataRowIdx = rows.length;
  for (const r of rows) {
    const hasSkuCell = r.cells.some((c) => {
      const t = c.text.trim();
      if (!t) return false;
      const role = colClassByIdx.get(c.columnIndex)?.role;
      return (role === 'sku' || role === 'ambiguous') && isStrongPartNumberToken(t);
    });
    if (hasSkuCell) {
      firstDataRowIdx = r.rowIndex;
      break;
    }
  }

  const preDataRows = rows.filter((r) => r.rowIndex < firstDataRowIdx);

  const bcCandidates: BannerSpecCandidate[] = [];
  const poleScopedBcCandidates: BannerSpecCandidate[] = [];
  const tuCandidates: BannerSpecCandidate[] = [];

  const scanText = (
    text: string,
    srcPage: number,
    srcTableId: string,
    srcRowIndex: number,
  ) => {
    const trimmed = text.trim();
    if (!trimmed || trimmed.split(/\s+/).length > 14) return;
    // Skip Legrand Main "Breaking capacity Icu ..." rows (handled by legrand-family-specs)
    if (/\bBreaking\s+capacity\s+Icu\b/i.test(trimmed)) return;

    const vMatch = trimmed.match(BANNER_VOLTAGE_RE);
    const voltage = vMatch ? vMatch[1]!.replace(/\s+/g, ' ').trim() : null;

    const allKa = Array.from(trimmed.matchAll(BANNER_KA_RE));
    const poleKa = Array.from(trimmed.matchAll(BANNER_POLE_KA_RE));
    const distinctPoles = new Set(poleKa.map((m) => `${m[1]!}P`));
    const isCleanlyPoleScoped =
      allKa.length >= 2 &&
      poleKa.length === allKa.length &&
      distinctPoles.size === poleKa.length;

    if (isCleanlyPoleScoped) {
      for (const m of poleKa) {
        const pole = `${m[1]!}P`;
        const val = m[2]!.replace(',', '.');
        const conds = voltage ? { voltage } : undefined;
        poleScopedBcCandidates.push({
          key: 'breaking_capacity',
          value: val,
          unit: 'kA',
          rawValue: trimmed,
          sourcePage: srcPage,
          sourceTableId: srcTableId,
          sourceRowIndex: srcRowIndex,
          pole,
          ...(conds ? { conditions: conds, conditionSignature: buildConditionSignature(conds) } : {}),
        });
      }
    } else {
      for (const m of allKa) {
        const val = m[1]!.replace(',', '.');
        const conds = voltage ? { voltage } : undefined;
        bcCandidates.push({
          key: 'breaking_capacity',
          value: val,
          unit: 'kA',
          rawValue: trimmed,
          sourcePage: srcPage,
          sourceTableId: srcTableId,
          sourceRowIndex: srcRowIndex,
          ...(conds ? { conditions: conds, conditionSignature: buildConditionSignature(conds) } : {}),
        });
      }
    }

    const tuMatch = trimmed.match(BANNER_TRIP_UNIT_RE);
    if (tuMatch) {
      const baseType = tuMatch[1]!.replace(/\s+/g, ' ').trim().toLowerCase();
      tuCandidates.push({
        key: 'trip_unit',
        value: baseType,
        unit: null,
        rawValue: tuMatch[0]!.trim(),
        sourcePage: srcPage,
        sourceTableId: srcTableId,
        sourceRowIndex: srcRowIndex,
      });
    }
  };

  for (const r of preDataRows) {
    // Only scan single-cell or col-0 banner/title rows (not multi-column matrix kA sub-headers).
    const nonEmptyCells = r.cells.filter((c) => c.text.trim().length > 0);
    if (nonEmptyCells.length !== 1 || nonEmptyCells[0]!.columnIndex > 0) continue;
    scanText(nonEmptyCells[0]!.text, page, tableId, r.rowIndex);
  }

  // Fallback to validated inherited banner context only when own pre-data rows lacked that spec
  // and SKU prefixes align with any family token in the inherited banner.
  if (inheritedBanner && skuMatchesBannerFamily(acceptedSkus, inheritedBanner.text)) {
    const srcTableId = inheritedBanner.sourceTableId ?? tableId;
    const srcRowIndex = inheritedBanner.row ? inheritedBanner.row - 1 : 0;
    const tmpBcBefore = bcCandidates.length;
    const tmpTuBefore = tuCandidates.length;
    const inhBc: BannerSpecCandidate[] = [];
    const inhTu: BannerSpecCandidate[] = [];

    const vMatch = inheritedBanner.text.match(BANNER_VOLTAGE_RE);
    const voltage = vMatch ? vMatch[1]!.replace(/\s+/g, ' ').trim() : null;
    if (tmpBcBefore === 0) {
      for (const m of inheritedBanner.text.matchAll(BANNER_KA_RE)) {
        const val = m[1]!.replace(',', '.');
        const conds = voltage ? { voltage } : undefined;
        inhBc.push({
          key: 'breaking_capacity',
          value: val,
          unit: 'kA',
          rawValue: inheritedBanner.text,
          sourcePage: inheritedBanner.page,
          sourceTableId: srcTableId,
          sourceRowIndex: srcRowIndex,
          ...(conds ? { conditions: conds, conditionSignature: buildConditionSignature(conds) } : {}),
        });
      }
      bcCandidates.push(...inhBc);
    }
    if (tmpTuBefore === 0) {
      const tuMatch = inheritedBanner.text.match(BANNER_TRIP_UNIT_RE);
      if (tuMatch) {
        inhTu.push({
          key: 'trip_unit',
          value: tuMatch[1]!.replace(/\s+/g, ' ').trim().toLowerCase(),
          unit: null,
          rawValue: tuMatch[0]!.trim(),
          sourcePage: inheritedBanner.page,
          sourceTableId: srcTableId,
          sourceRowIndex: srcRowIndex,
        });
        tuCandidates.push(...inhTu);
      }
    }
  }

  // Conflict rejection: only emit when all candidates agree on value.
  const distinctBc = new Set(bcCandidates.map((c) => `${c.value}::${c.conditionSignature ?? ''}`));
  const breakingCapacity = distinctBc.size === 1 ? bcCandidates[0]! : null;

  const breakingCapacitiesByPole = new Map<string, BannerSpecCandidate>();
  if (breakingCapacity === null && bcCandidates.length === 0 && poleScopedBcCandidates.length >= 2) {
    const byPole = new Map<string, BannerSpecCandidate[]>();
    for (const c of poleScopedBcCandidates) {
      if (!c.pole) continue;
      const list = byPole.get(c.pole) ?? [];
      list.push(c);
      byPole.set(c.pole, list);
    }
    let allAgree = true;
    for (const [pole, list] of byPole.entries()) {
      const distinct = new Set(list.map((c) => `${c.value}::${c.conditionSignature ?? ''}`));
      if (distinct.size !== 1) {
        allAgree = false;
        break;
      }
      breakingCapacitiesByPole.set(pole, list[0]!);
    }
    if (!allAgree) breakingCapacitiesByPole.clear();
  }

  const distinctTu = new Set(tuCandidates.map((c) => c.value));
  const tripUnit = distinctTu.size === 1 ? tuCandidates[0]! : null;

  return {
    tableId,
    page,
    breakingCapacity,
    ...(breakingCapacitiesByPole.size > 0 ? { breakingCapacitiesByPole } : {}),
    tripUnit,
  };
}

/**
 * Attach verified banner specifications (`breaking_capacity`, `trip_unit`) to a product
 * without overwriting existing row-level or matrix-derived fields.
 */
export function applyBannerSpecsToFields(
  bannerSpecs: TableBannerSpecs | null | undefined,
  skuColumnIndex: number | null,
  colClassByIdx: Map<number, ColumnClassification>,
  fieldsByKey: Map<string, ExtractedField>,
): void {
  if (!bannerSpecs) return;

  let resolvedBc = bannerSpecs.breakingCapacity;
  if (!resolvedBc && bannerSpecs.breakingCapacitiesByPole && bannerSpecs.breakingCapacitiesByPole.size > 0) {
    const skuCol = skuColumnIndex !== null ? colClassByIdx.get(skuColumnIndex) : undefined;
    const poleMatch = skuCol?.headerText?.match(/\b([1-4])\s*P\b/i);
    const poleKey = poleMatch ? `${poleMatch[1]!}P` : (fieldsByKey.get('poles')?.value ? `${fieldsByKey.get('poles')!.value}P` : null);
    if (poleKey) {
      resolvedBc = bannerSpecs.breakingCapacitiesByPole.get(poleKey) ?? null;
    }
  }

  if (resolvedBc && !fieldsByKey.has('breaking_capacity')) {
    const bc = resolvedBc;
    const def = ATTRIBUTE_BY_KEY['breaking_capacity'];
    if (def) {
      fieldsByKey.set('breaking_capacity', {
        key: def.key,
        label: def.label,
        group: def.group,
        unit: bc.unit,
        dataType: def.dataType,
        value: bc.value,
        rawValue: bc.rawValue,
        sourceContext: `${bc.rawValue} [banner ${bc.sourceTableId} row ${bc.sourceRowIndex + 1}]`.slice(0, 800),
        confidence: 0.9,
        locator: {
          page: bc.sourcePage,
          sheet: bc.sourceTableId,
          row: bc.sourceRowIndex + 1,
        },
        extractionMethod: 'deterministic',
        ...(bc.conditions ? { conditions: bc.conditions } : {}),
        conditionSignature: bc.conditionSignature ?? '',
      });
    }
  }

  if (bannerSpecs.tripUnit && !fieldsByKey.has('trip_unit')) {
    const tu = bannerSpecs.tripUnit;
    const def = ATTRIBUTE_BY_KEY['trip_unit'];
    if (def) {
      fieldsByKey.set('trip_unit', {
        key: def.key,
        label: def.label,
        group: def.group,
        unit: null,
        dataType: def.dataType,
        value: tu.value,
        rawValue: tu.rawValue,
        sourceContext: `${tu.rawValue} [banner ${tu.sourceTableId} row ${tu.sourceRowIndex + 1}]`.slice(0, 800),
        confidence: 0.9,
        locator: {
          page: tu.sourcePage,
          sheet: tu.sourceTableId,
          row: tu.sourceRowIndex + 1,
        },
        extractionMethod: 'deterministic',
        conditionSignature: '',
      });
    }
  }
}
