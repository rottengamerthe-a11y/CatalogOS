import os from 'node:os';
import path from 'node:path';
import { rmSync } from 'node:fs';

// Must be set before any application module reads env.ts.
const dataDir = path.join(os.tmpdir(), `catalogos-test-${process.pid}-${Date.now()}`);
process.env.NODE_ENV = 'test';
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
