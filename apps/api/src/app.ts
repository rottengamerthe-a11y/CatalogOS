import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { ZodError } from 'zod';
import { env } from './env.js';
import { getDb, migrate } from './db/index.js';
import { HttpError, isRetryableTransactionError } from './lib/errors.js';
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
import { startWorker } from './services/worker.js';

/**
 * Endpoints that must remain reachable without a valid bearer token. Everything else
 * requires an authenticated, currently-active organization membership.
 */
const PUBLIC_PATHS = new Set([
  '/api/health',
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

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger:
      env.nodeEnv === 'test'
        ? false
        : {
            level: env.nodeEnv === 'development' ? 'warn' : 'info',
            transport: undefined,
          },
    bodyLimit: Math.round(env.maxUploadMb * 1024 * 1024) + 1024 * 256,
    trustProxy: true,
  });

  await app.register(cors, { origin: env.webOrigin, credentials: true });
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

  app.decorateRequest('auth', undefined);

  /**
   * Authenticated requests are validated against the database on every call:
   *   - the membership must still exist (fail closed after removal),
   *   - the current role and internal flag override whatever the token claims,
   *   - the token's session version must match users.session_version.
   */
  app.addHook('onRequest', async (request, reply) => {
    if (request.method === 'OPTIONS') return;
    const path = pathOf(request.url);
    const publicPath = isPublicPath(path);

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
    const status = (error as { statusCode?: number }).statusCode;
    if (status === 413) {
      return reply.code(413).send({ error: `File exceeds the ${env.maxUploadMb} MB upload limit` });
    }
    if (status && status < 500) {
      return reply.code(status).send({ error: (error as Error).message });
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

  app.addHook('preHandler', async (request) => {
    if (request.method === 'OPTIONS') return;
    if (isPublicPath(pathOf(request.url))) return;
    requireAuth(request.auth);
  });

  const db = await getDb();
  await migrate(db, (m) => app.log.info(m));

  return app;
}

export async function start(): Promise<void> {
  const app = await buildApp();
  startWorker(app);
  await app.listen({ port: env.port, host: '0.0.0.0' });
  app.log.warn(`CatalogOS API ready on http://localhost:${env.port}`);
}
