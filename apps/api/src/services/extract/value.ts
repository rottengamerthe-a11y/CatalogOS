import { ATTRIBUTE_ALIAS_INDEX, ATTRIBUTE_BY_KEY, normaliseHeader, type AttributeDefinition } from '@catalogos/shared';

export interface ParsedValue {
  value: string;
  unit: string | null;
  confidence: number;
  warning?: string;
}

/** Conversion into the base unit of each dimension. */
const UNIT_TABLE: Record<string, { dimension: string; toBase: number }> = {
  a: { dimension: 'current', toBase: 1 },
  amp: { dimension: 'current', toBase: 1 },
  amps: { dimension: 'current', toBase: 1 },
  ampere: { dimension: 'current', toBase: 1 },
  amperes: { dimension: 'current', toBase: 1 },
  ma: { dimension: 'current', toBase: 0.001 },
  ka: { dimension: 'current', toBase: 1000 },
  v: { dimension: 'voltage', toBase: 1 },
  volt: { dimension: 'voltage', toBase: 1 },
  volts: { dimension: 'voltage', toBase: 1 },
  mv: { dimension: 'voltage', toBase: 0.001 },
  kv: { dimension: 'voltage', toBase: 1000 },
  w: { dimension: 'power', toBase: 1 },
  watt: { dimension: 'power', toBase: 1 },
  watts: { dimension: 'power', toBase: 1 },
  kw: { dimension: 'power', toBase: 1000 },
  hz: { dimension: 'frequency', toBase: 1 },
  khz: { dimension: 'frequency', toBase: 1000 },
  mm: { dimension: 'length', toBase: 1 },
  cm: { dimension: 'length', toBase: 10 },
  m: { dimension: 'length', toBase: 1000 },
  kg: { dimension: 'mass', toBase: 1 },
  g: { dimension: 'mass', toBase: 0.001 },
  gr: { dimension: 'mass', toBase: 0.001 },
  lb: { dimension: 'mass', toBase: 0.453592 },
  lbs: { dimension: 'mass', toBase: 0.453592 },
  '°c': { dimension: 'temperature', toBase: 1 },
  'mm2': { dimension: 'area', toBase: 1 },
  'mm²': { dimension: 'area', toBase: 1 },
  pcs: { dimension: 'count', toBase: 1 },
  pc: { dimension: 'count', toBase: 1 },
  pieces: { dimension: 'count', toBase: 1 },
  months: { dimension: 'duration', toBase: 1 },
};

/** Base-unit multiplier for the canonical unit declared by the attribute dictionary. */
const CANONICAL_UNITS: Record<string, { dimension: string; factor: number }> = {
  A: { dimension: 'current', factor: 1 },
  kA: { dimension: 'current', factor: 1000 },
  mA: { dimension: 'current', factor: 0.001 },
  V: { dimension: 'voltage', factor: 1 },
  kV: { dimension: 'voltage', factor: 1000 },
  W: { dimension: 'power', factor: 1 },
  kW: { dimension: 'power', factor: 1000 },
  Hz: { dimension: 'frequency', factor: 1 },
  mm: { dimension: 'length', factor: 1 },
  kg: { dimension: 'mass', factor: 1 },
  g: { dimension: 'mass', factor: 0.001 },
  '°C': { dimension: 'temperature', factor: 1 },
  'mm²': { dimension: 'area', factor: 1 },
  pcs: { dimension: 'count', factor: 1 },
  months: { dimension: 'duration', factor: 1 },
};

const NUMBER_PATTERN = /-?\d+(?:[.,]\d+)?(?:\s*[/±]\s*-?\d+(?:[.,]\d+)?)?/;

function cleanNumber(raw: string): number {
  return Number(raw.replace(/\s/g, '').replace(',', '.'));
}

export function resolveHeader(header: string): { key: string; confidence: number } | null {
  const normalised = normaliseHeader(header);
  if (!normalised) return null;
  const exact = ATTRIBUTE_ALIAS_INDEX[normalised];
  if (exact) return { key: exact, confidence: 0.96 };

  // Tolerate unit suffixes in headers: "Rated current (A)", "Voltage, V"
  const withoutUnit = normalised.replace(/\b(a|ma|ka|v|kv|w|kw|hz|mm|cm|kg|g|pcs|mm2)\b$/g, '').trim();
  if (withoutUnit && ATTRIBUTE_ALIAS_INDEX[withoutUnit]) {
    return { key: ATTRIBUTE_ALIAS_INDEX[withoutUnit]!, confidence: 0.9 };
  }

  // Token containment for compound headers.
  const tokens = new Set(normalised.split(' '));
  let best: { key: string; score: number } | null = null;
  for (const [alias, key] of Object.entries(ATTRIBUTE_ALIAS_INDEX)) {
    const aliasTokens = alias.split(' ');
    if (aliasTokens.length < 2) continue;
    const hits = aliasTokens.filter((t) => tokens.has(t)).length;
    const score = hits / Math.max(aliasTokens.length, tokens.size);
    if (hits === aliasTokens.length && (!best || score > best.score)) best = { key, score };
  }
  return best ? { key: best.key, confidence: Math.min(0.85, 0.55 + best.score * 0.3) } : null;
}

export function isBlank(value: unknown): boolean {
  return value == null || (typeof value === 'string' && value.trim() === '');
}

export function parseValue(def: AttributeDefinition, raw: string): ParsedValue {
  const text = raw.trim().replace(/\s+/g, ' ');
  if (!text) return { value: '', unit: def.unit, confidence: 0 };

  if (def.key === 'protection_rating') {
    const match = text.match(/\bIP\s?(\d{2}[A-Z]?)\b/i);
    if (match) return { value: `IP${match[1]!.toUpperCase()}`, unit: null, confidence: 0.95 };
    return { value: text, unit: null, confidence: 0.4, warning: 'Not a recognisable IP rating' };
  }

  if (def.key === 'poles') {
    const numeric = text.match(/\d+/);
    if (numeric) return { value: String(Number(numeric[0])), unit: null, confidence: 0.9 };
    const named: Record<string, number> = { single: 1, one: 1, two: 2, three: 3, four: 4, fourpole: 4 };
    const word = Object.keys(named).find((w) => text.toLowerCase().includes(w));
    if (word) return { value: String(named[word]), unit: null, confidence: 0.7 };
    return { value: text, unit: null, confidence: 0.4, warning: 'Poles could not be parsed as a number' };
  }

  if (def.dataType === 'boolean') {
    if (/^(yes|true|y|compliant|included|1)$/i.test(text)) return { value: 'true', unit: null, confidence: 0.9 };
    if (/^(no|false|n|not compliant|0)$/i.test(text)) return { value: 'false', unit: null, confidence: 0.9 };
    return { value: text, unit: null, confidence: 0.5, warning: 'Expected a yes/no value' };
  }

  if (def.dataType !== 'number') {
    if (def.key === 'dimensions') {
      const dims = text.match(/(\d+(?:[.,]\d+)?)\s*[x×*]\s*(\d+(?:[.,]\d+)?)\s*[x×*]\s*(\d+(?:[.,]\d+)?)/i);
      if (dims) {
        return {
          value: `${cleanNumber(dims[1]!)} x ${cleanNumber(dims[2]!)} x ${cleanNumber(dims[3]!)}`,
          unit: 'mm',
          confidence: 0.9,
        };
      }
    }
    return { value: text, unit: def.unit, confidence: text.length > 200 ? 0.6 : 0.9 };
  }

  const numberMatch = text.match(NUMBER_PATTERN);
  if (!numberMatch) {
    // A cell containing only a unit (or arbitrary text) is not a technical value.
    // Keep it empty and surface a warning instead of storing fabricated data.
    return { value: '', unit: def.unit, confidence: 0, warning: 'No numeric value found in the source cell' };
  }

  // Guard against dimension strings landing in a single-value numeric field.
  const value = numberMatch[0].replace(/\s/g, '');
  const unitMatch = text
    .toLowerCase()
    .replace(/,/g, '.')
    .match(/(?:^|[^a-z])(ma|ka|kv|mv|kw|khz|mm2|mm²|mm|cm|kg|gr|lbs|lb|g|a|v|w|hz|m|pcs|pc|pieces|amp|amps|ampere|amperes|volt|volts|watt|watts|months)(?:$|[^a-z])/i);
  const unitToken = unitMatch?.[1]?.toLowerCase() ?? null;

  if (unitToken && UNIT_TABLE[unitToken]) {
    const entry = UNIT_TABLE[unitToken]!;
    const numeric = cleanNumber(value);
    if (!Number.isFinite(numeric)) {
      return { value, unit: def.unit, confidence: 0.4, warning: 'Could not parse number' };
    }
    const target = def.unit ? CANONICAL_UNITS[def.unit] : null;
    if (!target) {
      return { value: String(round(numeric)), unit: def.unit, confidence: 0.7 };
    }
    if (target.dimension !== entry.dimension) {
      return { value, unit: def.unit, confidence: 0.5, warning: `Unit "${unitToken}" is not a ${target.dimension} unit` };
    }
    const converted = round((numeric * entry.toBase) / target.factor);
    const canonicalUnit = def.unit as string;
    const exact = unitToken === canonicalUnit.toLowerCase();
    return {
      value: String(converted),
      unit: canonicalUnit,
      confidence: exact ? 0.95 : 0.92,
      warning: exact ? undefined : `Converted from ${unitToken} to ${canonicalUnit}`,
    };
  }

  if (def.key === 'breaking_capacity') {
    // Breaking capacity without a unit is ambiguous (A vs kA). Never guess.
    return { value, unit: def.unit, confidence: 0.5, warning: 'No unit found; breaking capacity may be in A or kA' };
  }

  const countLike = def.unit === 'pcs' || def.unit === 'months';
  if (countLike && /^\d+$/.test(value)) {
    return { value, unit: def.unit, confidence: 0.85 };
  }

  return { value, unit: def.unit, confidence: 0.62, warning: def.unit ? `No unit found; assumed ${def.unit}` : undefined };
}

function round(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export function definitionFor(key: string): AttributeDefinition | null {
  return ATTRIBUTE_BY_KEY[key] ?? null;
}
