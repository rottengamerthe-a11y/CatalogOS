export class HttpError extends Error {
  readonly statusCode: number;
  readonly details?: unknown;
  constructor(statusCode: number, message: string, details?: unknown) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.details = details;
  }
}

export const badRequest = (message: string, details?: unknown) => new HttpError(400, message, details);
export const unauthorized = (message = 'Authentication required') => new HttpError(401, message);
export const forbidden = (message = 'You do not have permission to perform this action') => new HttpError(403, message);
export const notFound = (message = 'Not found') => new HttpError(404, message);
export const conflict = (message: string) => new HttpError(409, message);
export const unprocessable = (message: string, details?: unknown) => new HttpError(422, message, details);
export const tooManyRequests = (message = 'Too many attempts. Try again shortly.') => new HttpError(429, message);
export const tooLarge = (message: string) => new HttpError(413, message);

/** PostgreSQL unique_violation, thrown by both node-postgres and PGlite. */
export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === '23505'
  );
}

/**
 * Serialization failure (40001) or deadlock detected (40P01). Both are safe to retry;
 * surfacing them as a controlled 503 avoids a generic 500 and an opaque failure.
 */
export function isRetryableTransactionError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = (error as { code?: unknown }).code;
  return code === '40001' || code === '40P01';
}

const DB_NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'EAI_AGAIN',
]);

const DB_UNAVAILABLE_SQLSTATES = new Set(['53300', '53400', '57P01', '57P02', '57P03']);

const PG_POOL_UNAVAILABLE_MESSAGES = new Set([
  'Connection terminated due to connection timeout',
  'timeout exceeded when trying to connect',
  'Connection terminated unexpectedly',
  'Cannot use a pool after calling end on the pool',
]);

function matchesDbUnavailableSignal(candidate: unknown): boolean {
  if (typeof candidate !== 'object' || candidate === null) return false;
  const rec = candidate as { code?: unknown; message?: unknown };
  if (typeof rec.code === 'string') {
    if (DB_NETWORK_ERROR_CODES.has(rec.code)) return true;
    if (/^08[0-9A-Z]{3}$/i.test(rec.code)) return true;
    if (DB_UNAVAILABLE_SQLSTATES.has(rec.code.toUpperCase())) return true;
  }
  if (candidate instanceof Error && PG_POOL_UNAVAILABLE_MESSAGES.has(candidate.message)) {
    return true;
  }
  return false;
}

/**
 * Identifies transient PostgreSQL / pool availability failures (network drops,
 * connection acquisition timeouts, class 08 connection errors, 53300/53400 capacity,
 * and 57P01-57P03 shutdown states) so routes can return HTTP 503 instead of 500.
 */
export function isDbUnavailableError(error: unknown): boolean {
  if (matchesDbUnavailableSignal(error)) return true;
  if (typeof error === 'object' && error !== null && 'cause' in error) {
    return matchesDbUnavailableSignal((error as { cause?: unknown }).cause);
  }
  return false;
}

/** PostgreSQL query_canceled (57014), raised when server-side statement_timeout fires. */
export function isStatementTimeoutError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const rec = error as { code?: unknown; cause?: unknown };
  if (rec.code === '57014') return true;
  if (rec.cause && typeof rec.cause === 'object') {
    return (rec.cause as { code?: unknown }).code === '57014';
  }
  return false;
}
