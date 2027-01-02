import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, FileDown, FileSpreadsheet, Upload } from 'lucide-react';
import type { CatalogueProject } from '@catalogos/shared';
import { api } from '@/lib/api';
import { cn, formatRelative, percent } from '@/lib/format';
import type { DashboardResponse } from '@/lib/types';
import { Button, EmptyState, PageHeader, Skeleton, StatBar, StatusPill } from '@/components/ui';

function useActiveProject() {
  const projectId = localStorage.getItem('catalogos.projectId');
  return useQuery({
    queryKey: ['projects'],
    queryFn: () => api<CatalogueProject[]>('/api/projects'),
    select: (projects) => projects.find((p) => p.id === projectId) ?? projects[0] ?? null,
  });
}

export default function DashboardPage() {
  const { data: project } = useActiveProject();
  const { data, isLoading } = useQuery({
    queryKey: ['dashboard', project?.id ?? 'all'],
    queryFn: () => api<DashboardResponse>(`/api/dashboard${project ? `?projectId=${project.id}` : ''}`),
    refetchInterval: 15_000,
  });

  const base = project ? `/projects/${project.id}` : '/projects';
  const hasProducts = (data?.totalProducts ?? 0) > 0;
  const breakdown = data?.statusBreakdown;

  if (isLoading || !data) {
    return (
      <div className="max-w-[1120px] space-y-6">
        <Skeleton className="h-12 w-1/2" />
        <Skeleton className="h-20" />
        <Skeleton className="h-64" />
      </div>
    );
  }

  const critical = data.criticalIssues;
  const needsClassification = Math.max(0, data.totalProducts - data.classificationComplete);

  const attentionRows = [
    critical > 0 && {
      to: `${base}/validation?severity=critical`,
      dot: 'bg-danger',
      label: `${critical} critical validation issue${critical === 1 ? '' : 's'}`,
      cta: 'Review',
    },
    data.awaitingReview > 0 && {
      to: `${base}/products?status=needs_review`,
      dot: 'bg-warn',
      label: `${data.awaitingReview} product${data.awaitingReview === 1 ? '' : 's'} awaiting review`,
      cta: 'Review',
    },
    needsClassification > 0 && {
      to: `${base}/classification`,
      dot: 'bg-accent',
      label: `${needsClassification} product${needsClassification === 1 ? '' : 's'} awaiting ETIM classification`,
      cta: 'Classify',
    },
    data.approvedProducts > 0 && {
      to: `${base}/exports`,
      dot: 'bg-signal',
      label: `${data.approvedProducts} approved product${data.approvedProducts === 1 ? '' : 's'} ready for export`,
      cta: 'Export',
    },
  ].filter(Boolean) as Array<{ to: string; dot: string; label: string; cta: string }>;

  const segments = [
    { key: 'approved', color: 'bg-signal', label: 'Approved', count: breakdown?.approved ?? 0 },
    { key: 'needs_review', color: 'bg-warn', label: 'Needs review', count: breakdown?.needs_review ?? 0 },
    { key: 'extracted', color: 'bg-accent', label: 'Extracted', count: breakdown?.extracted ?? 0 },
    { key: 'rejected', color: 'bg-line-strong', label: 'Rejected', count: breakdown?.rejected ?? 0 },
  ].filter((s) => s.count > 0);

  const activity = [
    ...data.recentUploads.map((item) => ({ ...item, kind: 'Upload' as const })),
    ...data.recentExports.map((item) => ({ ...item, kind: 'Export' as const })),
  ]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 6);

  return (
    <div className="max-w-[1120px]">
      <PageHeader
        title="Overview"
        actions={
          <>
            <Link to={`${base}/exports`}>
              <Button variant="secondary" icon={<FileDown className="h-3.5 w-3.5" />}>
                Export
              </Button>
            </Link>
            <Link to={`${base}/products`}>
              <Button variant="primary" icon={<Upload className="h-3.5 w-3.5" />}>
                Review products
              </Button>
            </Link>
          </>
        }
      />

      {!hasProducts ? (
        <EmptyState
          icon={<FileSpreadsheet className="h-5 w-5" />}
          title="No product data yet"
          description="Create a catalog project and upload an XLSX, CSV, or PDF."
          action={
            <Link to="/projects">
              <Button variant="primary" icon={<ArrowRight className="h-4 w-4" />}>
                Start a catalog project
              </Button>
            </Link>
          }
        />
      ) : (
        <>
          <StatBar
            items={[
              {
                label: 'Total products',
                value: data.totalProducts,
                to: `${base}/products`,
              },
              {
                label: 'Awaiting review',
                value: data.awaitingReview,
                to: `${base}/products?status=needs_review`,
              },
              {
                label: 'Critical issues',
                value: critical,
                dotTone: critical > 0 ? 'danger' : undefined,
                to: `${base}/validation?severity=critical`,
              },
              {
                label: 'ETIM approved',
                value: `${data.classificationComplete} / ${data.totalProducts}`,
                to: `${base}/classification`,
              },
            ]}
          />

          <div className="mt-8 grid gap-10 lg:grid-cols-[1.6fr_1fr]">
            <section>
              <h2 className="mb-2 text-sm font-semibold text-ink">Needs attention</h2>
              {attentionRows.length === 0 ? (
                <div className="border-t border-line py-4 text-[13px] text-muted">
                  All products are validated, classified, and ready for export.
                </div>
              ) : (
                <div className="divide-y divide-line border-t border-line">
                  {attentionRows.slice(0, 4).map((row) => (
                    <Link
                      key={row.to}
                      to={row.to}
                      className="flex h-11 items-center justify-between gap-3 transition-colors hover:bg-subtle/70"
                    >
                      <span className="flex min-w-0 items-center gap-2.5 text-[13px] text-ink">
                        <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', row.dot)} />
                        <span className="truncate">{row.label}</span>
                      </span>
                      <span className="shrink-0 text-xs font-medium text-accent">{row.cta} →</span>
                    </Link>
                  ))}
                </div>
              )}
            </section>

            <section>
              <h2 className="mb-2 text-sm font-semibold text-ink">Readiness</h2>
              <div className="border-t border-line pt-3.5">
                <div className="flex items-baseline gap-2">
                  <span className="text-2xl font-semibold tracking-[-0.02em] text-ink tabular-nums">{data.completeness}%</span>
                  <span className="text-xs text-muted">completeness</span>
                </div>
                <div className="mt-3 flex h-1.5 w-full overflow-hidden rounded-full bg-line-subtle">
                  {segments.map((segment) => (
                    <div
                      key={segment.key}
                      className={cn('h-full', segment.color)}
                      style={{ width: `${percent(segment.count, data.totalProducts)}%` }}
                      title={`${segment.label}: ${segment.count}`}
                    />
                  ))}
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted">
                  {segments.map((segment) => (
                    <span key={segment.key} className="inline-flex items-center gap-1.5">
                      <span className={cn('h-1.5 w-1.5 rounded-full', segment.color)} />
                      <span>{segment.label}</span>
                      <span className="font-medium text-ink tabular-nums">{segment.count}</span>
                    </span>
                  ))}
                </div>
              </div>
            </section>
          </div>

          <section className="mt-8">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-ink">Recent activity</h2>
              <Link to={base} className="text-xs font-medium text-accent hover:underline">
                View all
              </Link>
            </div>
            {activity.length === 0 ? (
              <div className="border-t border-line py-4 text-[13px] text-muted">No recent uploads or exports.</div>
            ) : (
              <div className="divide-y divide-line border-t border-line">
                {activity.map((item) => (
                  <div key={`${item.kind}-${item.id}`} className="flex h-11 items-center justify-between gap-4">
                    <div className="flex min-w-0 items-center gap-3">
                      <span className="truncate text-[13px] font-medium text-ink">{item.label}</span>
                      <span className="shrink-0 rounded border border-line bg-subtle px-1.5 py-0.5 text-[11px] font-medium text-muted">
                        {item.kind}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-4">
                      <span className="text-xs text-muted tabular-nums">{formatRelative(item.createdAt)}</span>
                      <StatusPill status={item.status} />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
