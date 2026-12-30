import os from 'node:os';
import path from 'node:path';
import { rmSync } from 'node:fs';

// Enforce strict test database isolation: tests must always use local embedded PGlite
// and must never connect to a remote PostgreSQL database (such as Supabase).
// DATABASE_URL must be set to empty BEFORE any application module loads env.ts.
// Node's process.loadEnvFile() preserves already-defined process.env keys,
// preventing the root .env from injecting a remote DATABASE_URL.
process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';

// Must be set before any application module reads env.ts.
const dataDir = path.join(os.tmpdir(), `catalogos-test-${process.pid}-${Date.now()}`);
process.env.CATALOGOS_DATA_DIR = dataDir;
process.env.AUTH_SECRET = 'catalogos-test-secret';
process.env.SEED_ON_EMPTY = 'false';
process.env.AI_PROVIDER = 'local';

process.on('exit', () => {
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of the throwaway PGlite directory.
  }
});
