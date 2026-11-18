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
  supabaseUrl: string | null;
  storageDriver: string;
  supabaseServiceKey: string | null;
  aiProvider: string;
  openaiApiKey: string | null;
  anthropicApiKey: string | null;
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

    if (!VALID_STORAGE_DRIVERS.includes(input.storageDriver)) {
      problems.push('STORAGE_DRIVER must be "local" or "supabase"');
    }
    if (input.storageDriver === 'supabase' && (!input.supabaseUrl || !input.supabaseServiceKey)) {
      problems.push('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required when STORAGE_DRIVER=supabase');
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

  if (problems.length > 0) {
    throw new EnvironmentValidationError(`Refusing to start with an invalid configuration: ${problems.join('; ')}.`);
  }
}

/** @deprecated Use `assertEnvironment`. Kept as an alias for older call sites. */
export const assertProductionEnvironment = assertEnvironment;
