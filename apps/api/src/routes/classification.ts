import type { FastifyInstance } from 'fastify';
import { classifySchema, saveClassificationSchema } from '@catalogos/shared';
import { getDb } from '../db/index.js';
import { requireAuth } from '../lib/context.js';
import { requirePermission } from '../lib/permissions.js';
import { badRequest, notFound } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { refreshProductMetrics } from '../services/ingestion.js';
import {
  ETIM_CLASSES,
  ETIM_DATASET_META,
  findClass,
  loadProductForClassification,
  mapFeatures,
  searchClasses,
  suggestForProduct,
  upsertSuggestion,
} from '../services/etim/classify.js';
import { mapClassification } from './products.js';

export async function registerClassificationRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/etim/classes', async (request) => {
    const { search } = request.query as { search?: string };
    return {
      meta: ETIM_DATASET_META,
      items: searchClasses(search).map((c) => ({
        code: c.code,
        name: c.name,
        group: c.group,
        features: c.features,
      })),
      total: ETIM_CLASSES.length,
    };
  });

  app.get('/api/etim/classes/:code', async (request) => {
    const { code } = request.params as { code: string };
    const klass = findClass(code);
    if (!klass) throw notFound(`ETIM class ${code} is not in the bundled dataset`);
    return { meta: ETIM_DATASET_META, class: klass };
  });

  app.post('/api/products/:id/classify', async (request, reply) => {
    const auth = requirePermission(request.auth, 'classification:suggest');
    const { id } = request.params as { id: string };
    const input = classifySchema.parse(request.body ?? {});
    const loaded = await loadProductForClassification(auth.organizationId, id);
    if (!loaded) throw notFound('Product not found');

    const { product, attributes } = loaded;
    const attributeMap = new Map(attributes.map((a) => [a.key, a]));

    let klass;
    let confidence;
    let mappings;
    if (input.classCode) {
      klass = findClass(input.classCode);
      if (!klass) throw badRequest(`Unknown ETIM class "${input.classCode}"`);
      const required = klass.features.filter((f) => f.required);
      const covered = required.filter((f) => f.sourceKeys.some((k) => attributeMap.has(k))).length;
      confidence = required.length ? Math.min(0.95, 0.4 + (covered / required.length) * 0.5) : 0.5;
      mappings = mapFeatures(klass, attributeMap);
    } else {
      const suggestion = suggestForProduct({
        name: product.name,
        description: product.description,
        category: product.category,
        brand: product.brand,
        attributes,
      });
      if (!suggestion) {
        return reply.code(422).send({
          error:
            'No ETIM class could be suggested from the current product data. Add a category or technical attributes, or choose a class manually.',
        });
      }
      klass = suggestion.klass;
      confidence = suggestion.confidence;
      mappings = suggestion.attributes;
    }

    await upsertSuggestion({
      organizationId: auth.organizationId,
      productId: id,
      klass,
      confidence,
      attributes: mappings,
    });

    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'classification.suggested',
      entityType: 'classification',
      entityId: id,
      metadata: { classCode: klass.code, confidence },
    });

    const saved = await getDb().then((db) =>
      db.one('select * from classification_mappings where product_id = $1', [id]),
    );
    return mapClassification(saved!);
  });

  app.patch('/api/products/:id/classification', async (request) => {
    const auth = requireAuth(request.auth);
    const { id } = request.params as { id: string };
    const input = saveClassificationSchema.parse(request.body);
    const db = await getDb();
    const product = await db.one('select id from products where id = $1 and organization_id = $2', [
      id,
      auth.organizationId,
    ]);
    if (!product) throw notFound('Product not found');

    const current = await db.one('select * from classification_mappings where product_id = $1', [id]);

    // Suggesting a mapping is review work; approving it, or changing an already
    // approved mapping in any way (including downgrading it), is a publishing
    // capability. This closes the reviewer/internal downgrade-and-rewrite path.
    const targetsApproved = input.status === 'approved';
    const editsApprovedMapping = current?.status === 'approved';
    requirePermission(auth, targetsApproved || editsApprovedMapping ? 'classification:approve' : 'classification:suggest');
    let classCode = input.classCode ?? (current?.class_code as string | undefined);
    let className = input.className ?? (current?.class_name as string | undefined);
    let mappings = input.attributes ?? ((current?.attributes as unknown[]) ?? []);

    if (input.classCode && (!current || input.classCode !== current.class_code)) {
      const klass = findClass(input.classCode);
      if (!klass) throw badRequest(`Unknown ETIM class "${input.classCode}"`);
      className = klass.name;
      if (!input.attributes) {
        const loaded = await loadProductForClassification(auth.organizationId, id);
        mappings = loaded ? mapFeatures(klass, new Map(loaded.attributes.map((a) => [a.key, a]))) : [];
      }
    }

    if (!classCode || !className) throw badRequest('A class code and class name are required');

    const confidence =
      input.status === 'approved'
        ? Math.max(Number(current?.confidence ?? 0), 0.6)
        : Number(current?.confidence ?? 0);

    if (current) {
      await db.query(
        `update classification_mappings
            set class_code = $1, class_name = $2, status = coalesce($3, status),
                attributes = $4::jsonb, confidence = $5, updated_at = now()
          where product_id = $6`,
        [classCode, className, input.status ?? null, JSON.stringify(mappings), confidence, id],
      );
    } else {
      await db.query(
        `insert into classification_mappings
           (organization_id, product_id, scheme, class_code, class_name, confidence, status, attributes)
         values ($1, $2, 'ETIM', $3, $4, $5, $6, $7::jsonb)`,
        [auth.organizationId, id, classCode, className, confidence, input.status ?? 'suggested', JSON.stringify(mappings)],
      );
    }

    await refreshProductMetrics(auth.organizationId, id);
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: input.status === 'approved' ? 'classification.approved' : 'classification.updated',
      entityType: 'classification',
      entityId: id,
      metadata: { classCode, status: input.status ?? 'suggested' },
    });

    const saved = await db.one('select * from classification_mappings where product_id = $1', [id]);
    return mapClassification(saved!);
  });

  app.get('/api/projects/:id/classification-summary', async (request) => {
    const auth = requireAuth(request.auth);
    const { id: projectId } = request.params as { id: string };
    const db = await getDb();
    const total = await db.one<{ n: number }>('select count(*)::int as n from products where project_id = $1 and organization_id = $2', [
      projectId,
      auth.organizationId,
    ]);
    const mapped = await db.one<{ n: number }>(
      `select count(*)::int as n from classification_mappings c
        join products p on p.id = c.product_id
       where p.project_id = $1 and p.organization_id = $2`,
      [projectId, auth.organizationId],
    );
    const approved = await db.one<{ n: number }>(
      `select count(*)::int as n from classification_mappings c
        join products p on p.id = c.product_id
       where p.project_id = $1 and p.organization_id = $2 and c.status = 'approved'`,
      [projectId, auth.organizationId],
    );
    const gaps = await db.query<{ etim_feature: string; n: number }>(
      `select (attr->>'etimLabel') as etim_feature, count(*)::int as n
         from classification_mappings c
         join products p on p.id = c.product_id,
              jsonb_array_elements(c.attributes) attr
        where p.project_id = $1 and p.organization_id = $2 and (attr->>'missing')::text = 'true'
        group by 1 order by n desc limit 15`,
      [projectId, auth.organizationId],
    );
    return {
      meta: ETIM_DATASET_META,
      total: total?.n ?? 0,
      suggested: (mapped?.n ?? 0) - (approved?.n ?? 0),
      approved: approved?.n ?? 0,
      missing: (total?.n ?? 0) - (mapped?.n ?? 0),
      gaps,
    };
  });
}
