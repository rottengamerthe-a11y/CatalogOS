import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { env, ensureDataDir } from '../env.js';
import { HttpError } from '../lib/errors.js';

export interface StorageDriver {
  readonly kind: 'local' | 'supabase';
  put(key: string, data: Buffer, contentType?: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  remove(key: string): Promise<void>;
  /** Returns a time-limited download URL (absolute for Supabase, API-relative for local). */
  signedUrl(key: string, fileName: string, expiresInSeconds?: number): Promise<string>;
  publicUrl?(key: string): string;
}

class LocalStorage implements StorageDriver {
  readonly kind = 'local' as const;
  private readonly base: string;
  constructor() {
    ensureDataDir();
    this.base = path.join(env.dataDir, 'storage');
  }
  private resolve(key: string): string {
    const base = path.resolve(this.base);
    const full = path.resolve(base, key);
    const relative = path.relative(base, full);
    // A key must stay strictly below the storage root. `path.relative` is used
    // instead of a prefix check so sibling directories such as `storage-evil`
    // can never be reached.
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw new HttpError(400, 'Invalid storage key');
    }
    return full;
  }
  async put(key: string, data: Buffer): Promise<void> {
    const full = this.resolve(key);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, data);
  }
  async get(key: string): Promise<Buffer> {
    try {
      return await readFile(this.resolve(key));
    } catch {
      throw new HttpError(404, 'The stored file could not be found');
    }
  }
  async remove(key: string): Promise<void> {
    await rm(this.resolve(key), { force: true });
  }
  async signedUrl(key: string, fileName: string): Promise<string> {
    const token = signStorageToken(key, fileName);
    return `/api/files/raw?token=${encodeURIComponent(token)}`;
  }
}

export function signStorageToken(key: string, fileName: string, ttlSeconds = 60 * 30): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = Buffer.from(JSON.stringify({ key, fileName, exp })).toString('base64url');
  const sig = createHmac('sha256', env.authSecret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyStorageToken(token: string): { key: string; fileName: string; exp: number } {
  const parts = token.split('.');
  // Exactly two base64url segments: an extra separator is malformed, not a valid
  // payload whose signature happens to contain a dot.
  if (parts.length !== 2) throw new HttpError(401, 'Invalid download token');
  const [payload, sig] = parts as [string, string];
  if (!payload || !sig) throw new HttpError(401, 'Invalid download token');
  // A SHA-256 HMAC encoded with base64url is always 43 characters.
  if (!/^[A-Za-z0-9_-]{43}$/.test(sig)) throw new HttpError(401, 'Invalid download token');

  const expected = createHmac('sha256', env.authSecret).update(payload).digest('base64url');
  // Compare the canonical base64url encodings in constant time. Comparing decoded
  // bytes would accept a tampered string whose only changed bits are base64 padding.
  const expectedBytes = Buffer.from(expected, 'ascii');
  const providedBytes = Buffer.from(sig, 'ascii');
  if (providedBytes.length !== expectedBytes.length || !timingSafeEqual(providedBytes, expectedBytes)) {
    throw new HttpError(401, 'Invalid download token');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw new HttpError(401, 'Invalid download token');
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as { key?: unknown }).key !== 'string' ||
    typeof (parsed as { fileName?: unknown }).fileName !== 'string' ||
    typeof (parsed as { exp?: unknown }).exp !== 'number' ||
    !Number.isFinite((parsed as { exp: number }).exp)
  ) {
    throw new HttpError(401, 'Invalid download token');
  }
  const { key, fileName, exp } = parsed as { key: string; fileName: string; exp: number };
  if (exp < Math.floor(Date.now() / 1000)) throw new HttpError(410, 'Download link has expired');
  return { key, fileName, exp };
}

export class SupabaseStorage implements StorageDriver {
  readonly kind = 'supabase' as const;
  private readonly rootUrl: string;
  private readonly baseUrl: string;
  private readonly bucket: string;
  private readonly key: string;
  private readonly timeoutMs: number;
  constructor(timeoutMs = env.storageTimeoutMs) {
    if (!env.supabaseUrl || !env.supabaseServiceKey) {
      throw new HttpError(500, 'Supabase storage requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
    }
    this.rootUrl = env.supabaseUrl.trim().replace(/\/+$/, '');
    this.baseUrl = `${this.rootUrl}/storage/v1`;
    this.bucket = env.storageBucket;
    this.key = env.supabaseServiceKey;
    this.timeoutMs = timeoutMs;
  }
  private headers(extra: Record<string, string> = {}): Record<string, string> {
    const auth: Record<string, string> = this.key.startsWith('sb_secret_')
      ? {}
      : { Authorization: `Bearer ${this.key}` };
    return { ...auth, apikey: this.key, ...extra };
  }
  private mapTransportError(err: unknown, operation: string): HttpError {
    if (err instanceof HttpError) return err;
    const name = err instanceof Error ? err.name : '';
    if (name === 'TimeoutError' || name === 'AbortError') {
      return new HttpError(504, `Storage ${operation} timed out`);
    }
    return new HttpError(502, `Storage ${operation} failed: upstream unreachable`);
  }
  private async request(
    url: string,
    init: RequestInit,
    operation: string,
    signal: AbortSignal = AbortSignal.timeout(this.timeoutMs),
  ): Promise<Response> {
    try {
      return await fetch(url, {
        ...init,
        signal,
      });
    } catch (err) {
      throw this.mapTransportError(err, operation);
    }
  }
  private async readWithSignal<T>(signal: AbortSignal, read: () => Promise<T>, operation: string): Promise<T> {
    if (signal.aborted) {
      throw this.mapTransportError(signal.reason ?? new DOMException('The operation was aborted due to timeout', 'TimeoutError'), operation);
    }
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        read(),
        new Promise<never>((_, reject) => {
          onAbort = () => {
            reject(signal.reason ?? new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } catch (err) {
      throw this.mapTransportError(err, operation);
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
  private classifyErrorResponse(operation: string, status: number): HttpError {
    const baseMessage =
      operation === 'signed URL generation'
        ? `Could not create a download URL (status ${status})`
        : status === 401 || status === 403
          ? `Storage authentication or permission error (status ${status})`
          : status === 408 || status === 504
            ? `Storage ${operation} timed out (status ${status})`
            : status === 429 || status === 503
              ? `Storage service is temporarily unavailable (status ${status})`
              : `Storage ${operation} failed (status ${status})`;

    if (status === 408 || status === 504) {
      return new HttpError(504, baseMessage);
    }
    if (status === 429 || status === 503) {
      return new HttpError(503, baseMessage);
    }
    return new HttpError(502, baseMessage);
  }
  async put(key: string, data: Buffer, contentType = 'application/octet-stream'): Promise<void> {
    const res = await this.request(
      `${this.baseUrl}/object/${this.bucket}/${key}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': contentType, 'x-upsert': 'true' }),
        body: new Uint8Array(data),
      },
      'upload',
    );
    if (!res.ok) throw this.classifyErrorResponse('upload', res.status);
  }
  async get(key: string): Promise<Buffer> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    const res = await this.request(
      `${this.baseUrl}/object/${this.bucket}/${key}`,
      { headers: this.headers() },
      'download',
      signal,
    );
    if (res.status === 404) throw new HttpError(404, 'The stored file could not be found');
    if (!res.ok) throw this.classifyErrorResponse('download', res.status);
    const raw = await this.readWithSignal(signal, () => res.arrayBuffer(), 'download');
    return Buffer.from(raw);
  }
  async remove(key: string): Promise<void> {
    const safeKeyPrefix = key.slice(0, 64);
    let res: Response;
    try {
      res = await this.request(
        `${this.baseUrl}/object/${this.bucket}/${key}`,
        { method: 'DELETE', headers: this.headers() },
        'delete',
      );
    } catch (err) {
      console.warn(
        '[storage.remove.error]',
        JSON.stringify({
          keyPrefix: safeKeyPrefix,
          statusCode: err instanceof HttpError ? err.statusCode : 502,
          message: err instanceof Error ? err.message : 'Storage delete failed',
        }),
      );
      throw err;
    }
    if (!res.ok && res.status !== 404) {
      console.warn(
        '[storage.remove.error]',
        JSON.stringify({
          keyPrefix: safeKeyPrefix,
          status: res.status,
        }),
      );
      throw this.classifyErrorResponse('delete', res.status);
    }
  }
  async signedUrl(key: string, _fileName: string, expiresInSeconds = 1800): Promise<string> {
    const signal = AbortSignal.timeout(this.timeoutMs);
    const res = await this.request(
      `${this.baseUrl}/object/sign/${this.bucket}/${key}`,
      {
        method: 'POST',
        headers: this.headers({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ expiresIn: expiresInSeconds }),
      },
      'signed URL generation',
      signal,
    );
    if (!res.ok) throw this.classifyErrorResponse('signed URL generation', res.status);
    const body = await this.readWithSignal(
      signal,
      () => res.json() as Promise<{ signedURL?: unknown }>,
      'signed URL generation',
    );
    if (typeof body?.signedURL !== 'string' || !body.signedURL) {
      throw new HttpError(502, 'Could not create a download URL (invalid response)');
    }
    const signed = body.signedURL;
    if (/^https?:\/\//i.test(signed)) {
      return signed;
    }
    if (signed.startsWith('/storage/v1/')) {
      return `${this.rootUrl}${signed}`;
    }
    if (signed.startsWith('storage/v1/')) {
      return `${this.rootUrl}/${signed}`;
    }
    const normalizedPath = signed.startsWith('/') ? signed : `/${signed}`;
    return `${this.baseUrl}${normalizedPath}`;
  }
}

let driver: StorageDriver | null = null;
export function getStorage(): StorageDriver {
  if (!driver) {
    driver = env.storageDriver === 'supabase' ? new SupabaseStorage() : new LocalStorage();
  }
  return driver;
}

export function setStorageForTest(custom: StorageDriver | null): void {
  driver = custom;
}

export function newStorageKey(organizationId: string, projectId: string, fileName: string): string {
  const safe = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
  return `${organizationId}/${projectId}/${randomUUID()}-${safe}`;
}
