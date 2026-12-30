import type { ClassificationAttributeMapping } from '@catalogos/shared';
import { getDb } from '../../db/index.js';
import { ETIM_CLASSES, ETIM_DATASET_META, type EtimClassRecord } from './data.js';

export function searchClasses(query: string | undefined): EtimClassRecord[] {
  if (!query || !query.trim()) return ETIM_CLASSES;
  const q = query.toLowerCase();
  return ETIM_CLASSES.filter(
    (c) =>
      c.code.toLowerCase().includes(q) ||
      c.name.toLowerCase().includes(q) ||
      c.group.toLowerCase().includes(q) ||
      c.keywords.some((k) => k.includes(q)),
  );
}

export function findClass(code: string): EtimClassRecord | null {
  return ETIM_CLASSES.find((c) => c.code.toLowerCase() === code.toLowerCase()) ?? null;
}

interface AttributeLike {
  key: string;
  label: string;
  value: string;
  unit: string | null;
  confidence: number | string;
}

export interface Suggestion {
  klass: EtimClassRecord;
  confidence: number;
  attributes: ClassificationAttributeMapping[];
  matchedKeywords: string[];
}

function scoreClass(
  klass: EtimClassRecord,
  haystack: string,
  attributes: Map<string, AttributeLike>,
): { score: number; matched: string[] } {
  const matched: string[] = [];
  let keywordScore = 0;
  for (const keyword of klass.keywords) {
    if (haystack.includes(keyword)) {
      const weight = keyword.includes(' ') ? 2.2 : 1.4;
      keywordScore += weight;
      matched.push(keyword);
    }
  }
  const required = klass.features.filter((f) => f.required);
  const covered = required.filter((f) => f.sourceKeys.some((k) => attributes.has(k))).length;
  const coverage = required.length > 0 ? covered / required.length : 0;
  return { score: keywordScore + coverage * 3, matched };
}

export function suggestForProduct(input: {
  name: string;
  description: string | null;
  category: string | null;
  brand: string | null;
  attributes: AttributeLike[];
}): Suggestion | null {
  const attributeMap = new Map(input.attributes.map((a) => [a.key, a]));
  const haystack = [input.name, input.description, input.category, input.brand]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  let best: { klass: EtimClassRecord; score: number; matched: string[] } | null = null;
  for (const klass of ETIM_CLASSES) {
    const { score, matched } = scoreClass(klass, haystack, attributeMap);
    if (!best || score > best.score) best = { klass, score, matched };
  }
  if (!best || best.matched.length === 0) return null;

  const required = best.klass.features.filter((f) => f.required);
  const covered = required.filter((f) => f.sourceKeys.some((k) => attributeMap.has(k))).length;
  const coverage = required.length > 0 ? covered / required.length : 0;
  const keywordStrength = Math.min(1, best.matched.length / 2);
  const confidence = Math.min(0.95, 0.25 + keywordStrength * 0.35 + coverage * 0.35);

  return {
    klass: best.klass,
    confidence: Math.round(confidence * 1000) / 1000,
    attributes: mapFeatures(best.klass, attributeMap),
    matchedKeywords: best.matched,
  };
}

export function mapFeatures(klass: EtimClassRecord, attributes: Map<string, AttributeLike>): ClassificationAttributeMapping[] {
  return klass.features.map((feature) => {
    const source = feature.sourceKeys.map((k) => attributes.get(k)).find((a) => a && a.value.trim() !== '');
    return {
      etimFeature: feature.code,
      etimLabel: feature.label,
      value: source ? `${source.value}${source.unit ? ` ${source.unit}` : ''}` : null,
      sourceAttributeKey: source?.key ?? null,
      confidence: source ? Math.min(0.92, Number(source.confidence) || 0.7) : 0,
      missing: !source,
    };
  });
}

export async function loadProductForClassification(organizationId: string, productId: string) {
  const db = await getDb();
  const product = await db.one<{
    id: string;
    name: string;
    description: string | null;
    category: string | null;
    brand: string | null;
  }>('select id, name, description, category, brand from products where id = $1 and organization_id = $2', [
    productId,
    organizationId,
  ]);
  if (!product) return null;
  const attributes = await db.query<AttributeLike>(
    `select key, label, value, unit, confidence from product_attributes
      where product_id = $1 and status <> 'rejected' and value <> ''`,
    [productId],
  );
  return { product, attributes };
}

export async function upsertSuggestion(input: {
  organizationId: string;
  productId: string;
  klass: EtimClassRecord;
  confidence: number;
  attributes: ClassificationAttributeMapping[];
}): Promise<void> {
  const db = await getDb();
  const existing = await db.one<{ status: string }>(
    'select status from classification_mappings where product_id = $1',
    [input.productId],
  );
  // Never silently overwrite a human-approved mapping.
  if (existing?.status === 'approved') return;
  await db.query(
    `insert into classification_mappings
       (organization_id, product_id, scheme, class_code, class_name, confidence, status, attributes)
     values ($1, $2, $3, $4, $5, $6, 'suggested', $7::jsonb)
     on conflict (product_id) do update
       set class_code = excluded.class_code, class_name = excluded.class_name,
           confidence = excluded.confidence, attributes = excluded.attributes,
           status = case when classification_mappings.status = 'rejected' then 'suggested' else classification_mappings.status end,
           updated_at = now()`,
    [
      input.organizationId,
      input.productId,
      ETIM_DATASET_META.scheme,
      input.klass.code,
      input.klass.name,
      input.confidence,
      JSON.stringify(input.attributes),
    ],
  );
}

export function coveredAttributeKeys(klass: EtimClassRecord): string[] {
  return [...new Set(klass.features.flatMap((f) => f.sourceKeys))];
}

export { ETIM_CLASSES, ETIM_DATASET_META, type EtimClassRecord };
