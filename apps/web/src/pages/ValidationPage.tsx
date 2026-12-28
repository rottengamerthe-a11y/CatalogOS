import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  CircleSlash,
  Search,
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
  Select,
  SeverityBadge,
  Skeleton,
  StatBar,
} from '@/components/ui';

const PAGE_SIZE = 30;

export default function ValidationPage() {
  const { projectId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const queryClient = useQueryClient();
  const [searchDraft, setSearchDraft] = useState(params.get('search') ?? '');
  const [active, setActive] = useState<QueueIssue | null>(null);
  const [showAllQuality, setShowAllQuality] = useState(false);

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
        { label: 'Avg completeness', value: `${quality.averageCompleteness}%`, numeric: quality.averageCompleteness, alert: false },
        { label: 'Complete', value: quality.completeProducts, numeric: quality.completeProducts, alert: false },
        { label: 'Missing required', value: quality.missingRequiredProducts, numeric: quality.missingRequiredProducts, alert: true },
        { label: 'Missing IDs', value: quality.missingIdentifierProducts, numeric: quality.missingIdentifierProducts, alert: true },
        { label: 'Duplicates', value: quality.duplicateIdentifierProducts, numeric: quality.duplicateIdentifierProducts, alert: true },
        { label: 'Conflicts', value: quality.conflictingSpecProducts, numeric: quality.conflictingSpecProducts, alert: true },
        { label: 'Unverified attrs', value: quality.unverifiedAttributeProducts, numeric: quality.unverifiedAttributeProducts, alert: true },
        { label: 'Awaiting evidence', value: quality.awaitingEvidenceReviewProducts, numeric: quality.awaitingEvidenceReviewProducts, alert: true },
        { label: 'Short descriptions', value: quality.shortDescriptionProducts, numeric: quality.shortDescriptionProducts, alert: false },
        { label: 'Uncategorized', value: quality.uncategorizedProducts, numeric: quality.uncategorizedProducts, alert: false },
      ]
    : [];

  const visibleQualityStats = showAllQuality
    ? qualityStats
    : qualityStats.filter((s) => s.numeric > 0 || s.label === 'Avg completeness');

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
              {project?.name ?? 'Catalog project'}
            </Link>
            <ChevronRight className="h-3 w-3" /> Validation
          </span>
        }
        title="Validation queue"
        description="Resolve data conflicts, duplicates, and missing required attributes."
        actions={
          <Link to={`${base}/products`}>
            <Button variant="dark" icon={<ArrowRight className="h-4 w-4" />}>
              Open products
            </Button>
          </Link>
        }
      />

      <StatBar
        className="mb-3"
        items={[
          { label: 'Critical', value: counts.critical, sublabel: 'Block export', tone: counts.critical > 0 ? 'danger' : 'default' },
          { label: 'Warnings', value: counts.warning, sublabel: 'Review before export', tone: counts.warning > 0 ? 'warning' : 'default' },
          { label: 'Informational', value: counts.info, sublabel: 'Formatting notices' },
          { label: 'Active rules', value: rules.length, sublabel: `${counts.total} open findings` },
        ]}
      />

      {quality && quality.totalProducts > 0 && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-surface px-3 py-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {visibleQualityStats.map((stat) => (
              <span
                key={stat.label}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-sm border px-2 py-0.5 text-xs',
                  stat.alert && stat.numeric > 0
                    ? 'border-danger/20 bg-danger-soft text-danger'
                    : 'border-line bg-paper/60 text-ink-soft',
                )}
              >
                <span className="text-muted">{stat.label}</span>
                <span className="font-mono font-medium tabular-nums">{stat.value}</span>
              </span>
            ))}
            {quality.issuesByRule.map((rule) => (
              <button
                key={rule.ruleCode}
                onClick={() => updateParam('ruleCode', rule.ruleCode)}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-sm border px-2 py-0.5 font-mono text-[11px] hover:border-ink/30',
                  rule.severity === 'critical'
                    ? 'border-danger/20 bg-danger-soft text-danger'
                    : rule.severity === 'warning'
                      ? 'border-warn/25 bg-warn-soft text-warn'
                      : 'border-line bg-paper/60 text-ink-soft',
                )}
              >
                {rule.ruleCode}
                <span className="opacity-70 tabular-nums">{rule.count}</span>
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setShowAllQuality((prev) => !prev)}
            className="text-xs font-medium text-muted hover:text-ink"
          >
            {showAllQuality ? 'Hide zeros' : 'Show all metrics'}
          </button>
        </div>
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
