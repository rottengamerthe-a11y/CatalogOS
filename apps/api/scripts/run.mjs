#!/usr/bin/env node
/**
 * Cross-platform launcher for the API entry points.
 *
 * NODE_ENV must be explicit. The launcher supplies the environment implied by the npm
 * script (development for dev/seed/reset, production for start) when the caller has
 * not already chosen one. It never invents a value for an entry point that has no
 * declared default.
 *
 * Usage: node scripts/run.mjs <environment> <run|watch> <entry>
 */
import { spawn } from 'node:child_process';

const [, , environment, mode, entry] = process.argv;

if (!environment || !mode || !entry || !['run', 'watch'].includes(mode)) {
  console.error('Usage: node scripts/run.mjs <environment> <run|watch> <entry>');
  process.exit(1);
}

if (!process.env.NODE_ENV) process.env.NODE_ENV = environment;

const nodeArgs = ['--import', 'tsx'];
if (mode === 'watch') nodeArgs.push('--watch');
nodeArgs.push(entry);

const child = spawn(process.execPath, nodeArgs, {
  cwd: process.cwd(),
  env: process.env,
  stdio: 'inherit',
});

child.on('error', (error) => {
  console.error('Failed to start CatalogOS API:', error.message);
  process.exit(1);
});

child.on('close', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
