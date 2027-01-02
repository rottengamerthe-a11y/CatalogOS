import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  assertEnvironment,
  DEFAULT_DB_CONNECTION_TIMEOUT_MS,
  DEV_AUTH_SECRET,
  parseDbConnectionTimeoutMs,
} from './lib/env-validation.js';

/**
 * Load `.env` from the workspace directory first, then from the repository root.
 * Node's built-in loader keeps the dependency surface small; missing files are ignored.
 */
for (const candidate of [path.join(process.cwd(), '.env'), path.resolve(process.cwd(), '..', '..', '.env')]) {
  if (!existsSync(candidate)) continue;
  try {
    process.loadEnvFile(candidate);
    break;
  } catch {
    // Ignore malformed or unreadable env files; explicit process env always wins.
  }
}

const num = (v: string | undefined, fallback: number) => {  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const int = (v: string | undefined, fallback: number, min: number, max: number) => {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

const root = path.resolve(process.cwd());

// NODE_ENV is required and must be explicit. There is deliberately no default: a
// missing value must fail startup instead of silently selecting the development
// fallback secret.
const nodeEnv = process.env.NODE_ENV?.trim() ?? '';
const configuredSecret = process.env.AUTH_SECRET?.trim() ?? '';
const developmentOrTest = nodeEnv === 'development' || nodeEnv === 'test';

const rawDbConnectionTimeoutMs = process.env.DB_CONNECTION_TIMEOUT_MS?.trim() ?? null;

export const env = {
  nodeEnv,
  port: num(process.env.PORT, 4000),
  host: process.env.HOST?.trim() || '0.0.0.0',
  webOrigin: (process.env.WEB_ORIGIN ?? 'http://localhost:5173').trim().replace(/\/+$/, ''),
  webDistDir: process.env.WEB_DIST_DIR?.trim() ? path.resolve(process.env.WEB_DIST_DIR.trim()) : null,
  databaseUrl: process.env.DATABASE_URL?.trim() || null,
  dbConnectionTimeoutMs: rawDbConnectionTimeoutMs,
  dbConnectionTimeoutMsValue: parseDbConnectionTimeoutMs(rawDbConnectionTimeoutMs) ?? DEFAULT_DB_CONNECTION_TIMEOUT_MS,
  dbStatementTimeoutMs: int(process.env.DB_STATEMENT_TIMEOUT_MS, 30_000, 1_000, 300_000),
  dbIdleInTransactionTimeoutMs: int(process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS, 60_000, 5_000, 300_000),
  dbPoolIdleTimeoutMs: int(process.env.DB_POOL_IDLE_TIMEOUT_MS, 30_000, 1_000, 300_000),
  /** Directory for the embedded Postgres (PGlite) used when DATABASE_URL is absent. */
  dataDir: process.env.CATALOGOS_DATA_DIR
    ? path.resolve(process.env.CATALOGOS_DATA_DIR)
    : path.join(root, '.var'),
  // The fallback is only available in an explicitly selected development/test
  // environment. Deployments must provide their own strong secret.
  authSecret: configuredSecret || (developmentOrTest ? DEV_AUTH_SECRET : ''),
  authMode: (process.env.AUTH_MODE ?? 'local') as 'local' | 'supabase',
  supabaseUrl: process.env.SUPABASE_URL?.trim().replace(/\/+$/, '') || null,
  supabaseAnonKey: process.env.SUPABASE_ANON_KEY ?? null,
  supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? null,
  storageDriver: (process.env.STORAGE_DRIVER ?? 'local') as 'local' | 'supabase',
  storageBucket: process.env.SUPABASE_STORAGE_BUCKET ?? 'catalogue-files',
  storageTimeoutMs: int(process.env.STORAGE_TIMEOUT_MS, 15_000, 1_000, 120_000),
  maxUploadMb: num(process.env.MAX_UPLOAD_MB, 50),
  // Phase 3A accepts manufacturer documents only. ZIP archives are no longer
  // treated as a document format.
  allowedExtensions: (process.env.ALLOWED_EXTENSIONS ?? 'xlsx,xls,csv,pdf')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
  aiProvider: (process.env.AI_PROVIDER ?? 'local').toLowerCase(),
  aiModel: process.env.AI_MODEL ?? 'gpt-4o-mini',
  openaiApiKey: process.env.OPENAI_API_KEY ?? null,
  openaiBaseUrl: process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
  anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? null,
  anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com',
  /** Hard bounds for the optional model-assisted fallback. */
  aiTimeoutMs: int(process.env.AI_TIMEOUT_MS, 30_000, 1_000, 120_000),
  aiMaxRetries: int(process.env.AI_MAX_RETRIES, 2, 0, 5),
  aiMaxInputChars: int(process.env.AI_MAX_INPUT_CHARS, 24_000, 1_000, 200_000),
  aiMaxOutputTokens: int(process.env.AI_MAX_OUTPUT_TOKENS, 4_096, 256, 16_384),
  aiMaxProducts: int(process.env.AI_MAX_PRODUCTS, 50, 1, 200),
  aiRetryDelayMs: int(process.env.AI_RETRY_DELAY_MS, 250, 0, 5_000),
  pdfEntityAssemblyMode: (() => {
    const raw = (process.env.PDF_ENTITY_ASSEMBLY_MODE ?? 'enabled').trim().toLowerCase();
    if (raw === 'legacy') return 'legacy';
    if (raw === 'shadow') return 'shadow';
    return 'enabled';
  })() as 'legacy' | 'shadow' | 'enabled',
  persistenceBatchSize: int(process.env.PERSISTENCE_BATCH_SIZE, 200, 1, 1_000),
  workerMaxRecoveryAttempts: int(process.env.WORKER_MAX_RECOVERY_ATTEMPTS, 3, 1, 20),
  workerMaxManualRetries: int(process.env.WORKER_MAX_MANUAL_RETRIES, 5, 1, 50),
  jobExecutionTimeoutMs: int(process.env.JOB_EXECUTION_TIMEOUT_MS, 600_000, 1_000, 3_600_000),
  rateLimitPerMinute: num(process.env.RATE_LIMIT_PER_MINUTE, 300),
};

// Fail fast rather than silently accepting an unset/unknown environment, a development
// secret, or an unsupported authentication mode. Development and test must opt in
// explicitly; staging and production require a real secret.
assertEnvironment(env);

export function ensureDataDir(): void {
  for (const dir of [env.dataDir, path.join(env.dataDir, 'storage'), path.join(env.dataDir, 'exports')]) {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  }
}
