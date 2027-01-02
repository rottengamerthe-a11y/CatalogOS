/**
 * Startup validation for the runtime configuration.
 *
 * Kept as a pure function so it can be unit-tested without importing the live env
 * singleton. Error messages never include the value of a secret.
 *
 * The check is intentionally fail-closed: an unset or unknown NODE_ENV is rejected,
 * and the publicly-known development secret is only accepted in an explicitly
 * selected development/test environment. Staging and production require a unique
 * secret of at least 32 characters.
 */

export const DEV_AUTH_SECRET = 'catalogos-dev-secret-change-in-production';

export const SUPPORTED_ENVIRONMENTS = ['development', 'test', 'staging', 'production'] as const;
export type SupportedEnvironment = (typeof SUPPORTED_ENVIRONMENTS)[number];

/** Environments that are reachable by real users and therefore need real secrets. */
const DEPLOYMENT_ENVIRONMENTS = new Set<string>(['staging', 'production']);

export interface EnvironmentInput {
  nodeEnv: string;
  authSecret: string;
  authMode: string;
  webOrigin: string;
  databaseUrl?: string | null;
  supabaseUrl: string | null;
  storageDriver: string;
  supabaseServiceKey: string | null;
  aiProvider: string;
  openaiApiKey: string | null;
  anthropicApiKey: string | null;
  dbConnectionTimeoutMs?: string | null;
}

export const DEFAULT_DB_CONNECTION_TIMEOUT_MS = 5_000;
export const MIN_DB_CONNECTION_TIMEOUT_MS = 100;
export const MAX_DB_CONNECTION_TIMEOUT_MS = 60_000;

export function parseDbConnectionTimeoutMs(raw: string | null | undefined): number | null {
  if (raw == null || raw.trim() === '') return DEFAULT_DB_CONNECTION_TIMEOUT_MS;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < MIN_DB_CONNECTION_TIMEOUT_MS || value > MAX_DB_CONNECTION_TIMEOUT_MS) {
    return null;
  }
  return value;
}

export class EnvironmentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvironmentValidationError';
  }
}

const MIN_SECRET_LENGTH = 32;

/** Obvious placeholders that must never reach a deployed environment. */
const WEAK_SECRET_PATTERNS = [/^secret$/i, /^password$/i, /change[-_ ]?me/i, /^catalogos-dev/i, /^test/i];

const VALID_STORAGE_DRIVERS = ['local', 'supabase'];
const VALID_AI_PROVIDERS = ['local', 'openai', 'anthropic'];

function isSupportedEnvironment(value: string): value is SupportedEnvironment {
  return (SUPPORTED_ENVIRONMENTS as readonly string[]).includes(value);
}

/**
 * A browser `Origin` header is scheme + host + port only. Reject values that could
 * never match (paths, queries, fragments, embedded credentials, non-HTTP schemes).
 */
function parseWebOrigin(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    // env.ts strips a single trailing slash; anything else must already equal its origin.
    if (url.origin !== value) return null;
    return url;
  } catch {
    return null;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.startsWith('127.') ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '[::1]'
  );
}

export function assertEnvironment(input: EnvironmentInput): void {
  const problems: string[] = [];
  const nodeEnv = input.nodeEnv?.trim() ?? '';

  // Fail closed: never guess an environment. The known development secret must not
  // be usable because NODE_ENV was omitted.
  if (!nodeEnv) {
    problems.push(
      `NODE_ENV is not set; set it explicitly to one of: ${SUPPORTED_ENVIRONMENTS.join(', ')}`,
    );
  } else if (!isSupportedEnvironment(nodeEnv)) {
    problems.push(`NODE_ENV "${nodeEnv}" is not supported; use one of: ${SUPPORTED_ENVIRONMENTS.join(', ')}`);
  }

  // Supabase Auth (JWT/JWKS) is not supported in this release. Refuse to start rather
  // than accepting the configuration and issuing incompatible local tokens.
  if (input.authMode === 'supabase') {
    problems.push(
      'AUTH_MODE=supabase is not supported in this release; use AUTH_MODE=local (Supabase Auth integration is incomplete)',
    );
  } else if (input.authMode !== 'local') {
    problems.push('AUTH_MODE must be "local"');
  }

  if (DEPLOYMENT_ENVIRONMENTS.has(nodeEnv)) {
    const secret = input.authSecret?.trim() ?? '';

    if (!secret) {
      problems.push('AUTH_SECRET is not set');
    } else if (secret === DEV_AUTH_SECRET) {
      problems.push('AUTH_SECRET is not set or is still the development fallback value');
    } else if (secret.length < MIN_SECRET_LENGTH) {
      problems.push(`AUTH_SECRET must be at least ${MIN_SECRET_LENGTH} characters long`);
    } else if (WEAK_SECRET_PATTERNS.some((pattern) => pattern.test(secret))) {
      problems.push('AUTH_SECRET looks like a placeholder or test value');
    }

    const webOrigin = input.webOrigin?.trim() ?? '';
    const parsedOrigin = webOrigin ? parseWebOrigin(webOrigin) : null;
    if (!webOrigin) {
      problems.push(
        'WEB_ORIGIN is not set; set it to the public web origin, for example https://catalog.example.com',
      );
    } else if (!parsedOrigin) {
      problems.push(
        'WEB_ORIGIN must be an absolute http(s) origin with no path, query or trailing slash',
      );
    } else if (isLoopbackHost(parsedOrigin.hostname)) {
      problems.push('WEB_ORIGIN must not point at a loopback address in staging or production');
    }

    if (!VALID_STORAGE_DRIVERS.includes(input.storageDriver)) {
      problems.push('STORAGE_DRIVER must be "local" or "supabase"');
    }
    if (input.storageDriver === 'supabase' && (!input.supabaseUrl || !input.supabaseServiceKey)) {
      problems.push('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required when STORAGE_DRIVER=supabase');
    }

    const databaseUrl = input.databaseUrl?.trim() ?? '';
    if (!databaseUrl) {
      problems.push('DATABASE_URL is required in staging and production');
    } else if (!/^postgres(?:ql)?:\/\/\S+/i.test(databaseUrl)) {
      problems.push('DATABASE_URL must start with postgres:// or postgresql://');
    }

    if (!VALID_AI_PROVIDERS.includes(input.aiProvider)) {
      problems.push('AI_PROVIDER must be "local", "openai" or "anthropic"');
    }
    if (input.aiProvider === 'openai' && !input.openaiApiKey) {
      problems.push('OPENAI_API_KEY is required when AI_PROVIDER=openai');
    }
    if (input.aiProvider === 'anthropic' && !input.anthropicApiKey) {
      problems.push('ANTHROPIC_API_KEY is required when AI_PROVIDER=anthropic');
    }
  }

  if (input.dbConnectionTimeoutMs !== undefined && input.dbConnectionTimeoutMs !== null && input.dbConnectionTimeoutMs.trim() !== '') {
    if (parseDbConnectionTimeoutMs(input.dbConnectionTimeoutMs) === null) {
      problems.push(
        `DB_CONNECTION_TIMEOUT_MS must be an integer between ${MIN_DB_CONNECTION_TIMEOUT_MS} and ${MAX_DB_CONNECTION_TIMEOUT_MS}`,
      );
    }
  }

  if (problems.length > 0) {
    throw new EnvironmentValidationError(`Refusing to start with an invalid configuration: ${problems.join('; ')}.`);
  }
}

/** @deprecated Use `assertEnvironment`. Kept as an alias for older call sites. */
export const assertProductionEnvironment = assertEnvironment;
