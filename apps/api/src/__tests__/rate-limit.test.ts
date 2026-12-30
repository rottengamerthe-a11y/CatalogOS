import { describe, expect, it } from 'vitest';
import { FixedWindowRateLimiter } from '../lib/rate-limit.js';

describe('Phase 3.45.2 — FixedWindowRateLimiter Bounded Memory & Fail-Closed Saturation', () => {
  it('enforces limits per key and resets cleanly after window expiry', () => {
    const limiter = new FixedWindowRateLimiter(2, 1_000, 10);
    const t0 = 10_000;

    expect(limiter.consume('ip-1', t0)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.consume('ip-1', t0 + 100)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.consume('ip-1', t0 + 200)).toEqual({ allowed: false, retryAfterSeconds: 1 });

    // Window expires at t0 + 1_000
    expect(limiter.consume('ip-1', t0 + 1_000)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.size).toBe(1);
  });

  it('reclaims expired buckets when capacity is reached before admitting new keys', () => {
    const limiter = new FixedWindowRateLimiter(2, 1_000, 3);
    const t0 = 20_000;

    expect(limiter.consume('k1', t0).allowed).toBe(true);
    expect(limiter.consume('k2', t0).allowed).toBe(true);
    expect(limiter.consume('k3', t0 + 500).allowed).toBe(true);
    expect(limiter.size).toBe(3);

    // At t0 + 1_000, k1 and k2 have expired while k3 is still active
    expect(limiter.consume('k4', t0 + 1_000)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.size).toBe(2); // k3 + k4
  });

  it('fails closed on unseen keys when saturated with active buckets without evicting active limits', () => {
    const limiter = new FixedWindowRateLimiter(2, 60_000, 3);
    const t0 = 30_000;

    expect(limiter.consume('active-1', t0).allowed).toBe(true);
    expect(limiter.consume('active-2', t0 + 10_000).allowed).toBe(true);
    expect(limiter.consume('active-3', t0 + 20_000).allowed).toBe(true);
    expect(limiter.size).toBe(3);

    // Saturation: unseen key must fail closed, and map size must stay bounded at 3
    const overflow = limiter.consume('attacker-unseen', t0 + 25_000);
    expect(overflow.allowed).toBe(false);
    expect(overflow.retryAfterSeconds).toBe(35); // active-1 expires at t0 + 60_000 (35s remaining)
    expect(limiter.size).toBe(3);

    // Existing active buckets are still tracked and enforced (never evicted to allow bypass)
    expect(limiter.consume('active-1', t0 + 26_000)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.consume('active-1', t0 + 27_000)).toEqual({ allowed: false, retryAfterSeconds: 33 });

    // Once active-1 expires at t0 + 60_000, capacity frees up cleanly
    expect(limiter.consume('legit-new', t0 + 60_000)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.size).toBe(3); // active-2, active-3, legit-new
  });
});
