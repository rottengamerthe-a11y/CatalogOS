import type { FastifyInstance } from 'fastify';
import { createOnboardingTaskSchema, updateOnboardingTaskSchema } from '@catalogos/shared';
import { getDb } from '../db/index.js';
import { requireAuth } from '../lib/context.js';
import { requirePermission } from '../lib/permissions.js';
import { badRequest, forbidden, notFound } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';

function requireInternal(auth: Parameters<typeof requireAuth>[0]) {
  return requirePermission(auth, 'internal:access');
}

function mapTask(row: Record<string, unknown>) {
  return {
    id: row.id as string,
    organizationId: row.organization_id as string,
    organizationName: (row.organization_name as string) ?? undefined,
    projectId: (row.project_id as string) ?? null,
    projectName: (row.project_name as string) ?? null,
    title: row.title as string,
    description: (row.description as string) ?? null,
    status: row.status as string,
    assigneeId: (row.assignee_id as string) ?? null,
    assigneeEmail: (row.assignee_email as string) ?? null,
    notes: (row.notes as string) ?? null,
    customerApproved: Boolean(row.customer_approved),
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}

const TASK_SELECT = `select t.*, o.name as organization_name, p.name as project_name, u.email as assignee_email
  from onboarding_tasks t
  join organizations o on o.id = t.organization_id
  left join catalogue_projects p on p.id = t.project_id
  left join users u on u.id = t.assignee_id`;

export async function registerInternalRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/internal/overview', async (request) => {
    requireInternal(request.auth);
    const db = await getDb();
    const orgs = await db.query(
      `select o.id, o.name, o.slug, o.plan, o.industry, o.country, o.created_at,
              (select count(*)::int from products p where p.organization_id = o.id) as product_count,
              (select count(*)::int from catalogue_projects c where c.organization_id = o.id and c.status = 'active') as project_count,
              (select count(*)::int from uploaded_files f where f.organization_id = o.id) as file_count,
              (select count(*)::int from validation_issues i where i.organization_id = o.id and i.status = 'open') as open_issues,
              (select count(*)::int from onboarding_tasks t where t.organization_id = o.id and t.status <> 'complete') as open_tasks,
              (select count(*)::int from organization_members m where m.organization_id = o.id) as members,
              (select string_agg(distinct u2.email, ', ') from onboarding_tasks t2
                 left join users u2 on u2.id = t2.assignee_id where t2.organization_id = o.id and t2.status <> 'complete') as specialists
         from organizations o order by o.created_at desc`,
    );
    return orgs.map((o) => ({
      id: o.id,
      name: o.name,
      slug: o.slug,
      plan: o.plan,
      industry: o.industry,
      country: o.country,
      createdAt: new Date(o.created_at as string).toISOString(),
      productCount: Number(o.product_count ?? 0),
      projectCount: Number(o.project_count ?? 0),
      fileCount: Number(o.file_count ?? 0),
      openIssues: Number(o.open_issues ?? 0),
      openTasks: Number(o.open_tasks ?? 0),
      members: Number(o.members ?? 0),
      specialists: (o.specialists as string) ?? null,
    }));
  });

  app.get('/api/internal/customers/:id', async (request) => {
    requireInternal(request.auth);
    const { id } = request.params as { id: string };
    const db = await getDb();
    const org = await db.one('select * from organizations where id = $1', [id]);
    if (!org) throw notFound('Customer not found');
    const members = await db.query(
      `select m.id, m.role, u.email, u.full_name from organization_members m join users u on u.id = m.user_id
        where m.organization_id = $1 order by m.created_at`,
      [id],
    );
    const projects = await db.query(
      `select c.*, (select count(*)::int from products p where p.project_id = c.id) as product_count,
              (select count(*)::int from uploaded_files f where f.project_id = c.id) as file_count
         from catalogue_projects c where c.organization_id = $1 order by c.updated_at desc`,
      [id],
    );
    const files = await db.query(
      `select f.*, j.status as job_status, j.error as job_error from uploaded_files f
         left join lateral (select status, error from ingestion_jobs where file_id = f.id order by created_at desc limit 1) j on true
        where f.organization_id = $1 order by f.created_at desc limit 50`,
      [id],
    );
    const issues = await db.query(
      `select i.severity, i.rule_code, count(*)::int as n from validation_issues i
        where i.organization_id = $1 and i.status = 'open' group by i.severity, i.rule_code order by n desc`,
      [id],
    );
    const tasks = await db.query(`${TASK_SELECT} where t.organization_id = $1 order by t.created_at desc`, [id]);
    const subscription = await db.one('select * from subscriptions where organization_id = $1', [id]);
    const stats = await db.one<{ total: number; approved: number; review: number }>(
      `select count(*)::int as total,
              count(*) filter (where status = 'approved')::int as approved,
              count(*) filter (where status in ('extracted','needs_review'))::int as review
         from products where organization_id = $1`,
      [id],
    );

    return {
      organization: {
        id: org.id,
        name: org.name,
        slug: org.slug,
        industry: org.industry,
        country: org.country,
        plan: org.plan,
        createdAt: new Date(org.created_at as string).toISOString(),
      },
      members: members.map((m) => ({ id: m.id, role: m.role, email: m.email, fullName: m.full_name })),
      projects: projects.map((p) => ({
        id: p.id,
        name: p.name,
        status: p.status,
        productCount: Number(p.product_count ?? 0),
        fileCount: Number(p.file_count ?? 0),
        updatedAt: new Date(p.updated_at as string).toISOString(),
      })),
      files: files.map((f) => ({
        id: f.id,
        fileName: f.file_name,
        status: f.status,
        sizeBytes: Number(f.size_bytes),
        jobStatus: f.job_status,
        jobError: f.job_error,
        createdAt: new Date(f.created_at as string).toISOString(),
      })),
      issueBreakdown: issues,
      tasks: tasks.map(mapTask),
      subscription: subscription
        ? {
            plan: subscription.plan,
            status: subscription.status,
            seats: Number(subscription.seats),
            productLimit: Number(subscription.product_limit),
          }
        : null,
      productStats: {
        total: stats?.total ?? 0,
        approved: stats?.approved ?? 0,
        awaitingReview: stats?.review ?? 0,
      },
    };
  });

  app.get('/api/internal/onboarding', async (request) => {
    requireInternal(request.auth);
    const db = await getDb();
    const rows = await db.query(`${TASK_SELECT} order by
      case t.status when 'blocked' then 0 when 'in_progress' then 1 when 'pending' then 2 else 3 end, t.created_at desc`);
    return rows.map(mapTask);
  });

  app.post('/api/internal/onboarding', async (request, reply) => {
    const auth = requireInternal(request.auth);
    const input = createOnboardingTaskSchema.parse(request.body);
    const db = await getDb();
    const org = await db.one('select id from organizations where id = $1', [input.organizationId]);
    if (!org) throw notFound('Customer not found');
    const row = await db.one(
      `insert into onboarding_tasks (organization_id, project_id, title, description, assignee_id)
       values ($1, $2, $3, $4, $5) returning id`,
      [input.organizationId, input.projectId ?? null, input.title, input.description ?? null, input.assigneeId ?? auth.userId],
    );
    await recordAudit(request, {
      organizationId: input.organizationId,
      actorId: auth.userId,
      action: 'onboarding.task_created',
      entityType: 'onboarding_task',
      entityId: row!.id as string,
      metadata: { title: input.title },
    });
    const created = await db.one(`${TASK_SELECT} where t.id = $1`, [row!.id]);
    return reply.code(201).send(mapTask(created!));
  });

  app.patch('/api/internal/onboarding/:id', async (request) => {
    const auth = requireInternal(request.auth);
    const { id } = request.params as { id: string };
    const input = updateOnboardingTaskSchema.parse(request.body);
    if (input.customerApproved !== undefined) {
      throw forbidden('Only the customer can approve their own technical data.');
    }
    const db = await getDb();
    const task = await db.one<{ id: string; customer_approved: boolean; organization_id: string }>(
      'select id, customer_approved, organization_id from onboarding_tasks where id = $1',
      [id],
    );
    if (!task) throw notFound('Onboarding task not found');
    if (input.status === 'complete' && !task.customer_approved) {
      throw badRequest(
        'The customer must approve the technical data before this onboarding task can be completed.',
      );
    }
    await db.query(
      `update onboarding_tasks set
         status = coalesce($1, status),
         assignee_id = coalesce($2, assignee_id),
         notes = coalesce($3, notes),
         title = coalesce($4, title),
         description = coalesce($5, description)
       where id = $6`,
      [
        input.status ?? null,
        input.assigneeId ?? null,
        input.notes ?? null,
        input.title ?? null,
        input.description ?? null,
        id,
      ],
    );
    await recordAudit(request, {
      organizationId: task.organization_id,
      actorId: auth.userId,
      action: 'onboarding.task_updated',
      entityType: 'onboarding_task',
      entityId: id,
      metadata: input,
    });
    const updated = await db.one(`${TASK_SELECT} where t.id = $1`, [id]);
    return mapTask(updated!);
  });

  app.get('/api/internal/specialists', async (request) => {
    requireInternal(request.auth);
    const db = await getDb();
    const rows = await db.query("select id, email, full_name from users where is_internal = true order by email");
    return rows.map((r) => ({ id: r.id, email: r.email, fullName: r.full_name }));
  });

  // --- Customer-facing onboarding view -------------------------------------
  app.get('/api/onboarding', async (request) => {
    const auth = requireAuth(request.auth);
    const db = await getDb();
    const rows = await db.query(`${TASK_SELECT} where t.organization_id = $1 order by t.created_at desc`, [
      auth.organizationId,
    ]);
    return rows.map(mapTask);
  });

  app.post('/api/onboarding/request', async (request, reply) => {
    const auth = requirePermission(request.auth, 'organization:manage');
    const body = (request.body ?? {}) as { projectId?: string; message?: string };
    const db = await getDb();
    const existing = await db.one(
      "select id from onboarding_tasks where organization_id = $1 and status <> 'complete' limit 1",
      [auth.organizationId],
    );
    if (existing) {
      return reply.code(200).send({ ok: true, existing: true, message: 'A managed onboarding request is already open.' });
    }
    const org = await db.one<{ name: string }>('select name from organizations where id = $1', [auth.organizationId]);
    const specialist = await db.one<{ id: string }>('select id from users where is_internal = true limit 1');
    const row = await db.one(
      `insert into onboarding_tasks (organization_id, project_id, title, description, status, assignee_id)
       values ($1, $2, $3, $4, 'pending', $5) returning id`,
      [
        auth.organizationId,
        body.projectId ?? null,
        `Managed onboarding · ${org?.name ?? 'New customer'}`,
        body.message ?? 'Customer requested managed onboarding support for catalogue preparation.',
        specialist?.id ?? null,
      ],
    );
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'onboarding.requested',
      entityType: 'onboarding_task',
      entityId: row!.id as string,
    });
    return reply.code(201).send({ ok: true, taskId: row!.id });
  });

  app.post('/api/onboarding/:id/approve', async (request) => {
    // Customer sign-off: owner/admin of the customer workspace, never an internal user.
    const auth = requirePermission(request.auth, 'customer:approve');
    const { id } = request.params as { id: string };
    const db = await getDb();
    const task = await db.one('select id from onboarding_tasks where id = $1 and organization_id = $2', [
      id,
      auth.organizationId,
    ]);
    if (!task) throw notFound('Onboarding task not found');
    await db.query('update onboarding_tasks set customer_approved = true where id = $1', [id]);
    await recordAudit(request, {
      organizationId: auth.organizationId,
      actorId: auth.userId,
      action: 'onboarding.customer_approved',
      entityType: 'onboarding_task',
      entityId: id,
    });
    return { ok: true };
  });
}
