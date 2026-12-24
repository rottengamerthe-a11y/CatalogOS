import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  CircleSlash,
  Gauge,
  Info,
  Search,
  ShieldAlert,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { CatalogueProject, Severity } from '@catalogos/shared';
import { api } from '@/lib/api';
import { cn, formatRelative } from '@/lib/format';
import { toast } from '@/lib/toast';
import type { DataQualitySummary, IssuesResponse, QueueIssue, ValidationSummaryResponse } from '@/lib/types';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  Input,
  Modal,
  PageHeader,
  Pagination,
  Progress,
  Select,
  SeverityBadge,
  Skeleton,
} from '@/components/ui';

const PAGE_SIZE = 30;

export default function ValidationPage() {
  const { projectId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const queryClient = useQueryClient();
  const [searchDraft, setSearchDraft] = useState(params.get('search') ?? '');
  const [active, setActive] = useState<QueueIssue | null>(null);

  const severity = params.get('severity') ?? '';
  const status = params.get('status') ?? 'open';
  const ruleCode = params.get('ruleCode') ?? '';
  const search = params.get('search') ?? '';
  const page = Math.max(1, Number(params.get('page')) || 1);

  useEffect(() => setSearchDraft(search), [search]);

  const updateParam = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== 'page') next.delete('page');
    setParams(next, { replace: true });
  };

  useEffect(() => {
    if (searchDraft === search) return;
    const timer = setTimeout(() => updateParam('search', searchDraft.trim()), 350);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchDraft]);

  const { data: project } = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api<CatalogueProject>(`/api/projects/${projectId}`),
    enabled: Boolean(projectId),
  });

  const { data: summary } = useQuery({
    queryKey: ['validation-summary', projectId],
    queryFn: () => api<ValidationSummaryResponse>(`/api/projects/${projectId}/validation-summary`),
    enabled: Boolean(projectId),
  });

  const { data: quality } = useQuery({
    queryKey: ['data-quality', projectId],
    queryFn: () => api<DataQualitySummary>(`/api/projects/${projectId}/data-quality`),
    enabled: Boolean(projectId),
  });

  const queryString = new URLSearchParams({
    status,
    severity,
    ruleCode,
    search,
    page: String(page),
    pageSize: String(PAGE_SIZE),
  }).toString();

  const { data, isLoading } = useQuery({
    queryKey: ['validation', projectId, queryString],
    queryFn: () => api<IssuesResponse>(`/api/projects/${projectId}/issues?${queryString}`),
    enabled: Boolean(projectId),
  });

  const counts = (summary?.issues ?? []).reduce(
    (acc, issue) => {
      acc.total += issue.n;
      if (issue.severity === 'critical') acc.critical += issue.n;
      else if (issue.severity === 'warning') acc.warning += issue.n;
      else acc.info += issue.n;
      return acc;
    },
    { total: 0, critical: 0, warning: 0, info: 0 },
  );

  const qualityStats = quality
    ? [
        { label: 'Average completeness', value: `${quality.averageCompleteness}%`, alert: false },
        { label: 'Fully complete', value: quality.completeProducts, alert: false },
        { label: 'Missing required', value: quality.missingRequiredProducts, alert: true },
        { label: 'Missing identifiers', value: quality.missingIdentifierProducts, alert: true },
        { label: 'Duplicate identifiers', value: quality.duplicateIdentifierProducts, alert: true },
        { label: 'Conflicting specs', value: quality.conflictingSpecProducts, alert: true },
        { label: 'Unverified attributes', value: quality.unverifiedAttributeProducts, alert: true },
        { label: 'Awaiting evidence', value: quality.awaitingEvidenceReviewProducts, alert: true },
        { label: 'Short descriptions', value: quality.shortDescriptionProducts, alert: false },
        { label: 'Uncategorised', value: quality.uncategorizedProducts, alert: false },
      ]
    : [];

  const bucketTotal = quality
    ? quality.buckets.complete + quality.buckets.good + quality.buckets.partial + quality.buckets.weak
    : 0;
  const bucketRows = quality
    ? [
        { label: 'Complete', value: quality.buckets.complete, tone: 'bg-signal' },
        { label: 'Good', value: quality.buckets.good, tone: 'bg-accent' },
        { label: 'Partial', value: quality.buckets.partial, tone: 'bg-warn' },
        { label: 'Weak', value: quality.buckets.weak, tone: 'bg-danger' },
      ]
    : [];

  const resolve = useMutation({
    mutationFn: (input: { id: string; status: 'approved' | 'rejected'; applyCorrection?: boolean }) =>
      api<{ ok: boolean; appliedCorrection: boolean }>(`/api/issues/${input.id}`, {
        method: 'PATCH',
        body: { status: input.status, applyCorrection: input.applyCorrection },
      }),
    onSuccess: (result, input) => {
      toast.success(
        input.status === 'approved' ? 'Issue resolved' : 'Issue dismissed',
        result.appliedCorrection ? 'The suggested correction was written to the product.' : 'The issue was closed without changing product data.',
      );
      setActive(null);
      queryClient.invalidateQueries({ queryKey: ['validation', projectId] });
      queryClient.invalidateQueries({ queryKey: ['validation-summary', projectId] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['products'] });
      queryClient.invalidateQueries({ queryKey: ['product'] });
      queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    },
    onError: (error: Error) => toast.error('Could not resolve issue', error.message),
  });

  const rules = data?.ruleCodes ?? [];
  const base = `/projects/${projectId}`;
  const activeFilters = Boolean(severity || ruleCode || search || status !== 'open');

  return (
    <div>
      <PageHeader
        eyebrow={
          <span className="flex items-center gap-1.5">
            <Link to={base} className="hover:text-accent">
              {project?.name ?? 'Catalogue project'}
            </Link>
            <ChevronRight className="h-3 w-3" /> Validation
          </span>
        }
        title="Validation queue"
        description="Cross-document conflicts, duplicates, missing required fields and unit problems. Approving an issue either applies the suggested correction or closes it as reviewed."
        actions={
          <Link to={`${base}/products`}>
            <Button variant="dark" icon={<ArrowRight className="h-4 w-4" />}>
              Open products
            </Button>
          </Link>
        }
        meta={
          <>
            <Badge tone={counts.critical > 0 ? 'danger' : 'success'} dot>
              {counts.critical} critical
            </Badge>
            <Badge tone={counts.warning > 0 ? 'warning' : 'neutral'} dot>
              {counts.warning} warnings
            </Badge>
            <Badge tone="info" dot>
              {counts.info} informational
            </Badge>
            <span className="font-mono text-2xs text-muted">{counts.total} open issues</span>
          </>
        }
      />

      <div className="mb-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {[
          {
            label: 'Critical',
            value: counts.critical,
            detail: 'Block export until resolved',
            icon: ShieldAlert,
            tone: 'danger' as const,
          },
          {
            label: 'Warnings',
            value: counts.warning,
            detail: 'Review before publishing',
            icon: AlertTriangle,
            tone: 'warning' as const,
          },
          {
            label: 'Informational',
            value: counts.info,
            detail: 'Naming and formatting hints',
            icon: Info,
            tone: 'info' as const,
          },
          {
            label: 'Rules applied',
            value: rules.length,
            detail: 'Active rules with open findings',
            icon: ShieldCheck,
            tone: 'neutral' as const,
          },
        ].map((tile) => (
          <Card key={tile.label} className="flex items-start justify-between gap-3 p-4">
            <div>
              <div className="label-mono">{tile.label}</div>
              <div className="mt-2 font-mono text-2xl leading-none text-ink">{tile.value}</div>
              <div className="mt-1.5 text-2xs text-muted">{tile.detail}</div>
            </div>
            <span
              className={cn(
                'flex h-7 w-7 items-center justify-center rounded-sm border',
                tile.tone === 'danger'
                  ? 'border-danger/20 bg-danger-soft text-danger'
                  : tile.tone === 'warning'
                    ? 'border-warn/25 bg-warn-soft text-warn'
                    : tile.tone === 'info'
                      ? 'border-info/20 bg-info-soft text-info'
                      : 'border-line bg-paper text-muted',
              )}
            >
              <tile.icon className="h-3.5 w-3.5" />
            </span>
          </Card>
        ))}
      </div>

      {quality && quality.totalProducts > 0 && (
        <Card className="mb-3">
          <CardHeader
            monoLabel="Data quality"
            title="Catalogue completeness"
            description="Measured per product from required fields, category-specific attributes, identifiers, source evidence and conflicting claims. Missing values are reported, never invented."
            actions={<Gauge className="h-4 w-4 text-muted" />}
          />
          <div className="grid gap-2 p-4 sm:grid-cols-2 lg:grid-cols-5">
            {qualityStats.map((stat) => (
              <div key={stat.label} className="rounded-sm border border-line bg-paper/40 px-3 py-2">
                <div className="label-mono">{stat.label}</div>
                <div
                  className={cn(
                    'mt-1 font-mono text-lg leading-none',
                    stat.alert && Number(stat.value) > 0 ? 'text-danger' : 'text-ink',
                  )}
                >
                  {stat.value}
                </div>
              </div>
            ))}
          </div>

          <div className="border-t border-line px-4 py-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="label-mono">Completeness distribution</span>
              <span className="font-mono text-[10px] text-muted">
                {quality.categorizedProducts} categorised · {quality.uncategorizedProducts} uncategorised
              </span>
            </div>
            <div className="flex h-2 overflow-hidden rounded-full bg-ink/[0.07]">
              {bucketRows.map((bucket) => (
                <div
                  key={bucket.label}
                  className={bucket.tone}
                  style={{ width: `${bucketTotal > 0 ? (bucket.value / bucketTotal) * 100 : 0}%` }}
                  title={`${bucket.label}: ${bucket.value}`}
                />
              ))}
            </div>
            <div className="mt-2 flex flex-wrap gap-3">
              {bucketRows.map((bucket) => (
                <span key={bucket.label} className="flex items-center gap-1.5 font-mono text-[10px] text-muted">
                  <span className={cn('h-1.5 w-1.5 rounded-full', bucket.tone)} />
                  {bucket.label} {bucket.value}
                </span>
              ))}
            </div>
            <Progress value={quality.averageCompleteness} className="mt-3" tone={quality.averageCompleteness >= 80 ? 'success' : 'accent'} />
          </div>

          <div className="grid gap-4 border-t border-line px-4 py-3 sm:grid-cols-2">
            <div>
              <div className="label-mono mb-1.5">Open findings by rule</div>
              <div className="flex flex-wrap gap-1.5">
                {quality.issuesByRule.length === 0 ? (
                  <span className="text-2xs text-muted">No open findings.</span>
                ) : (
                  quality.issuesByRule.map((rule) => (
                    <button
                      key={rule.ruleCode}
                      onClick={() => updateParam('ruleCode', rule.ruleCode)}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-sm border px-2 py-1 font-mono text-[10px] hover:border-ink/30',
                        rule.severity === 'critical'
                          ? 'border-danger/20 bg-danger-soft text-danger'
                          : rule.severity === 'warning'
                            ? 'border-warn/25 bg-warn-soft text-warn'
                            : 'border-line bg-paper/60 text-ink-soft',
                      )}
                    >
                      {rule.ruleCode}
                      <span className="opacity-70">{rule.count}</span>
                    </button>
                  ))
                )}
              </div>
            </div>
            <div>
              <div className="label-mono mb-1.5">Products by category</div>
              {quality.categories.length === 0 ? (
                <span className="text-2xs text-muted">No categories assigned.</span>
              ) : (
                <div className="max-h-[150px] space-y-1 overflow-y-auto">
                  {quality.categories.map((row) => (
                    <div key={row.categoryId ?? row.name} className="flex items-center gap-2 text-2xs">
                      <span className="min-w-0 flex-1 truncate text-ink-soft">{row.name}</span>
                      <span className="font-mono text-muted">{row.products}</span>
                      <span className="w-10 text-right font-mono text-muted">{row.averageCompleteness}%</span>
                      {row.missingRequired > 0 && <Badge tone="warning">{row.missingRequired} missing</Badge>}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </Card>
      )}

      <Card>
        <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
            <Input
              value={searchDraft}
              onChange={(event) => setSearchDraft(event.target.value)}
              placeholder="Search by SKU or product name…"
              className="h-8 pl-8 text-[13px]"
              aria-label="Search issues"
            />
            {searchDraft && (
              <button
                onClick={() => {
                  setSearchDraft('');
                  updateParam('search', '');
                }}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-muted hover:text-ink"
                aria-label="Clear search"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <Select value={severity} onChange={(event) => updateParam('severity', event.target.value)} className="h-8 w-auto text-[13px]" aria-label="Filter severity">
            <option value="">All severities</option>
            {(['critical', 'warning', 'info'] as Severity[]).map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
          <Select value={status} onChange={(event) => updateParam('status', event.target.value)} className="h-8 w-auto text-[13px]" aria-label="Filter status">
            <option value="open">Open only</option>
            <option value="approved">Accepted</option>
            <option value="rejected">Dismissed</option>
            <option value="all">All issues</option>
          </Select>
          <Select value={ruleCode} onChange={(event) => updateParam('ruleCode', event.target.value)} className="h-8 w-auto max-w-[220px] text-[13px]" aria-label="Filter rule">
            <option value="">All rules</option>
            {rules.map((rule) => (
              <option key={rule.rule_code} value={rule.rule_code}>
                {rule.rule_code} ({rule.n})
              </option>
            ))}
          </Select>
          {activeFilters && (
            <Button variant="ghost" size="sm" onClick={() => setParams(new URLSearchParams(), { replace: true })}>
              Reset
            </Button>
          )}
        </div>

        {isLoading ? (
          <div className="space-y-2 p-4">
            {Array.from({ length: 6 }).map((_, index) => (
              <Skeleton key={index} className="h-12" />
            ))}
          </div>
        ) : (data?.items ?? []).length === 0 ? (
          <EmptyState
            icon={<CheckCircle2 className="h-5 w-5" />}
            title={activeFilters ? 'No issues match these filters' : 'Validation queue is clear'}
            description={
              activeFilters
                ? 'Adjust the filters to see other findings.'
                : 'Every extracted product passes the active validation rules. You can export approved products now.'
            }
            action={
              activeFilters ? (
                <Button variant="secondary" onClick={() => setParams(new URLSearchParams(), { replace: true })}>
                  Reset filters
                </Button>
              ) : (
                <Link to={`${base}/exports`}>
                  <Button variant="dark">Prepare an export</Button>
                </Link>
              )
            }
          />
        ) : (
          <ul className="divide-y divide-line">
            {data!.items.map((issue) => (
              <li key={issue.id} className={cn('group px-4 py-3 transition-colors hover:bg-paper/50', issue.status !== 'open' && 'opacity-70')}>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <SeverityBadge severity={issue.severity} />
                      <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted">{issue.ruleCode}</span>
                      {issue.field && <Badge tone="neutral">{issue.field}</Badge>}
                      {issue.status !== 'open' && <Badge tone="neutral">{issue.status}</Badge>}
                    </div>
                    <p className="mt-1.5 text-[13px] leading-5 text-ink">{issue.message}</p>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-2xs text-muted">
                      <Link to={`${base}/products/${issue.productId}`} className="font-medium text-ink-soft hover:text-accent">
                        {issue.sku} · {issue.productName}
                      </Link>
                      <span>·</span>
                      <span>{formatRelative(issue.createdAt)}</span>
                    </div>
                  </div>
                  {issue.status === 'open' ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button size="sm" variant="secondary" onClick={() => setActive(issue)}>
                        Review
                      </Button>
                    </div>
                  ) : (
                    <span className="shrink-0 text-2xs text-muted">closed {formatRelative(issue.resolvedAt)}</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}

        {(data?.items ?? []).length > 0 && (
          <Pagination
            page={page}
            pageSize={data?.pageSize ?? PAGE_SIZE}
            total={data?.total ?? 0}
            onPage={(next) => updateParam('page', String(next))}
          />
        )}
      </Card>

      <Card className="mt-3">
        <CardHeader
          monoLabel="Rules"
          title="What is checked"
          description="Rules are global unless your workspace overrides them. Every finding keeps a link to the product and its source reference."
        />
        <div className="flex flex-wrap gap-1.5 p-4">
          {rules.length === 0 ? (
            <span className="text-2xs text-muted">No findings right now.</span>
          ) : (
            rules.map((rule) => (
              <button
                key={rule.rule_code}
                onClick={() => updateParam('ruleCode', rule.rule_code)}
                className="inline-flex items-center gap-1.5 rounded-sm border border-line bg-paper/60 px-2 py-1 font-mono text-[10px] text-ink-soft hover:border-ink/30"
              >
                {rule.rule_code}
                <span className="text-muted">{rule.n}</span>
              </button>
            ))
          )}
        </div>
      </Card>

      <Modal
        open={Boolean(active)}
        onClose={() => setActive(null)}
        title="Review validation issue"
        description={active ? `${active.sku} · ${active.productName}` : undefined}
        width="lg"
        footer={
          active && (
            <>
              <Button variant="ghost" onClick={() => setActive(null)}>
                Cancel
              </Button>
              <Button
                variant="secondary"
                icon={<CircleSlash className="h-3.5 w-3.5" />}
                onClick={() => resolve.mutate({ id: active.id, status: 'rejected' })}
                loading={resolve.isPending && resolve.variables?.status === 'rejected'}
              >
                Dismiss as reviewed
              </Button>
              <Button
                variant="dark"
                icon={<CheckCircle2 className="h-3.5 w-3.5" />}
                onClick={() => resolve.mutate({ id: active.id, status: 'approved', applyCorrection: Boolean(active.suggestion) })}
                loading={resolve.isPending && resolve.variables?.status === 'approved'}
              >
                {active.suggestion ? 'Apply suggestion & close' : 'Mark resolved'}
              </Button>
            </>
          )
        }
      >
        {active && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <SeverityBadge severity={active.severity} />
              <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted">{active.ruleCode}</span>
              {active.field && <Badge tone="neutral">{active.field}</Badge>}
            </div>
            <p className="text-sm leading-6 text-ink">{active.message}</p>
            {active.suggestion ? (
              <div className="rounded-md border border-signal/20 bg-signal-soft px-3.5 py-3">
                <div className="label-mono text-signal">Suggested correction</div>
                <div className="mt-1 font-mono text-sm text-ink">{active.suggestion}</div>
                <p className="mt-1 text-2xs text-ink-soft">
                  Applying writes this value to the product and records who approved it. Only accept if you can verify it against the source.
                </p>
              </div>
            ) : (
              <p className="rounded-md border border-line bg-paper px-3.5 py-3 text-2xs leading-5 text-muted">
                This issue has no automatic correction. Review the source document, edit the product, then resolve it here.
              </p>
            )}
            <Link to={`${base}/products/${active.productId}`} className="inline-flex items-center gap-1.5 text-2xs font-medium text-accent hover:underline">
              Open the full product record <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>
        )}
      </Modal>
    </div>
  );
}
