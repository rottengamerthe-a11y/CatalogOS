import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../app.js';

describe('Phase 3.87 — Single-Origin Static & SPA Serving', () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'catalogos-spa-'));
  const assetsDir = path.join(tempDir, 'assets');
  mkdirSync(assetsDir, { recursive: true });
  writeFileSync(path.join(tempDir, 'index.html'), '<!doctype html><html><body>CatalogOS SPA</body></html>');
  writeFileSync(path.join(assetsDir, 'app-abc.js'), 'console.log("catalogos");');

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('serves index.html with Cache-Control: no-store on /, SPA routes, and /accept-invite without auth, while enforcing auth and JSON 404 on /api/*', async () => {
    const app = await buildApp({ webDistDir: tempDir });
    try {
      for (const url of ['/', '/projects/123', '/accept-invite?token=xyz']) {
        const res = await app.inject({ method: 'GET', url });
        expect(res.statusCode).toBe(200);
        expect(res.headers['content-type']).toContain('text/html');
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.body).toContain('CatalogOS SPA');
      }

      const assetRes = await app.inject({ method: 'GET', url: '/assets/app-abc.js' });
      expect(assetRes.statusCode).toBe(200);
      expect(assetRes.headers['cache-control']).toBe('public, max-age=31536000, immutable');
      expect(assetRes.body).toContain('console.log("catalogos");');

      const unauthApi = await app.inject({ method: 'GET', url: '/api/projects' });
      expect(unauthApi.statusCode).toBe(401);

      const unauthNotFound = await app.inject({ method: 'GET', url: '/api/nonexistent-route' });
      expect([401, 404]).toContain(unauthNotFound.statusCode);
      expect(unauthNotFound.headers['content-type']).toContain('application/json');
      expect(unauthNotFound.body).not.toContain('CatalogOS SPA');

      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'spa-test@example.com',
          password: 'Password123!',
          fullName: 'SPA Test',
          organizationName: 'SPA Test Org',
        },
      });
      expect(reg.statusCode).toBe(201);
      const { token } = reg.json() as { token: string };

      const authNotFound = await app.inject({
        method: 'GET',
        url: '/api/nonexistent-route',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(authNotFound.statusCode).toBe(404);
      expect(authNotFound.headers['content-type']).toContain('application/json');
      expect(authNotFound.body).not.toContain('CatalogOS SPA');
    } finally {
      await app.close();
    }
  });
});
