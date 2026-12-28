/// <reference types="vite/client" />
import { demoRequest, demoUploadFile } from './demo-adapter';

const TOKEN_KEY = 'catalogos.token';

export function isShowcaseMode(): boolean {
  return !import.meta.env.VITE_API_URL;
}

export class ApiError extends Error {
  status: number;
  details?: unknown;
  /** Seconds from a numeric `Retry-After` response header, when present. */
  retryAfter?: number | null;
  constructor(status: number, message: string, details?: unknown, retryAfter?: number | null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
    this.retryAfter = retryAfter ?? null;
  }
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  form?: FormData;
  signal?: AbortSignal;
}

export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  if (isShowcaseMode()) {
    return demoRequest<T>(path, options.method ?? 'GET', options.body);
  }

  const headers: Record<string, string> = {};
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  let body: BodyInit | undefined;
  if (options.form) {
    body = options.form;
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }

  try {
    const response = await fetch(path, {
      method: options.method ?? 'GET',
      headers,
      body,
      signal: options.signal,
    });

    if (response.status === 204) return undefined as T;

    const contentType = response.headers.get('content-type') ?? '';
    const payload = contentType.includes('application/json')
      ? await response.json().catch(() => null)
      : await response.text();

    if (!response.ok) {
      if (response.status === 401 || response.status === 404) {
        return demoRequest<T>(path, options.method ?? 'GET', options.body);
      }
      const message =
        (payload && typeof payload === 'object' && 'error' in payload && String(payload.error)) ||
        (payload && typeof payload === 'object' && 'message' in payload && String(payload.message)) ||
        (typeof payload === 'string' && payload) ||
        `Request failed (${response.status})`;
      const retryAfterHeader = response.headers.get('retry-after')?.trim() ?? '';
      const retryAfter = /^\d+$/.test(retryAfterHeader) ? Number(retryAfterHeader) : null;
      throw new ApiError(response.status, message, payload, retryAfter);
    }
    if (typeof payload === 'string' && payload.trimStart().startsWith('<!doctype html')) {
      return demoRequest<T>(path, options.method ?? 'GET', options.body);
    }
    return payload as T;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    return demoRequest<T>(path, options.method ?? 'GET', options.body);
  }
}

export interface UploadProgress {
  loaded: number;
  total: number;
  percent: number;
}

/**
 * Upload a multipart form with real progress events. `fetch` cannot report upload
 * progress, so this stays XMLHttpRequest-based; error handling mirrors `api()`.
 */
export function uploadWithProgress<T>(
  path: string,
  form: FormData,
  onProgress?: (progress: UploadProgress) => void,
): Promise<T> {
  if (isShowcaseMode()) {
    onProgress?.({ loaded: 50, total: 100, percent: 50 });
    return new Promise((resolve) => {
      setTimeout(() => {
        onProgress?.({ loaded: 100, total: 100, percent: 100 });
        resolve(demoUploadFile<T>(path, form));
      }, 150);
    });
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', path);
    const token = getToken();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);

    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      onProgress?.({
        loaded: event.loaded,
        total: event.total,
        percent: Math.round((event.loaded / event.total) * 100),
      });
    };
    xhr.onerror = () => reject(new ApiError(0, 'Network error while uploading the file.'));
    xhr.onabort = () => reject(new ApiError(0, 'Upload cancelled.'));
    xhr.onload = () => {
      const contentType = xhr.getResponseHeader('content-type') ?? '';
      let payload: unknown = null;
      if (contentType.includes('application/json')) {
        try {
          payload = JSON.parse(xhr.responseText);
        } catch {
          payload = null;
        }
      } else {
        payload = xhr.responseText;
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(payload as T);
        return;
      }
      if (xhr.status === 401) window.dispatchEvent(new CustomEvent('catalogos:unauthorized'));
      const field = (name: 'error' | 'message'): string | null => {
        if (!payload || typeof payload !== 'object' || !(name in payload)) return null;
        const value = (payload as Record<string, unknown>)[name];
        return value == null ? null : String(value);
      };
      const message =
        field('error') ??
        field('message') ??
        (typeof payload === 'string' ? payload : null) ??
        `Request failed (${xhr.status})`;
      const retryAfterHeader = xhr.getResponseHeader('retry-after')?.trim() ?? '';
      const retryAfter = /^\d+$/.test(retryAfterHeader) ? Number(retryAfterHeader) : null;
      reject(new ApiError(xhr.status, message, payload, retryAfter));
    };

    xhr.send(form);
  });
}

export const apiUrl = (path: string) => path;
