import Fastify, { type FastifyInstance } from 'fastify';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { ZodError } from 'zod';
import { env } from './env.js';
import { checkDatabaseReadiness, getDb, migrate, type Db } from './db/index.js';
import { HttpError, isDbUnavailableError, isRetryableTransactionError, isStatementTimeoutError } from './lib/errors.js';
import { claimsFromPayload, verifyToken, type AuthClaims } from './lib/auth.js';
import { requireAuth } from './lib/context.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerOrganizationRoutes } from './routes/organization.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerFileRoutes } from './routes/files.js';
import { registerProductRoutes } from './routes/products.js';
import { registerDashboardRoutes } from './routes/dashboard.js';
import { registerExportRoutes } from './routes/exports.js';
import { registerInternalRoutes } from './routes/internal.js';
import { registerReferenceRoutes } from './routes/reference.js';
import { registerClassificationRoutes } from './routes/classification.js';
import { registerCategoryRoutes } from './routes/categories.js';
import { startWorker, stopWorker } from './services/worker.js';

/**
 * JSON request bodies are bounded well below the upload ceiling. The schemas also cap
 * every user-supplied collection; this limit stops oversized unknown fields and records
 * from allocating memory before validation. Multipart uploads keep the upload ceiling.
 */
const JSON_BODY_LIMIT_BYTES = 5 * 1024 * 1024;
const JSON_BODY_LIMIT_MB = JSON_BODY_LIMIT_BYTES / (1024 * 1024);

/**
 * Endpoints that must remain reachable without a valid bearer token. Everything else
 * requires an authenticated, currently-active organization membership.
 */
const PUBLIC_PATHS = new Set([
  '/api/health',
  '/api/health/ready',
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/accept-invite',
  '/api/files/raw',
]);

function pathOf(url: string): string {
  const index = url.indexOf('?');
  return index === -1 ? url : url.slice(0, index);
}

function isPublicPath(path: string): boolean {
  return PUBLIC_PATHS.has(path);
}

function isApiPath(reqPath: string): boolean {
  return reqPath === '/api' || reqPath.startsWith('/api/');
}

function resolveWebDistDir(override?: string | null): string | null {
  if (override !== undefined) {
    if (!override) return null;
    const resolved = path.resolve(override);
    return existsSync(path.join(resolved, 'index.html')) ? resolved : null;
  }
  if (env.webDistDir) {
    return existsSync(path.join(env.webDistDir, 'index.html')) ? env.webDistDir : null;
  }
  const starts = [process.cwd(), path.dirname(fileURLToPath(import.meta.url))];
  for (const start of starts) {
    let current = path.resolve(start);
    for (let depth = 0; depth < 6; depth += 1) {
      const candidate = path.join(current, 'apps', 'web', 'dist');
      if (existsSync(path.join(candidate, 'index.html'))) return candidate;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return null;
}

export interface BuildAppOptions {
  /** Optional readiness probe override for deterministic outage tests. */
  checkReadiness?: () => Promise<void>;
  /** Optional migration runner override for deterministic startup-failure tests. */
  runMigrations?: (db: Db, log: (msg: string) => void) => Promise<void>;
  /** Optional database loader override for deterministic startup-cleanup tests. */
  loadDb?: () => Promise<Db>;
  /** Optional static web build directory override (set null to disable static serving). */
  webDistDir?: string | null;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      env.nodeEnv === 'test'
        ? false
        : {
            level: env.nodeEnv === 'development' ? 'warn' : 'info',
            transport: undefined,
          },
    bodyLimit: JSON_BODY_LIMIT_BYTES,
    trustProxy: true,
  });

  await app.register(cors, { origin: env.webOrigin, credentials: true });
  await app.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'same-origin' },
    hsts:
      (env.nodeEnv === 'production' || env.nodeEnv === 'staging') && env.webOrigin.startsWith('https://')
        ? { maxAge: 15_552_000, includeSubDomains: true }
        : false,
  });
  await app.register(rateLimit, {
    max: env.rateLimitPerMinute,
    timeWindow: '1 minute',
    allowList: env.nodeEnv === 'test' ? (() => true) : undefined,
    errorResponseBuilder: () => ({ error: 'Too many requests', message: 'Rate limit exceeded. Try again shortly.' }),
  });
  await app.register(multipart, {
    limits: {
      fileSize: Math.round(env.maxUploadMb * 1024 * 1024),
      files: 25,
      fields: 20,
    },
  });

  const webDistDir = resolveWebDistDir(options.webDistDir);
  const hasStaticWeb = webDistDir !== null;

  app.decorateRequest('auth', undefined);

  /**
   * Authenticated requests are validated against the database on every call:
   *   - the membership must still exist (fail closed after removal),
   *   - the current role and internal flag override whatever the token claims,
   *   - the token's session version must match users.session_version.
   */
  app.addHook('onRequest', async (request, reply) => {
    if (request.method === 'OPTIONS') return;
    const reqPath = pathOf(request.url);
    const isStaticRequest =
      hasStaticWeb && (request.method === 'GET' || request.method === 'HEAD') && !isApiPath(reqPath);
    const publicPath = isPublicPath(reqPath) || isStaticRequest;

    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) return;

    let claims: AuthClaims;
    try {
      const payload = await verifyToken(header.slice(7));
      claims = claimsFromPayload(payload);
    } catch {
      if (publicPath) return;
      return reply.code(401).send({ error: 'Invalid or expired session. Please sign in again.' });
    }

    if (!claims.organizationId) {
      if (publicPath) return;
      return reply
        .code(401)
        .send({ error: 'This session is not linked to an organization. Please sign in again.' });
    }

    const db = await getDb();
    const member = await db.one<{
      role: string;
      email: string;
      is_internal: boolean;
      session_version: number;
    }>(
      `select m.role, u.email, u.is_internal, u.session_version
         from organization_members m join users u on u.id = m.user_id
        where m.organization_id = $1 and m.user_id = $2`,
      [claims.organizationId, claims.userId],
    );

    if (!member) {
      if (publicPath) return;
      return reply.code(401).send({ error: 'Your membership in this organization is no longer active.' });
    }

    if (Number(member.session_version) !== claims.sessionVersion) {
      if (publicPath) return;
      return reply.code(401).send({ error: 'Your session has been signed out. Please sign in again.' });
    }

    claims.role = member.role;
    claims.email = member.email;
    claims.isInternal = member.is_internal;
    request.auth = claims;
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.statusCode).send({ error: error.message, details: error.details });
    }
    if (error instanceof ZodError) {
      return reply.code(400).send({
        error: 'Validation failed',
        details: error.flatten(),
      });
    }
    if (isRetryableTransactionError(error)) {
      reply.header('Retry-After', '1');
      return reply.code(503).send({
        error: 'The request conflicted with another change. Please try again.',
      });
    }
    if (isDbUnavailableError(error)) {
      request.log.warn({ err: error }, 'database unavailable');
      reply.header('Retry-After', '1');
      return reply.code(503).send({
        error: 'Database is temporarily unavailable. Please try again shortly.',
      });
    }
    if (isStatementTimeoutError(error)) {
      request.log.warn({ err: error }, 'database query timed out');
      return reply.code(504).send({
        error: 'The database query exceeded the maximum execution time limit.',
      });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 413) {
      const isJson = (request.headers['content-type'] ?? '').includes('application/json');
      return reply.code(413).send({
        error: isJson
          ? `Request body exceeds the ${JSON_BODY_LIMIT_MB} MB limit`
          : `File exceeds the ${env.maxUploadMb} MB upload limit`,
      });
    }
    if (status && status < 500) {
      return reply.code(status).send({
        error: (error as Error).message,
        ...(error instanceof HttpError && error.details !== undefined ? { details: error.details } : {}),
      });
    }
    request.log.error({ err: error }, 'unhandled error');
    return reply.code(500).send({ error: 'Something went wrong. The failure has been logged.' });
  });

  app.get('/api/health', async () => ({
    ok: true,
    service: 'catalogos-api',
    driver: env.databaseUrl ? 'postgres' : 'pglite',
    storage: env.storageDriver,
    aiProvider: env.aiProvider,
  }));

  let inFlightReadiness: Promise<void> | null = null;
  app.get('/api/health/ready', async (request, reply) => {
    if (!inFlightReadiness) {
      const current = (options.checkReadiness ? options.checkReadiness() : checkDatabaseReadiness(2_000)).finally(() => {
        if (inFlightReadiness === current) {
          inFlightReadiness = null;
        }
      });
      inFlightReadiness = current;
    }
    try {
      await inFlightReadiness;
      return {
        ok: true,
        service: 'catalogos-api',
        database: 'ready',
        driver: env.databaseUrl ? 'postgres' : 'pglite',
      };
    } catch (err) {
      request.log.warn({ err }, 'database readiness check failed');
      return reply.code(503).send({
        ok: false,
        service: 'catalogos-api',
        database: 'unavailable',
        error: 'Database is not ready',
      });
    }
  });

  app.get('/api/bootstrap', async (request) => {
    const db = await getDb();
    const claims = request.auth;
    if (!claims) return { migrations: true, user: null };
    const user = await db.one(
      'select id, email, full_name, is_internal from users where id = $1',
      [claims.userId],
    );
    return { migrations: true, user };
  });

  await registerAuthRoutes(app);
  await registerOrganizationRoutes(app);
  await registerProjectRoutes(app);
  await registerFileRoutes(app);
  await registerProductRoutes(app);
  await registerDashboardRoutes(app);
  await registerExportRoutes(app);
  await registerInternalRoutes(app);
  await registerReferenceRoutes(app);
  await registerClassificationRoutes(app);
  await registerCategoryRoutes(app);

  app.addHook('preHandler', async (request) => {
    if (request.method === 'OPTIONS') return;
    const reqPath = pathOf(request.url);
    if (isPublicPath(reqPath)) return;
    if (hasStaticWeb && (request.method === 'GET' || request.method === 'HEAD') && !isApiPath(reqPath)) return;
    requireAuth(request.auth);
  });

  if (hasStaticWeb) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      prefix: '/',
      wildcard: false,
      index: ['index.html'],
      cacheControl: false,
      setHeaders(res, filePath) {
        const rel = path.relative(webDistDir, filePath).replace(/\\/g, '/');
        if (rel === 'index.html') {
          res.setHeader('Cache-Control', 'no-store');
        } else if (rel.startsWith('assets/')) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    });

    app.setNotFoundHandler((request, reply) => {
      const reqPath = pathOf(request.url);
      if (isApiPath(reqPath)) {
        if (!isPublicPath(reqPath) && !request.auth) {
          return reply.code(401).send({ error: 'Authentication required' });
        }
        return reply.code(404).send({
          statusCode: 404,
          error: 'Not Found',
          message: `Route ${request.method}:${reqPath} not found`,
        });
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return reply.code(404).send({
          statusCode: 404,
          error: 'Not Found',
          message: `Route ${request.method}:${reqPath} not found`,
        });
      }
      reply.header('Cache-Control', 'no-store');
      return reply.sendFile('index.html');
    });
  }

  const loadDb = options.loadDb ?? getDb;
  const runMigrations = options.runMigrations ?? migrate;
  const db = await loadDb();
  try {
    await runMigrations(db, (m) => app.log.info(m));
  } catch (err) {
    await db.close().catch((closeErr) => {
      app.log.error({ err: closeErr }, 'failed to close database after migration failure');
    });
    throw err;
  }

  return app;
}

export interface StartServerOptions extends BuildAppOptions {
  port?: number;
  host?: string;
  registerSignalHandlers?: boolean;
  startWorkerFn?: typeof startWorker;
  stopWorkerFn?: typeof stopWorker;
}

export async function start(options: StartServerOptions = {}): Promise<FastifyInstance> {
  const app = await buildApp(options);
  const startWorkerImpl = options.startWorkerFn ?? startWorker;
  const stopWorkerImpl = options.stopWorkerFn ?? stopWorker;
  const loadDb = options.loadDb ?? getDb;

  try {
    startWorkerImpl(app);
    await app.listen({ port: options.port ?? env.port, host: options.host ?? env.host });
    app.log.warn(`CatalogOS API ready on port ${options.port ?? env.port}`);
  } catch (err) {
    await stopWorkerImpl().catch((workerErr) => {
      app.log.error({ err: workerErr }, 'failed to stop worker after startup failure');
    });
    await app.close().catch(() => undefined);
    const db = await loadDb().catch(() => null);
    if (db) {
      await db.close().catch((closeErr) => {
        app.log.error({ err: closeErr }, 'failed to close database after listen failure');
      });
    }
    throw err;
  }

  if (options.registerSignalHandlers !== false) {
    let shutdownStarted = false;
    const shutdown = async (signal: string) => {
      if (shutdownStarted) return;
      shutdownStarted = true;
      app.log.info({ signal }, 'shutting down CatalogOS API');
      try {
        const workerResult = await stopWorkerImpl();
        if (workerResult.timedOut) {
          app.log.warn('worker shutdown timeout exceeded; active job lease left to expire for recovery');
        }
        await app.close();
        const db = await loadDb();
        await db.close();
        process.exit(workerResult.timedOut ? 1 : 0);
      } catch (err) {
        app.log.error({ err }, 'error during graceful shutdown');
        process.exit(1);
      }
    };

    process.once('SIGINT', () => void shutdown('SIGINT'));
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
  }

  return app;
}
