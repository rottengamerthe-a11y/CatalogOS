import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { assertEnvironment, DEV_AUTH_SECRET } from './lib/env-validation.js';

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

const bool = (v: string | undefined, fallback = false) =>
  v == null ? fallback : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());

const num = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const root = path.resolve(process.cwd());

// NODE_ENV is required and must be explicit. There is deliberately no default: a
// missing value must fail startup instead of silently selecting the development
// fallback secret.
const nodeEnv = process.env.NODE_ENV?.trim() ?? '';
const configuredSecret = process.env.AUTH_SECRET?.trim() ?? '';
const developmentOrTest = nodeEnv === 'development' || nodeEnv === 'test';

export const env = {
  nodeEnv,
  port: num(process.env.PORT, 4000),
  webOrigin: process.env.WEB_ORIGIN ?? 'http://localhost:5173',
  databaseUrl: process.env.DATABASE_URL?.trim() || null,
  /** Directory for the embedded Postgres (PGlite) used when DATABASE_URL is absent. */
  dataDir: process.env.CATALOGOS_DATA_DIR
    ? path.resolve(process.env.CATALOGOS_DATA_DIR)
    : path.join(root, '.var'),
  // The fallback is only available in an explicitly selected development/test
  // environment. Deployments must provide their own strong secret.
  authSecret: configuredSecret || (developmentOrTest ? DEV_AUTH_SECRET : ''),
  authMode: (process.env.AUTH_MODE ?? 'local') as 'local' | 'supabase',
  supabaseUrl: process.env.SUPABASE_URL ?? null,
  supabaseAnonKey: process.env.SUPABASE_ANON_KEY ?? null,
  supabaseServiceKey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? null,
  storageDriver: (process.env.STORAGE_DRIVER ?? 'local') as 'local' | 'supabase',
  storageBucket: process.env.SUPABASE_STORAGE_BUCKET ?? 'catalogue-files',
  maxUploadMb: num(process.env.MAX_UPLOAD_MB, 50),
  allowedExtensions: (process.env.ALLOWED_EXTENSIONS ?? 'xlsx,xls,csv,pdf,zip')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean),
  aiProvider: (process.env.AI_PROVIDER ?? 'local').toLowerCase(),
  aiModel: process.env.AI_MODEL ?? 'gpt-4o-mini',
  openaiApiKey: process.env.OPENAI_API_KEY ?? null,
  openaiBaseUrl: process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1',
  anthropicApiKey: process.env.ANTHROPIC_API_KEY ?? null,
  anthropicBaseUrl: process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com',
  seedOnEmpty: bool(process.env.SEED_ON_EMPTY, true),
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
