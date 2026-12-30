import { createHash } from 'node:crypto';
import type { ExtractedField, ExtractedProduct } from './extract/types.js';

export interface ConsolidatedProductItem {
  consolidationKey: string;
  product: ExtractedProduct;
  anchorRowIds: string[];
}

function normaliseToken(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function isPlaceholderProductName(name: string, sku: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return true;
  if (sku && trimmed.toLowerCase() === `product ${sku.trim().toLowerCase()}`) return true;
  return false;
}

const CONDITION_UNIT_CANONICAL: Record<string, string> = {
  v: 'V',
  vac: 'Vac',
  vdc: 'Vdc',
  kv: 'kV',
  mv: 'mV',
  a: 'A',
  ma: 'mA',
  ka: 'kA',
  hz: 'Hz',
  khz: 'kHz',
  w: 'W',
  kw: 'kW',
  va: 'VA',
  kva: 'kVA',
  '°c': '°C',
  mm: 'mm',
  cm: 'cm',
  kg: 'kg',
  g: 'g',
  ms: 'ms',
  s: 's',
};

/**
 * Normalizes proven-equivalent whitespace, numeric range dashes, and known
 * number+unit tokens for signature identity without mutating display JSON.
 */
export function canonicalizeConditionValue(raw: string): string {
  const collapsed = raw.replace(/[\s\u00a0]+/g, ' ').trim();
  if (!collapsed) return '';
  const dashed = collapsed.replace(/(\d)\s*[–—−-]\s*(\d)/g, '$1-$2');
  return dashed.replace(
    /(\d(?:\.\d+)?)\s*(vac|vdc|khz|kva|ka|kv|ma|mv|kw|hz|va|mm|cm|kg|ms|°c|v|a|w|g|s)\b/gi,
    (_m, num: string, unit: string) => {
      const canonical = CONDITION_UNIT_CANONICAL[unit.toLowerCase()] ?? unit;
      return `${num} ${canonical}`;
    },
  );
}

/**
 * Deterministic canonical signature for structured attribute/source conditions.
 * Key order never changes the signature; unconditioned fields return `''`.
 */
export function buildConditionSignature(conditions?: Record<string, string | null | undefined> | null): string {
  if (!conditions) return '';
  const entries = Object.entries(conditions)
    .map(([k, v]) => [k.trim(), canonicalizeConditionValue(v ?? '')] as const)
    .filter(([k, v]) => k.length > 0 && v.length > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return '';
  return entries.map(([k, v]) => `${k}=${v}`).join('|');
}

export function resolveConditionSignature(field: ExtractedField): string {
  if (typeof field.conditionSignature === 'string') return field.conditionSignature;
  return buildConditionSignature(field.conditions);
}

/**
 * Stable source-claim identity distinguishing attribute key, condition signature,
 * physical locator/cell, occurrence anchor row, and value/unit.
 */
export function buildSourceClaimSignature(field: ExtractedField, anchorRowId?: string | null): string {
  const condSig = resolveConditionSignature(field);
  const loc = field.locator ?? {};
  const parts = [
    field.key.trim().toLowerCase(),
    condSig,
    (field.anchorRowId ?? anchorRowId ?? '').trim(),
    (loc.entry ?? '').trim(),
    (loc.sheet ?? '').trim(),
    loc.page != null ? String(loc.page) : '',
    loc.row != null ? String(loc.row) : '',
    (loc.column ?? '').trim(),
    (loc.cell ?? '').trim(),
    field.value.trim(),
    (field.unit ?? '').trim(),
    field.rawValue.trim(),
  ];
  return createHash('sha256').update(parts.join('\u001f')).digest('hex');
}

function compatibleBrand(a: string | null, b: string | null): boolean {
  const na = normaliseToken(a);
  const nb = normaliseToken(b);
  return !na || !nb || na === nb;
}

/**
 * Consolidates repeated occurrences of the same canonical SKU before batched
 * persistence without discarding any anchorRowId, source claim, or condition-scoped
 * attribute. Empty-SKU provisional records are never merged across rows.
 */
export function consolidateExtractedProducts(
  products: ExtractedProduct[],
  fileId: string,
): ConsolidatedProductItem[] {
  const skuBuckets = new Map<string, ConsolidatedProductItem[]>();
  const ordered: ConsolidatedProductItem[] = [];

  for (let idx = 0; idx < products.length; idx++) {
    const p = products[idx]!;
    const sku = p.sku.trim();
    const anchorIds = new Set<string>(p.anchorRowIds ?? (p.anchorRowId ? [p.anchorRowId] : []));

    const taggedSources = (p.sources ?? []).map((s) => ({
      ...s,
      anchorRowId: s.anchorRowId ?? p.anchorRowId ?? null,
    }));

    if (!sku) {
      const provKey = p.provisionalKey ?? (p.anchorRowId ? `${fileId}:${p.anchorRowId}` : `${fileId}:row-${idx}`);
      const item: ConsolidatedProductItem = {
        consolidationKey: `prov:${provKey}`,
        anchorRowIds: [...anchorIds],
        product: {
          ...p,
          provisionalKey: provKey,
          anchorRowIds: [...anchorIds],
          sources: taggedSources,
          attributes: [...p.attributes],
          warnings: [...(p.warnings ?? [])],
        },
      };
      ordered.push(item);
      continue;
    }

    const skuKey = normaliseToken(sku);
    const bucket = skuBuckets.get(skuKey) ?? [];
    const match = bucket.find((candidate) => compatibleBrand(candidate.product.brand, p.brand));

    if (!match) {
      const normBrand = normaliseToken(p.brand);
      const item: ConsolidatedProductItem = {
        consolidationKey: `sku:${skuKey}|${normBrand}`,
        anchorRowIds: [...anchorIds],
        product: {
          ...p,
          anchorRowIds: [...anchorIds],
          sources: taggedSources,
          attributes: [...p.attributes],
          warnings: [...(p.warnings ?? [])],
        },
      };
      bucket.push(item);
      skuBuckets.set(skuKey, bucket);
      ordered.push(item);
      continue;
    }

    // Merge occurrence into existing canonical SKU entity without losing evidence
    for (const id of anchorIds) {
      if (!match.anchorRowIds.includes(id)) match.anchorRowIds.push(id);
    }
    match.product.anchorRowIds = [...match.anchorRowIds];
    if (!match.product.brand && p.brand) match.product.brand = p.brand;
    if (!match.product.category && p.category) match.product.category = p.category;
    if (!match.product.productFamily && p.productFamily) match.product.productFamily = p.productFamily;
    if (
      (!match.product.nameResolutionStatus || match.product.nameResolutionStatus === 'placeholder_sku') &&
      p.nameResolutionStatus &&
      p.nameResolutionStatus !== 'placeholder_sku'
    ) {
      match.product.nameResolutionStatus = p.nameResolutionStatus;
    }
    if (!match.product.description && p.description) match.product.description = p.description;
    if (isPlaceholderProductName(match.product.name, sku) && !isPlaceholderProductName(p.name, sku)) {
      match.product.name = p.name;
    }
    match.product.confidence = Math.max(match.product.confidence, p.confidence);

    // Preserve every distinct source claim across occurrences
    const seenClaims = new Set(
      match.product.sources.map((s) => buildSourceClaimSignature(s, s.anchorRowId ?? match.product.anchorRowId)),
    );
    for (const s of taggedSources) {
      const sig = buildSourceClaimSignature(s, s.anchorRowId ?? p.anchorRowId);
      if (!seenClaims.has(sig)) {
        seenClaims.add(sig);
        match.product.sources.push(s);
      }
    }

    // Preserve every attribute distinguished by (key, conditionSignature, value, unit)
    const seenAttrs = new Set(
      match.product.attributes.map(
        (a) => `${a.key}|${resolveConditionSignature(a)}|${normaliseToken(a.value)}|${normaliseToken(a.unit)}`,
      ),
    );
    for (const a of p.attributes) {
      const attrSig = `${a.key}|${resolveConditionSignature(a)}|${normaliseToken(a.value)}|${normaliseToken(a.unit)}`;
      if (!seenAttrs.has(attrSig)) {
        seenAttrs.add(attrSig);
        match.product.attributes.push(a);
      }
    }

    for (const w of p.warnings ?? []) {
      if (!match.product.warnings.includes(w)) match.product.warnings.push(w);
    }
  }

  return ordered;
}
