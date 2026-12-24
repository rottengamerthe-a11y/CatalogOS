import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Guards the deployment invariants that are easy to break silently: the production
 * launcher imports `tsx`, so it must be installed by `npm ci --omit=dev`, and
 * `process.loadEnvFile` requires Node 20.12 or newer.
 */

const here = path.dirname(fileURLToPath(import.meta.url));

function readJson(...segments: string[]): Record<string, any> {
  return JSON.parse(readFileSync(path.join(here, ...segments), 'utf8')) as Record<string, any>;
}

describe('deployment manifest invariants', () => {
  const apiManifest = readJson('..', '..', 'package.json');
  const rootManifest = readJson('..', '..', '..', '..', 'package.json');

  it('keeps the TypeScript runtime loader in production dependencies', () => {
    expect(apiManifest.dependencies?.tsx).toBeTruthy();
    expect(apiManifest.devDependencies?.tsx).toBeUndefined();
  });

  it('requires a Node version that supports process.loadEnvFile', () => {
    expect(rootManifest.engines?.node).toBe('>=20.12');
    expect(apiManifest.engines?.node).toBe('>=20.12');
  });
});
