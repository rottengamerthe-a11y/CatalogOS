import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { ZodError } from 'zod';
import { env } from './env.js';
import { getDb, migrate } from './db/index.js';
import { HttpError } from './lib/errors.js';
import { claimsFromPayload, verifyToken } from './lib/auth.js';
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

  app.addHook('onRequest', async (request, reply) => {
    if (request.url.startsWith('/api/health')) return;
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) return;
    try {
      const payload = await verifyToken(header.slice(7));
      const claims = claimsFromPayload(payload);
      if (claims.organizationId) {
        const db = await getDb();
        const member = await db.one<{ role: string; email: string; is_internal: boolean }>(
          `select m.role, u.email, u.is_internal
             from organization_members m join users u on u.id = m.user_id
            where m.organization_id = $1 and m.user_id = $2`,
          [claims.organizationId, claims.userId],
        );
        if (member) {
          claims.role = member.role;
          claims.email = member.email;
          claims.isInternal = member.is_internal;
        }
      }
      request.auth = claims;
    } catch (err) {
      if (err instanceof HttpError) return reply.code(err.statusCode).send({ error: err.message });
    }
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
    if (request.url.startsWith('/api/health')) return;
    if (request.url.startsWith('/api/auth/')) return;
    if (request.url.startsWith('/api/files/raw')) return;
    if (request.auth) requireAuth(request.auth);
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
