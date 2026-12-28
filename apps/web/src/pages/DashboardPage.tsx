import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ClipboardCheck,
  FileDown,
  FileSpreadsheet,
  PackageSearch,
  Tags,
  Upload,
} from 'lucide-react';
import type { CatalogueProject } from '@catalogos/shared';
import { api } from '@/lib/api';
import { cn, formatRelative, percent } from '@/lib/format';
import type { DashboardResponse } from '@/lib/types';
import { Badge, Button, Card, CardHeader, EmptyState, PageHeader, Progress, Skeleton, StatBar, StatusPill } from '@/components/ui';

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
      <div className="space-y-5">
        <Skeleton className="h-14 w-2/3" />
        <Skeleton className="h-24" />
        <Skeleton className="h-64" />
      </div>
    );
  }

  const critical = data.criticalIssues;
  const unclassified = Math.max(0, data.totalProducts - data.classificationComplete - data.classificationSuggested);
  const needsClassification = Math.max(0, data.totalProducts - data.classificationComplete);

  return (
    <div>
      <PageHeader
        title="Catalog overview"
        description={
          project
            ? `Readiness and review status for ${project.name}.`
            : 'Workspace readiness across all catalog projects.'
        }
        actions={
          <>
            <Link to={`${base}/exports`}>
              <Button variant="secondary" icon={<FileDown className="h-4 w-4" />}>
                Export
              </Button>
            </Link>
            <Link to={`${base}/products`}>
              <Button variant="dark" icon={<Upload className="h-4 w-4" />}>
                Review products
              </Button>
            </Link>
          </>
        }
        meta={
          <Badge tone={data.validationPassRate >= 80 ? 'success' : 'warning'} dot>
            {data.validationPassRate}% validation pass rate
          </Badge>
        }
      />

      {!hasProducts ? (
        <Card>
          <EmptyState
            icon={<FileSpreadsheet className="h-5 w-5" />}
            title="No product data yet"
            description="Create a catalog project and upload an XLSX, CSV, or PDF to extract products with source traceability."
            action={
              <Link to="/projects">
                <Button variant="dark" icon={<ArrowRight className="h-4 w-4" />}>
                  Start a catalog project
                </Button>
              </Link>
            }
          />
        </Card>
      ) : (
        <>
          <StatBar
            items={[
              {
                label: 'Total products',
                value: data.totalProducts,
                sublabel: `${data.processedProducts} with source references`,
                to: `${base}/products`,
              },
              {
                label: 'Awaiting review',
                value: data.awaitingReview,
                sublabel: `${data.approvedProducts} approved · ${data.statusBreakdown.rejected} rejected`,
                to: `${base}/products?status=needs_review`,
                tone: 'accent',
              },
              {
                label: 'Critical issues',
                value: critical,
                sublabel: `${data.missingAttributes} missing required`,
                to: `${base}/validation?severity=critical`,
                tone: critical > 0 ? 'danger' : 'success',
              },
              {
                label: 'Classification',
                value: data.classificationComplete,
                sublabel: `${data.classificationSuggested} suggested · ${unclassified} unclassified`,
                to: `${base}/classification`,
                tone: 'success',
              },
            ]}
          />

          <div className="mt-3 grid gap-3 lg:grid-cols-[1.55fr_1fr]">
            <Card>
              <CardHeader
                title="Data completeness"
                actions={<Link to={`${base}/products`} className="text-xs font-medium text-accent hover:underline">Open product table</Link>}
              />
              <div className="grid gap-5 px-4 py-4 sm:grid-cols-[190px_1fr] sm:items-center">
                <div>
                  <div className="flex items-baseline gap-1">
                    <span className="text-[42px] font-semibold leading-none tracking-[-0.03em] tabular-nums">{data.completeness}</span>
                    <span className="font-mono text-sm text-muted">%</span>
                  </div>
                  <div className="mt-1.5 text-xs text-muted tabular-nums">average across {data.totalProducts} products</div>
                  <Progress value={data.completeness} className="mt-3" />
                  <div className="mt-3 flex items-center gap-1.5 text-xs text-muted tabular-nums">
                    <CheckCircle2 className="h-3.5 w-3.5 text-signal" />
                    {data.validationPassRate}% pass validation
                  </div>
                </div>

                <div className="space-y-3">
                  <div className="flex h-2 w-full overflow-hidden rounded-full bg-ink/[0.06]">
                    {[
                      { key: 'approved', color: 'bg-signal', label: 'Approved' },
                      { key: 'extracted', color: 'bg-info', label: 'Extracted' },
                      { key: 'needs_review', color: 'bg-accent', label: 'Needs review' },
                      { key: 'rejected', color: 'bg-line-strong', label: 'Rejected' },
                    ].map((segment) => {
                      const count = breakdown?.[segment.key as keyof typeof breakdown] ?? 0;
                      const width = percent(count, data.totalProducts);
                      if (!count) return null;
                      return <div key={segment.key} className={cn('h-full', segment.color)} style={{ width: `${width}%` }} title={`${segment.label}: ${count}`} />;
                    })}
                  </div>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-2">
                    {[
                      { key: 'approved', color: 'bg-signal', label: 'Approved' },
                      { key: 'extracted', color: 'bg-info', label: 'Extracted' },
                      { key: 'needs_review', color: 'bg-accent', label: 'Needs review' },
                      { key: 'rejected', color: 'bg-line-strong', label: 'Rejected' },
                    ].map((segment) => (
                      <div key={segment.key} className="flex items-center justify-between border-b border-line/70 pb-1.5 text-xs last:border-0">
                        <span className="flex items-center gap-1.5 text-muted">
                          <span className={cn('h-1.5 w-1.5 rounded-full', segment.color)} />
                          {segment.label}
                        </span>
                        <span className="font-mono text-ink-soft tabular-nums">{breakdown?.[segment.key as keyof typeof breakdown] ?? 0}</span>
                      </div>
                    ))}
                  </div>
                  <div className="flex items-center justify-between border-t border-line pt-2.5 text-xs text-muted">
                    <span>Average extraction confidence</span>
                    <span className="font-mono text-ink-soft tabular-nums">{data.averageConfidence}%</span>
                  </div>
                </div>
              </div>
            </Card>

            <Card>
              <CardHeader title="Attention required" />
              <div className="divide-y divide-line">
                <ActionRow
                  to={`${base}/validation?severity=critical`}
                  icon={<AlertTriangle className="h-4 w-4" />}
                  tone={critical > 0 ? 'danger' : 'success'}
                  title={critical > 0 ? `Resolve ${critical} critical issue${critical === 1 ? '' : 's'}` : 'No critical issues'}
                  detail={critical > 0 ? 'Conflicts, duplicates and missing required fields block export.' : 'All products pass critical validation.'}
                  count={critical}
                />
                <ActionRow
                  to={`${base}/products?status=needs_review`}
                  icon={<ClipboardCheck className="h-4 w-4" />}
                  tone="accent"
                  title={`Review ${data.awaitingReview} extracted product${data.awaitingReview === 1 ? '' : 's'}`}
                  detail="Approve or correct before export."
                  count={data.awaitingReview}
                />
                <ActionRow
                  to={`${base}/classification`}
                  icon={<Tags className="h-4 w-4" />}
                  tone="neutral"
                  title={`Classify ${needsClassification} product${needsClassification === 1 ? '' : 's'}`}
                  detail="Review ETIM mapping suggestions and attribute gaps."
                  count={needsClassification}
                />
                <ActionRow
                  to={`${base}/exports`}
                  icon={<PackageSearch className="h-4 w-4" />}
                  tone="neutral"
                  title="Prepare distributor export"
                  detail="Excel, CSV, or JSON with pre-export validation."
                  count={data.approvedProducts}
                />
              </div>
            </Card>
          </div>

          <div className="mt-3 grid gap-3 lg:grid-cols-2">
            <Card>
              <CardHeader
                title="Recent uploads"
                actions={<Link to={base} className="text-xs font-medium text-accent hover:underline">Manage files</Link>}
              />
              {data.recentUploads.length === 0 ? (
                <EmptyState icon={<Upload className="h-5 w-5" />} title="No uploads yet" description="Upload a spreadsheet or datasheet to start a processing job." />
              ) : (
                <ul className="divide-y divide-line">
                  {data.recentUploads.map((upload) => (
                    <li key={upload.id} className="flex items-center gap-3 px-4 py-2.5">
                      <FileSpreadsheet className="h-4 w-4 shrink-0 text-muted" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-medium text-ink">{upload.label}</div>
                        <div className="truncate text-2xs text-muted">{upload.meta}</div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="font-mono text-[10px] text-muted">{formatRelative(upload.createdAt)}</span>
                        <StatusPill status={upload.status} />
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            <Card>
              <CardHeader
                monoLabel="Publishing"
                title="Recent exports"
                actions={<Link to={`${base}/exports`} className="text-2xs font-medium text-accent hover:underline">Open exports</Link>}
              />
              {data.recentExports.length === 0 ? (
                <EmptyState
                  icon={<FileDown className="h-5 w-5" />}
                  title="No exports yet"
                  description="Approve products, then generate an Excel, CSV or JSON export."
                  action={<Link to={`${base}/exports`}><Button size="sm" variant="secondary">Go to exports</Button></Link>}
                />
              ) : (
                <ul className="divide-y divide-line">
                  {data.recentExports.map((record) => (
                    <li key={record.id} className="flex items-center gap-3 px-4 py-2.5">
                      <FileDown className="h-4 w-4 shrink-0 text-muted" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-medium text-ink">{record.label}</div>
                        <div className="truncate text-2xs text-muted">{record.meta}</div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="font-mono text-[10px] text-muted">{formatRelative(record.createdAt)}</span>
                        <StatusPill status={record.status} />
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-surface px-4 py-2.5">
            <div className="text-xs text-muted">
              Managed onboarding is available for source cleanup, extraction tuning, and export setup.
            </div>
            <Link to="/onboarding" className="text-xs font-medium text-accent hover:underline">
              Request onboarding →
            </Link>
          </div>
        </>
      )}
    </div>
  );
}

function ActionRow({
  to,
  icon,
  title,
  detail,
  tone,
  count,
}: {
  to: string;
  icon: React.ReactNode;
  title: string;
  detail: string;
  tone: 'danger' | 'success' | 'accent' | 'neutral';
  count?: number;
}) {
  return (
    <Link to={to} className="group flex items-center gap-3 px-4 py-3 transition-colors hover:bg-paper/70">
      <span
        className={cn(
          'flex h-8 w-8 shrink-0 items-center justify-center rounded-sm border',
          tone === 'danger'
            ? 'border-danger/20 bg-danger-soft text-danger'
            : tone === 'accent'
              ? 'border-accent/20 bg-accent-soft text-accent-dark'
              : tone === 'success'
                ? 'border-signal/20 bg-signal-soft text-signal'
                : 'border-line bg-paper text-muted',
        )}
      >
        {icon}
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-medium text-ink">{title}</div>
        <div className="truncate text-2xs text-muted">{detail}</div>
      </div>
      {count !== undefined && count > 0 && <span className="font-mono text-2xs text-muted">{count}</span>}
      <ArrowRight className="h-3.5 w-3.5 shrink-0 text-line-strong transition-transform group-hover:translate-x-0.5 group-hover:text-accent" />
    </Link>
  );
}
