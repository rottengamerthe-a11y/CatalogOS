import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { env } from '../env.js';
import { getDb, resetDbLoaderForTest, type Db } from '../db/index.js';
import { HttpError } from '../lib/errors.js';
import { setStorageForTest, SupabaseStorage, type StorageDriver } from '../storage/index.js';

function createMultipartPdf(fileName = 'catalog.pdf', content = '%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF') {
  const boundary = '----CatalogOSTestBoundary';
  const body = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
      `Content-Type: application/pdf\r\n\r\n` +
      `${content}\r\n` +
      `--${boundary}--\r\n`,
    'utf8',
  );
  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

describe('Phase 3.45 — SupabaseStorage Resilience & Upload Compensation', () => {
  const originalFetch = globalThis.fetch;
  const origSupabaseUrl = env.supabaseUrl;
  const origSupabaseKey = env.supabaseServiceKey;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    env.supabaseUrl = origSupabaseUrl;
    env.supabaseServiceKey = origSupabaseKey;
    setStorageForTest(null);
    resetDbLoaderForTest();
    vi.restoreAllMocks();
  });

  function makeSupabaseStorage(timeoutMs = 200): SupabaseStorage {
    env.supabaseUrl = 'https://example.supabase.co';
    env.supabaseServiceKey = 'test-service-role-key';
    return new SupabaseStorage(timeoutMs);
  }

  it('handles successful put, get, remove, and signedUrl operations', async () => {
    const storage = makeSupabaseStorage();
    globalThis.fetch = vi.fn(async (input, init) => {
      const url = String(input);
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      if (url.includes('/object/sign/')) {
        return new Response(JSON.stringify({ signedURL: '/storage/v1/object/sign/token' }), { status: 200 });
      }
      if (init?.method === 'GET' || !init?.method) {
        return new Response(Buffer.from('pdf-bytes'), { status: 200 });
      }
      return new Response(null, { status: 200 });
    }) as typeof fetch;

    await expect(storage.put('org/proj/a.pdf', Buffer.from('pdf-bytes'), 'application/pdf')).resolves.toBeUndefined();
    await expect(storage.get('org/proj/a.pdf')).resolves.toEqual(Buffer.from('pdf-bytes'));
    await expect(storage.signedUrl('org/proj/a.pdf', 'a.pdf')).resolves.toBe(
      'https://example.supabase.co/storage/v1/object/sign/token',
    );
    await expect(storage.remove('org/proj/a.pdf')).resolves.toBeUndefined();
  });

  it('normalizes trailing slashes on SUPABASE_URL and prefixes /storage/v1 when signedURL is /object/sign/...', async () => {
    env.supabaseUrl = 'https://example.supabase.co///';
    env.supabaseServiceKey = 'test-service-role-key';
    const storage = new SupabaseStorage(200);

    globalThis.fetch = vi.fn(async (input) => {
      expect(String(input)).toBe('https://example.supabase.co/storage/v1/object/sign/catalogue-files/org/proj/a.pdf');
      return new Response(JSON.stringify({ signedURL: '/object/sign/catalogue-files/org/proj/a.pdf?token=abc' }), {
        status: 200,
      });
    }) as typeof fetch;

    await expect(storage.signedUrl('org/proj/a.pdf', 'a.pdf')).resolves.toBe(
      'https://example.supabase.co/storage/v1/object/sign/catalogue-files/org/proj/a.pdf?token=abc',
    );

    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ signedURL: '/storage/v1/object/sign/catalogue-files/org/proj/a.pdf?token=def' }),
        { status: 200 },
      );
    }) as typeof fetch;

    await expect(storage.signedUrl('org/proj/a.pdf', 'a.pdf')).resolves.toBe(
      'https://example.supabase.co/storage/v1/object/sign/catalogue-files/org/proj/a.pdf?token=def',
    );
  });

  it('omits Authorization Bearer header for sb_secret_ keys and keeps it for legacy JWT keys', async () => {
    env.supabaseUrl = 'https://example.supabase.co';
    const seenHeaders: Record<string, string>[] = [];
    globalThis.fetch = vi.fn(async (_input, init) => {
      const h = (init?.headers ?? {}) as Record<string, string>;
      seenHeaders.push(h);
      return new Response(null, { status: 200 });
    }) as typeof fetch;

    env.supabaseServiceKey = 'sb_secret_test_key_123';
    const modernStorage = new SupabaseStorage(200);
    await modernStorage.put('org/proj/modern.pdf', Buffer.from('pdf'), 'application/pdf');
    expect(seenHeaders[0]?.apikey).toBe('sb_secret_test_key_123');
    expect(seenHeaders[0]?.Authorization).toBeUndefined();

    env.supabaseServiceKey = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.legacy';
    const legacyStorage = new SupabaseStorage(200);
    await legacyStorage.put('org/proj/legacy.pdf', Buffer.from('pdf'), 'application/pdf');
    expect(seenHeaders[1]?.apikey).toBe('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.legacy');
    expect(seenHeaders[1]?.Authorization).toBe('Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.legacy');
  });

  it('classifies 404, 401/403, 5xx, network errors, and timeouts accurately without masking outages as 404', async () => {
    const storage = makeSupabaseStorage(40);

    // Genuine 404 on get -> 404; on remove -> idempotent success
    globalThis.fetch = vi.fn(async () => new Response('missing', { status: 404 })) as typeof fetch;
    await expect(storage.get('org/proj/missing.pdf')).rejects.toMatchObject({ statusCode: 404 });
    await expect(storage.remove('org/proj/missing.pdf')).resolves.toBeUndefined();

    // 401 / 403 -> 502 (never 404)
    for (const status of [401, 403]) {
      globalThis.fetch = vi.fn(async () => new Response('denied', { status })) as typeof fetch;
      await expect(storage.get('org/proj/a.pdf')).rejects.toMatchObject({ statusCode: 502 });
      await expect(storage.put('org/proj/a.pdf', Buffer.from('x'))).rejects.toMatchObject({ statusCode: 502 });
      await expect(storage.signedUrl('org/proj/a.pdf', 'a.pdf')).rejects.toMatchObject({ statusCode: 502 });
      await expect(storage.remove('org/proj/a.pdf')).rejects.toMatchObject({ statusCode: 502 });
    }

    // 503 -> 503, 500 -> 502
    globalThis.fetch = vi.fn(async () => new Response('unavailable', { status: 503 })) as typeof fetch;
    await expect(storage.get('org/proj/a.pdf')).rejects.toMatchObject({ statusCode: 503 });
    globalThis.fetch = vi.fn(async () => new Response('internal', { status: 500 })) as typeof fetch;
    await expect(storage.get('org/proj/a.pdf')).rejects.toMatchObject({ statusCode: 502 });

    // Network rejection -> 502
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    await expect(storage.get('org/proj/a.pdf')).rejects.toMatchObject({ statusCode: 502 });

    // Real AbortSignal timeout -> 504
    globalThis.fetch = vi.fn(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
          });
        }),
    ) as typeof fetch;
    await expect(storage.get('org/proj/slow.pdf')).rejects.toMatchObject({ statusCode: 504 });
    await expect(storage.put('org/proj/slow.pdf', Buffer.from('x'))).rejects.toMatchObject({ statusCode: 504 });
    await expect(storage.remove('org/proj/slow.pdf')).rejects.toMatchObject({ statusCode: 504 });
  });

  it('maps body-read timeouts to 504 and body-read network failures to 502 after 200 headers', async () => {
    const storage = makeSupabaseStorage(40);

    // Body-read timeout on get() (headers return 200, arrayBuffer() stalls)
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: () => new Promise<ArrayBuffer>(() => undefined),
    }) as unknown as Response) as typeof fetch;
    await expect(storage.get('org/proj/stalled-body.pdf')).rejects.toMatchObject({ statusCode: 504 });

    // Body-read timeout on signedUrl() (headers return 200, json() stalls)
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: () => new Promise<unknown>(() => undefined),
    }) as unknown as Response) as typeof fetch;
    await expect(storage.signedUrl('org/proj/stalled-sign.pdf', 'a.pdf')).rejects.toMatchObject({ statusCode: 504 });

    // Body-read network/stream failure on get() -> 502
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => {
        throw new TypeError('terminated');
      },
    }) as unknown as Response) as typeof fetch;
    await expect(storage.get('org/proj/drop-body.pdf')).rejects.toMatchObject({ statusCode: 502 });

    // Body-read network/parse failure on signedUrl() -> 502
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new TypeError('terminated');
      },
    }) as unknown as Response) as typeof fetch;
    await expect(storage.signedUrl('org/proj/drop-sign.pdf', 'a.pdf')).rejects.toMatchObject({ statusCode: 502 });
  });

  it('compensates orphaned storage objects when upload DB transaction fails and preserves DB error even if cleanup fails', async () => {
    const app = await buildApp();
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'upload-comp@example.com',
          password: 'Password123!',
          fullName: 'Upload Comp',
          organizationName: 'Upload Comp Org',
        },
      });
      expect(reg.statusCode).toBe(201);
      const { token, organization } = reg.json() as { token: string; organization: { id: string } };

      const proj = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { authorization: `Bearer ${token}` },
        payload: { name: 'Compensation Project' },
      });
      expect(proj.statusCode).toBe(201);
      const projectId = (proj.json() as { id: string }).id;

      // 1. Storage write failure: fails with 502, remove not called
      const putFailStorage: StorageDriver = {
        kind: 'supabase',
        put: vi.fn(async () => {
          throw new HttpError(502, 'Storage upload failed');
        }),
        get: vi.fn(),
        remove: vi.fn(),
        signedUrl: vi.fn(),
      };
      setStorageForTest(putFailStorage);
      const mp1 = createMultipartPdf('fail-put.pdf');
      const res1 = await app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/files`,
        headers: { authorization: `Bearer ${token}`, 'content-type': mp1.contentType },
        payload: mp1.body,
      });
      expect(res1.statusCode).toBe(502);
      expect(putFailStorage.remove).not.toHaveBeenCalled();

      // 2. Successful storage write + successful DB persistence
      const writtenKeys: string[] = [];
      const removedKeys: string[] = [];
      const okStorage: StorageDriver = {
        kind: 'local',
        put: vi.fn(async (key) => {
          writtenKeys.push(key);
        }),
        get: vi.fn(),
        remove: vi.fn(async (key) => {
          removedKeys.push(key);
        }),
        signedUrl: vi.fn(async (key) => `/api/files/raw?key=${key}`),
      };
      setStorageForTest(okStorage);
      const mp2 = createMultipartPdf('ok-upload.pdf');
      const res2 = await app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/files`,
        headers: { authorization: `Bearer ${token}`, 'content-type': mp2.contentType },
        payload: mp2.body,
      });
      expect(res2.statusCode).toBe(201);
      expect(writtenKeys).toHaveLength(1);
      expect(writtenKeys[0]).toMatch(new RegExp(`^${organization.id}/${projectId}/`));
      expect(removedKeys).toHaveLength(0);

      // 3. DB failure after successful storage write -> cleanup removes exact newly uploaded key & preserves DB error
      const db = await getDb();
      const origTx = db.transaction.bind(db);
      vi.spyOn(db, 'transaction').mockImplementationOnce(async () => {
        throw Object.assign(new Error('simulated DB outage'), { code: '57P01' });
      });

      const mp3 = createMultipartPdf('db-fail-cleanup-ok.pdf');
      const res3 = await app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/files`,
        headers: { authorization: `Bearer ${token}`, 'content-type': mp3.contentType },
        payload: mp3.body,
      });
      expect(res3.statusCode).toBe(503);
      expect(writtenKeys).toHaveLength(2);
      expect(removedKeys).toEqual([writtenKeys[1]]);
      expect(removedKeys[0]).not.toBe(writtenKeys[0]);

      // 4. Cleanup failure after DB failure -> original DB error preserved (not masked by cleanup failure)
      (okStorage.remove as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new HttpError(502, 'Storage delete failed'));
      vi.spyOn(db, 'transaction').mockImplementationOnce(async () => {
        throw Object.assign(new Error('simulated DB outage 2'), { code: '57P01' });
      });
      const mp4 = createMultipartPdf('db-fail-cleanup-fail.pdf');
      const res4 = await app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/files`,
        headers: { authorization: `Bearer ${token}`, 'content-type': mp4.contentType },
        payload: mp4.body,
      });
      expect(res4.statusCode).toBe(503);
      expect(writtenKeys).toHaveLength(3);
      db.transaction = origTx as Db['transaction'];
    } finally {
      await app.close();
    }
  });
});
