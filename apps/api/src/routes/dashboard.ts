import type { FastifyInstance } from 'fastify';
import { getDb } from '../db/index.js';
import { requireAuth } from '../lib/context.js';

export async function registerDashboardRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/dashboard', async (request) => {
    const auth = requireAuth(request.auth);
    const { projectId } = request.query as { projectId?: string };
    const db = await getDb();
    const scope = projectId ? 'and p.project_id = $2' : '';
    const params: unknown[] = projectId ? [auth.organizationId, projectId] : [auth.organizationId];

    const stats = await db.one<{
      total: number;
      approved: number;
      review: number;
      rejected: number;
      extracted: number;
      processed: number;
      completeness: number | null;
      critical_products: number;
      missing_attributes: number;
      classification_approved: number;
      classification_any: number;
      validation_pass: number;
      avg_confidence: number | null;
    }>(
      `select
         count(*)::int as total,
         count(*) filter (where p.status = 'approved')::int as approved,
         count(*) filter (where p.status in ('extracted', 'needs_review'))::int as review,
         count(*) filter (where p.status = 'rejected')::int as rejected,
         count(*) filter (where p.status = 'extracted')::int as extracted,
         count(*) filter (where exists (select 1 from product_sources s where s.product_id = p.id))::int as processed,
         avg(p.completeness)::float8 as completeness,
         count(*) filter (where exists (
           select 1 from validation_issues i where i.product_id = p.id and i.status = 'open' and i.severity = 'critical'))::int as critical_products,
         count(*) filter (where exists (
           select 1 from validation_issues i where i.product_id = p.id and i.status = 'open' and i.rule_code = 'REQUIRED_FIELD'))::int as missing_attributes,
         count(*) filter (where exists (
           select 1 from classification_mappings c where c.product_id = p.id and c.status = 'approved'))::int as classification_approved,
         count(*) filter (where exists (
           select 1 from classification_mappings c where c.product_id = p.id))::int as classification_any,
         count(*) filter (where not exists (
           select 1 from validation_issues i where i.product_id = p.id and i.status = 'open'))::int as validation_pass,
         avg(p.confidence)::float8 as avg_confidence
       from products p
      where p.organization_id = $1 ${scope}`,
      params,
    );

    const uploads = await db.query(
      `select f.id, f.file_name, f.status, f.size_bytes, f.created_at, pj.name as project_name
         from uploaded_files f join catalogue_projects pj on pj.id = f.project_id
        where f.organization_id = $1 ${projectId ? 'and f.project_id = $2' : ''}
        order by f.created_at desc limit 5`,
      params,
    );

    const exports = await db.query(
      `select e.id, e.format, e.status, e.product_count, e.created_at, pj.name as project_name
         from export_jobs e join catalogue_projects pj on pj.id = e.project_id
        where e.organization_id = $1 ${projectId ? 'and e.project_id = $2' : ''}
        order by e.created_at desc limit 5`,
      params,
    );

    const total = stats?.total ?? 0;
    const pass = stats?.validation_pass ?? 0;
    const classificationApproved = stats?.classification_approved ?? 0;

    return {
      totalProducts: total,
      processedProducts: stats?.processed ?? 0,
      awaitingReview: stats?.review ?? 0,
      criticalIssues: stats?.critical_products ?? 0,
      missingAttributes: stats?.missing_attributes ?? 0,
      classificationComplete: classificationApproved,
      classificationSuggested: (stats?.classification_any ?? 0) - classificationApproved,
      approvedProducts: stats?.approved ?? 0,
      completeness: Math.round(stats?.completeness ?? 0),
      validationPassRate: total > 0 ? Math.round((pass / total) * 100) : 0,
      averageConfidence: Math.round((stats?.avg_confidence ?? 0) * 100),
      statusBreakdown: {
        extracted: stats?.extracted ?? 0,
        needs_review: stats?.review ?? 0,
        approved: stats?.approved ?? 0,
        rejected: stats?.rejected ?? 0,
      },
      recentUploads: uploads.map((u) => ({
        id: u.id as string,
        label: u.file_name as string,
        status: u.status as string,
        meta: `${u.project_name} · ${(Number(u.size_bytes) / 1024).toFixed(0)} KB`,
        createdAt: new Date(u.created_at as string).toISOString(),
      })),
      recentExports: exports.map((e) => ({
        id: e.id as string,
        label: `${String(e.format).toUpperCase()} export · ${e.product_count} products`,
        status: e.status as string,
        meta: e.project_name as string,
        createdAt: new Date(e.created_at as string).toISOString(),
      })),
    };
  });
}
