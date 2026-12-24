import { env } from '../env.js';
import type { LlmUsageSnapshot } from '../services/extract/types.js';

/**
 * Transport-only model provider abstraction.
 *
 * The extraction prompt, JSON validation and evidence checks live in the extraction
 * service. A provider only sends a system/user message and returns text plus token
 * usage. That keeps vendor quirks out of the ingestion pipeline and lets tests inject
 * a fake provider without mocking HTTP.
 */

export type ProviderErrorCode =
  | 'timeout'
  | 'rate_limited'
  | 'unauthorized'
  | 'unavailable'
  | 'invalid_response'
  | 'invalid_request'
  | 'not_configured'
  | 'unknown';

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly retryable: boolean;
  usage?: LlmUsageSnapshot;

  constructor(code: ProviderErrorCode, retryable: boolean, message = safeProviderMessage(code)) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.retryable = retryable;
  }
}

/** Stable, user-safe provider messages. Response bodies and credentials never appear. */
export function safeProviderMessage(code: ProviderErrorCode): string {
  switch (code) {
    case 'timeout':
      return 'The AI provider did not respond before the timeout';
    case 'rate_limited':
      return 'The AI provider is rate limiting requests';
    case 'unauthorized':
      return 'The AI provider rejected the configured credentials';
    case 'unavailable':
      return 'The AI provider is currently unavailable';
    case 'invalid_response':
      return 'The AI provider returned an invalid response';
    case 'invalid_request':
      return 'The AI provider rejected the extraction request';
    case 'not_configured':
      return 'No AI provider is configured';
    default:
      return 'The AI provider request failed';
  }
}

export interface LlmCompletionRequest {
  system: string;
  user: string;
}

export interface LlmCompletionResult {
  text: string;
  usage: LlmUsageSnapshot;
}

export interface ModelProvider {
  readonly name: string;
  readonly model: string;
  available(): boolean;
  complete(request: LlmCompletionRequest): Promise<LlmCompletionResult>;
}

export interface ProviderOptions {
  apiKey?: string | null;
  baseUrl?: string;
  model?: string;
  timeoutMs?: number;
  maxRetries?: number;
  maxOutputTokens?: number;
  retryDelayMs?: number;
}

interface TransportOptions {
  timeoutMs: number;
  maxRetries: number;
  retryDelayMs: number;
}

interface TransportResult {
  body: unknown;
  requests: number;
  retries: number;
  latencyMs: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelay(attempt: number, base: number): number {
  // Bounded exponential backoff. The cap keeps a worker slot from sleeping for long.
  return Math.min(5_000, base * 2 ** attempt);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

async function postJson(
  url: string,
  init: RequestInit,
  provider: string,
  model: string,
  options: TransportOptions,
): Promise<TransportResult> {
  const started = Date.now();
  let requests = 0;
  let retries = 0;
  let lastError: ProviderError | null = null;

  for (let attempt = 0; attempt <= options.maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    requests++;
    try {
      const response = await fetch(url, { ...init, signal: controller.signal });
      if (!response.ok) {
        const code: ProviderErrorCode =
          response.status === 401 || response.status === 403
            ? 'unauthorized'
            : response.status === 429
              ? 'rate_limited'
              : response.status >= 500
                ? 'unavailable'
                : 'invalid_request';
        const error = new ProviderError(code, code === 'rate_limited' || code === 'unavailable');
        // Deliberately do not read the response body: it may contain provider internals
        // and must never be logged or returned to a user.
        if (!error.retryable || attempt >= options.maxRetries) throw error;
        lastError = error;
        retries++;
        await sleep(retryDelay(attempt, options.retryDelayMs));
        continue;
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new ProviderError('invalid_response', false);
      }
      return { body, requests, retries, latencyMs: Date.now() - started };
    } catch (error) {
      if (error instanceof ProviderError) {
        if (!error.retryable || attempt >= options.maxRetries) {
          error.usage = { provider, model, requests, retries, promptTokens: 0, completionTokens: 0, totalTokens: 0, latencyMs: Date.now() - started };
          throw error;
        }
        lastError = error;
        retries++;
        await sleep(retryDelay(attempt, options.retryDelayMs));
        continue;
      }
      const aborted = (error as { name?: string } | null)?.name === 'AbortError';
      lastError = new ProviderError(aborted ? 'timeout' : 'unavailable', true);
      if (attempt >= options.maxRetries) {
        lastError.usage = {
          provider,
          model,
          requests,
          retries,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          latencyMs: Date.now() - started,
        };
        throw lastError;
      }
      retries++;
      await sleep(retryDelay(attempt, options.retryDelayMs));
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError ?? new ProviderError('unknown', false);
}

function usageOf(
  provider: string,
  model: string,
  transport: TransportResult,
  promptTokens: number,
  completionTokens: number,
): LlmUsageSnapshot {
  const safePrompt = Number.isFinite(promptTokens) && promptTokens > 0 ? Math.trunc(promptTokens) : 0;
  const safeCompletion = Number.isFinite(completionTokens) && completionTokens > 0 ? Math.trunc(completionTokens) : 0;
  return {
    provider,
    model,
    requests: transport.requests,
    retries: transport.retries,
    promptTokens: safePrompt,
    completionTokens: safeCompletion,
    totalTokens: safePrompt + safeCompletion,
    latencyMs: transport.latencyMs,
  };
}

export class OpenAiProvider implements ModelProvider {
  readonly name = 'openai';
  readonly model: string;
  private readonly apiKey: string | null;
  private readonly baseUrl: string;
  private readonly transport: TransportOptions;
  private readonly maxOutputTokens: number;

  constructor(options: ProviderOptions = {}) {
    this.apiKey = options.apiKey ?? env.openaiApiKey;
    this.baseUrl = (options.baseUrl ?? env.openaiBaseUrl).replace(/\/+$/, '');
    this.model = options.model ?? (env.aiModel || 'gpt-4o-mini');
    this.transport = {
      timeoutMs: options.timeoutMs ?? env.aiTimeoutMs,
      maxRetries: options.maxRetries ?? env.aiMaxRetries,
      retryDelayMs: options.retryDelayMs ?? env.aiRetryDelayMs,
    };
    this.maxOutputTokens = options.maxOutputTokens ?? env.aiMaxOutputTokens;
  }

  available(): boolean {
    return Boolean(this.apiKey);
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletionResult> {
    if (!this.apiKey) throw new ProviderError('not_configured', false);
    const transport = await postJson(
      `${this.baseUrl}/chat/completions`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({
          model: this.model,
          temperature: 0,
          max_tokens: this.maxOutputTokens,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: request.system },
            { role: 'user', content: request.user },
          ],
        }),
      },
      this.name,
      this.model,
      this.transport,
    );

    const body = asRecord(transport.body);
    const choices = Array.isArray(body['choices']) ? body['choices'] : [];
    const first = asRecord(choices[0]);
    const message = asRecord(first['message']);
    const text = message['content'];
    if (typeof text !== 'string') throw new ProviderError('invalid_response', false);

    const usage = asRecord(body['usage']);
    return {
      text,
      usage: usageOf(this.name, this.model, transport, Number(usage['prompt_tokens'] ?? 0), Number(usage['completion_tokens'] ?? 0)),
    };
  }
}

export class AnthropicProvider implements ModelProvider {
  readonly name = 'anthropic';
  readonly model: string;
  private readonly apiKey: string | null;
  private readonly baseUrl: string;
  private readonly transport: TransportOptions;
  private readonly maxOutputTokens: number;

  constructor(options: ProviderOptions = {}) {
    this.apiKey = options.apiKey ?? env.anthropicApiKey;
    this.baseUrl = (options.baseUrl ?? env.anthropicBaseUrl).replace(/\/+$/, '');
    const configured = options.model ?? env.aiModel;
    this.model = configured.startsWith('claude') ? configured : 'claude-3-5-sonnet-latest';
    this.transport = {
      timeoutMs: options.timeoutMs ?? env.aiTimeoutMs,
      maxRetries: options.maxRetries ?? env.aiMaxRetries,
      retryDelayMs: options.retryDelayMs ?? env.aiRetryDelayMs,
    };
    this.maxOutputTokens = options.maxOutputTokens ?? env.aiMaxOutputTokens;
  }

  available(): boolean {
    return Boolean(this.apiKey);
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletionResult> {
    if (!this.apiKey) throw new ProviderError('not_configured', false);
    const transport = await postJson(
      `${this.baseUrl}/v1/messages`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: this.model,
          max_tokens: this.maxOutputTokens,
          temperature: 0,
          system: request.system,
          messages: [{ role: 'user', content: request.user }],
        }),
      },
      this.name,
      this.model,
      this.transport,
    );

    const body = asRecord(transport.body);
    const content = Array.isArray(body['content']) ? body['content'] : [];
    const text = content
      .map((item) => asRecord(item))
      .find((item) => item['type'] === 'text')?.['text'];
    if (typeof text !== 'string') throw new ProviderError('invalid_response', false);

    const usage = asRecord(body['usage']);
    return {
      text,
      usage: usageOf(this.name, this.model, transport, Number(usage['input_tokens'] ?? 0), Number(usage['output_tokens'] ?? 0)),
    };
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
