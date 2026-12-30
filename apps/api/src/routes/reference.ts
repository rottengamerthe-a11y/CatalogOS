import type { FastifyInstance } from 'fastify';
import { validationRuleSchema } from '@catalogos/shared';
import { getDb } from '../db/index.js';
import { requireAuth } from '../lib/context.js';
import { requirePermission } from '../lib/permissions.js';
import { badRequest, forbidden, notFound } from '../lib/errors.js';
import { ATTRIBUTE_DEFINITIONS, DEFAULT_REQUIRED_ATTRIBUTES } from '@catalogos/shared';
import { ETIM_DATASET_META } from '../services/etim/classify.js';

export async function registerReferenceRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/attribute-dictionary', async () => ({
    attributes: ATTRIBUTE_DEFINITIONS,
    required: DEFAULT_REQUIRED_ATTRIBUTES,
  }));

  app.get('/api/validation-rules', async (request) => {
    const auth = requireAuth(request.auth);
    const db = await getDb();
    const rows = await db.query(
      `select * from validation_rules where organization_id is null or organization_id = $1 order by organization_id nulls first, code`,
      [auth.organizationId],
    );
    return rows.map((r) => ({
      id: r.id,
      code: r.code,
      category: r.category,
      field: r.field,
      severity: r.severity,
      ruleType: r.rule_type,
      config: r.config,
      message: r.message,
      active: r.active,
      isGlobal: r.organization_id == null,
    }));
  });

  app.post('/api/validation-rules', async (request, reply) => {
    const auth = requirePermission(request.auth, 'organization:manage');
    const input = validationRuleSchema.parse(request.body);
    const db = await getDb();
    const row = await db.one(
      `insert into validation_rules (organization_id, code, category, field, severity, rule_type, config, message, active)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
       on conflict (coalesce(organization_id, '00000000-0000-0000-0000-000000000000'::uuid), code)
       do update set severity = excluded.severity, rule_type = excluded.rule_type, config = excluded.config,
                     message = excluded.message, active = excluded.active, field = excluded.field
       returning *`,
      [
        auth.organizationId,
        input.code,
        input.category ?? null,
        input.field ?? null,
        input.severity,
        input.ruleType,
        JSON.stringify(input.config ?? {}),
        input.message,
        input.active ?? true,
      ],
    );
    return reply.code(201).send(row);
  });

  app.patch('/api/validation-rules/:id', async (request) => {
    const auth = requirePermission(request.auth, 'organization:manage');
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { active?: unknown };
    if (body.active !== undefined && typeof body.active !== 'boolean') {
      throw badRequest('active must be a boolean');
    }
    const db = await getDb();
    const rule = await db.one('select id, organization_id from validation_rules where id = $1', [id]);
    if (!rule) throw notFound('Validation rule not found');
    if (rule.organization_id == null) throw forbidden('Global rules are managed by CatalogOS support');
    if (rule.organization_id !== auth.organizationId) throw notFound('Validation rule not found');
    await db.query('update validation_rules set active = coalesce($1, active) where id = $2', [
      body.active ?? null,
      id,
    ]);
    return { ok: true };
  });

  app.get('/api/audit', async (request) => {
    const auth = requirePermission(request.auth, 'organization:manage');
    const { limit } = request.query as { limit?: string };
    const db = await getDb();
    const rows = await db.query(
      `select a.*, u.email as actor_email from audit_logs a left join users u on u.id = a.actor_id
        where a.organization_id = $1 order by a.created_at desc limit $2`,
      [auth.organizationId, Math.min(Number(limit) || 100, 500)],
    );
    return rows.map((r) => ({
      id: r.id,
      organizationId: r.organization_id,
      actorId: r.actor_id,
      actorEmail: r.actor_email,
      action: r.action,
      entityType: r.entity_type,
      entityId: r.entity_id,
      metadata: r.metadata,
      createdAt: new Date(r.created_at as string).toISOString(),
    }));
  });

  app.get('/api/etim/dataset', async () => ETIM_DATASET_META);
}
