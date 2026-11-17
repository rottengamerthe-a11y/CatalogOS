import { createHmac, randomUUID } from 'node:crypto';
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
    const full = path.resolve(this.base, key);
    if (!full.startsWith(path.resolve(this.base))) throw new HttpError(400, 'Invalid storage key');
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
  const [payload, sig] = token.split('.');
  if (!payload || !sig) throw new HttpError(401, 'Invalid download token');
  const expected = createHmac('sha256', env.authSecret).update(payload).digest('base64url');
  if (expected !== sig) throw new HttpError(401, 'Invalid download token');
  const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString()) as {
    key: string;
    fileName: string;
    exp: number;
  };
  if (parsed.exp < Math.floor(Date.now() / 1000)) throw new HttpError(410, 'Download link has expired');
  return parsed;
}

class SupabaseStorage implements StorageDriver {
  readonly kind = 'supabase' as const;
  private readonly baseUrl: string;
  private readonly bucket: string;
  private readonly key: string;
  constructor() {
    if (!env.supabaseUrl || !env.supabaseServiceKey) {
      throw new HttpError(500, 'Supabase storage requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY');
    }
    this.baseUrl = `${env.supabaseUrl}/storage/v1`;
    this.bucket = env.storageBucket;
    this.key = env.supabaseServiceKey;
  }
  private headers(extra: Record<string, string> = {}) {
    return { Authorization: `Bearer ${this.key}`, apikey: this.key, ...extra };
  }
  async put(key: string, data: Buffer, contentType = 'application/octet-stream'): Promise<void> {
    const res = await fetch(`${this.baseUrl}/object/${this.bucket}/${key}`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': contentType, 'x-upsert': 'true' }),
      body: new Uint8Array(data),
    });
    if (!res.ok) throw new HttpError(502, `Storage upload failed: ${await res.text()}`);
  }
  async get(key: string): Promise<Buffer> {
    const res = await fetch(`${this.baseUrl}/object/${this.bucket}/${key}`, { headers: this.headers() });
    if (!res.ok) throw new HttpError(404, 'The stored file could not be found');
    return Buffer.from(await res.arrayBuffer());
  }
  async remove(key: string): Promise<void> {
    await fetch(`${this.baseUrl}/object/${this.bucket}/${key}`, { method: 'DELETE', headers: this.headers() });
  }
  async signedUrl(key: string, _fileName: string, expiresInSeconds = 1800): Promise<string> {
    const res = await fetch(`${this.baseUrl}/object/sign/${this.bucket}/${key}`, {
      method: 'POST',
      headers: this.headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ expiresIn: expiresInSeconds }),
    });
    if (!res.ok) throw new HttpError(502, `Could not sign download URL: ${await res.text()}`);
    const body = (await res.json()) as { signedURL: string };
    return `${env.supabaseUrl}${body.signedURL}`;
  }
}

let driver: StorageDriver | null = null;
export function getStorage(): StorageDriver {
  if (!driver) {
    driver = env.storageDriver === 'supabase' ? new SupabaseStorage() : new LocalStorage();
  }
  return driver;
}

export function newStorageKey(organizationId: string, projectId: string, fileName: string): string {
  const safe = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
  return `${organizationId}/${projectId}/${randomUUID()}-${safe}`;
}
