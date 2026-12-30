import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { configureAuthRateLimitersForTest } from '../routes/auth.js';

describe('Phase 3.45 — Auth Rate Limiting & Security Headers', () => {
  afterEach(() => {
    configureAuthRateLimitersForTest();
  });

  it('enforces login per-IP and per-account+IP rate limits with 429 and Retry-After while isolating independent IPs', async () => {
    configureAuthRateLimitersForTest({ loginPerIp: 4, loginPerAccountIp: 2, registerPerIp: 10 });
    const app = await buildApp();
    try {
      const regRes = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        remoteAddress: '10.0.0.1',
        payload: {
          email: 'ratelimit-login@example.com',
          password: 'Password123!',
          fullName: 'Rate Limit User',
          organizationName: 'Rate Limit Org',
        },
      });
      expect(regRes.statusCode).toBe(201);

      // First 2 login attempts for same account+IP succeed / stay below limit
      const ok1 = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '10.0.0.1',
        payload: { email: 'ratelimit-login@example.com', password: 'Password123!' },
      });
      expect(ok1.statusCode).toBe(200);

      const bad2 = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '10.0.0.1',
        payload: { email: 'RateLimit-Login@Example.com', password: 'wrong-password' },
      });
      expect(bad2.statusCode).toBe(401);

      // 3rd attempt on same normalized email + IP hits per-account+IP limit (2)
      const blockedAccount = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '10.0.0.1',
        payload: { email: 'ratelimit-login@example.com', password: 'Password123!' },
      });
      expect(blockedAccount.statusCode).toBe(429);
      expect(Number(blockedAccount.headers['retry-after'])).toBeGreaterThanOrEqual(1);

      // Independent IP is NOT locked out for the same account
      const otherIp = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '10.0.0.2',
        payload: { email: 'ratelimit-login@example.com', password: 'Password123!' },
      });
      expect(otherIp.statusCode).toBe(200);

      // Different email on 10.0.0.1 is allowed until per-IP limit (4) is reached
      const diffAccount = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '10.0.0.1',
        payload: { email: 'other@example.com', password: 'wrong' },
      });
      expect(diffAccount.statusCode).toBe(401);

      const blockedIp = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '10.0.0.1',
        payload: { email: 'third@example.com', password: 'wrong' },
      });
      expect(blockedIp.statusCode).toBe(429);
      expect(Number(blockedIp.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    } finally {
      await app.close();
    }
  });

  it('enforces registration per-IP rate limit with 429 and Retry-After while isolating independent IPs', async () => {
    configureAuthRateLimitersForTest({ registerPerIp: 2 });
    const app = await buildApp();
    try {
      for (let i = 1; i <= 2; i += 1) {
        const res = await app.inject({
          method: 'POST',
          url: '/api/auth/register',
          remoteAddress: '10.1.0.1',
          payload: {
            email: `reg-limit-${i}@example.com`,
            password: 'Password123!',
            fullName: `Reg User ${i}`,
            organizationName: `Reg Org ${i}`,
          },
        });
        expect(res.statusCode).toBe(201);
      }

      const blocked = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        remoteAddress: '10.1.0.1',
        payload: {
          email: 'reg-limit-3@example.com',
          password: 'Password123!',
          fullName: 'Reg User 3',
          organizationName: 'Reg Org 3',
        },
      });
      expect(blocked.statusCode).toBe(429);
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThanOrEqual(1);

      const otherIp = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        remoteAddress: '10.1.0.2',
        payload: {
          email: 'reg-limit-other@example.com',
          password: 'Password123!',
          fullName: 'Reg Other',
          organizationName: 'Reg Other Org',
        },
      });
      expect(otherIp.statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });

  it('sets Helmet API security headers without breaking health or CORS', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/api/health',
        headers: { origin: 'http://localhost:5173' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
      expect(res.headers['x-powered-by']).toBeUndefined();
      // HSTS is disabled in test/development HTTP mode
      expect(res.headers['strict-transport-security']).toBeUndefined();
    } finally {
      await app.close();
    }
  });
});
