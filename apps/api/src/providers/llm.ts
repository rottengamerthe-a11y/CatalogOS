import { ATTRIBUTE_BY_KEY, type AttributeGroup } from '@catalogos/shared';
import { env } from '../env.js';
import type { ExtractedField, ExtractedProduct } from '../services/extract/types.js';

export interface LlmExtractionRequest {
  text: string;
  fileName: string;
}

/**
 * Interchangeable model-provider layer. Deterministic extraction is always attempted first;
 * a provider is only asked to interpret document structure the deterministic path cannot.
 * Providers are instructed to omit unknown values — the schema has no field for guesses.
 */
export interface ModelProvider {
  readonly name: string;
  available(): boolean;
  extractProducts(request: LlmExtractionRequest): Promise<{ products: ExtractedProduct[]; warnings: string[] }>;
}

const SYSTEM_PROMPT = `You extract product data from manufacturer catalogue documents for an electrical-components PIM.
Rules:
- Only extract values that appear verbatim in the document. Never infer or invent a technical value.
- If a field is not stated, omit it entirely. Do not use placeholders like "N/A" or "unknown".
- Keep manufacturer terminology in "rawValue"; put a normalised value in "value".
- Return at most 50 products.
Respond with JSON only: {"products":[{"sku":"","name":"","description":"","brand":"","category":"","page":1,"attributes":[{"key":"voltage","value":"230","unit":"V","rawValue":"230 V","confidence":0.9}]}]}
Allowed attribute keys: ${Object.keys(ATTRIBUTE_BY_KEY).join(', ')}`;

interface LlmProduct {
  sku?: string;
  name?: string;
  description?: string;
  brand?: string;
  category?: string;
  page?: number;
  attributes?: { key?: string; value?: string; unit?: string; rawValue?: string; confidence?: number }[];
}

function parseJson(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function toExtractedProducts(raw: unknown, warnings: string[]): ExtractedProduct[] {
  const body = raw as { products?: LlmProduct[] } | null;
  if (!body || !Array.isArray(body.products)) return [];
  const products: ExtractedProduct[] = [];
  for (const item of body.products.slice(0, 50)) {
    if (!item || typeof item !== 'object') continue;
    const page = typeof item.page === 'number' ? item.page : undefined;
    const fields: ExtractedField[] = [];
    for (const attr of item.attributes ?? []) {
      if (!attr?.key || !attr.value) continue;
      const def = ATTRIBUTE_BY_KEY[attr.key];
      if (!def) {
        warnings.push(`Model returned an unknown attribute key "${attr.key}" which was discarded`);
        continue;
      }
      const confidence = Math.max(0, Math.min(0.85, Number(attr.confidence) || 0.6));
      fields.push({
        key: def.key,
        label: def.label,
        group: def.group as AttributeGroup,
        unit: attr.unit ?? def.unit,
        dataType: def.dataType,
        value: String(attr.value).trim(),
        rawValue: String(attr.rawValue ?? attr.value).trim(),
        confidence,
        locator: page ? { page } : {},
      });
    }
    const sku = (item.sku ?? fields.find((f) => f.key === 'sku')?.value ?? '').trim();
    const name = (item.name ?? fields.find((f) => f.key === 'name')?.value ?? '').trim();
    if (!sku && !name) continue;
    if (sku) {
      fields.push({
        key: 'sku',
        label: 'Manufacturer part number',
        group: 'identification',
        unit: null,
        dataType: 'string',
        value: sku,
        rawValue: sku,
        confidence: 0.8,
        locator: page ? { page } : {},
      });
    }
    products.push({
      sku,
      name,
      description: item.description?.trim() || null,
      brand: item.brand?.trim() || null,
      category: item.category?.trim() || null,
      attributes: fields.filter((f) => !['sku', 'name', 'description', 'brand', 'category'].includes(f.key)),
      sources: fields,
      confidence: 0.75,
      locator: page ? { page } : {},
      warnings: ['Values were interpreted by a language model and must be reviewed against the source document'],
    });
  }
  return products;
}

class OpenAiProvider implements ModelProvider {
  readonly name = 'openai';
  available(): boolean {
    return Boolean(env.openaiApiKey);
  }
  async extractProducts(request: LlmExtractionRequest) {
    const res = await fetch(`${env.openaiBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.openaiApiKey}` },
      body: JSON.stringify({
        model: env.aiModel,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: `Document: ${request.fileName}\n\n${request.text.slice(0, 24000)}` },
        ],
      }),
    });
    if (!res.ok) throw new Error(`OpenAI extraction failed (${res.status}): ${await res.text()}`);
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const warnings: string[] = [];
    const products = toExtractedProducts(parseJson(body.choices?.[0]?.message?.content ?? ''), warnings);
    return { products, warnings };
  }
}

class AnthropicProvider implements ModelProvider {
  readonly name = 'anthropic';
  available(): boolean {
    return Boolean(env.anthropicApiKey);
  }
  async extractProducts(request: LlmExtractionRequest) {
    const res = await fetch(`${env.anthropicBaseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': env.anthropicApiKey ?? '',
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: env.aiModel.startsWith('claude') ? env.aiModel : 'claude-3-5-sonnet-latest',
        max_tokens: 4096,
        temperature: 0,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: `Document: ${request.fileName}\n\n${request.text.slice(0, 24000)}` }],
      }),
    });
    if (!res.ok) throw new Error(`Anthropic extraction failed (${res.status}): ${await res.text()}`);
    const body = (await res.json()) as { content?: { type: string; text?: string }[] };
    const text = body.content?.find((c) => c.type === 'text')?.text ?? '';
    const warnings: string[] = [];
    const products = toExtractedProducts(parseJson(text), warnings);
    return { products, warnings };
  }
}

const providers: Record<string, () => ModelProvider> = {
  openai: () => new OpenAiProvider(),
  anthropic: () => new AnthropicProvider(),
};

export function getModelProvider(): ModelProvider | null {
  const factory = providers[env.aiProvider];
  if (!factory) return null;
  const provider = factory();
  return provider.available() ? provider : null;
}
