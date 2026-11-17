import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, ChevronRight, Info, Search, Sparkles, Tags, TriangleAlert } from 'lucide-react';
import type { CatalogueProject, ClassificationMapping } from '@catalogos/shared';
import { api } from '@/lib/api';
import { cn, titleCase } from '@/lib/format';
import { toast } from '@/lib/toast';
import type { ClassificationSummary, EtimClassItem, ProductListResponse } from '@/lib/types';
import {
  Badge,
  Button,
  Callout,
  Card,
  CardHeader,
  EmptyState,
  Input,
  Modal,
  PageHeader,
  Pagination,
  Progress,
  Skeleton,
} from '@/components/ui';

const PAGE_SIZE = 25;

type Filter = 'all' | 'suggested' | 'missing' | 'approved';

export default function ClassificationPage() {
  const { projectId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const queryClient = useQueryClient();
  const [pickerFor, setPickerFor] = useState<string | null>(null);
  const [classSearch, setClassSearch] = useState('');

  const filter = (params.get('classification') as Filter | null) ?? 'all';
  const page = Math.max(1, Number(params.get('page')) || 1);

  const { data: project } = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api<CatalogueProject>(`/api/projects/${projectId}`),
    enabled: Boolean(projectId),
  });

  const { data: summary, isLoading: summaryLoading } = useQuery({
    queryKey: ['classification-summary', projectId],
    queryFn: () => api<ClassificationSummary>(`/api/projects/${projectId}/classification-summary`),
    enabled: Boolean(projectId),
  });

  const queryString = new URLSearchParams({
    classification: filter === 'all' ? 'any' : filter,
    page: String(page),
    pageSize: String(PAGE_SIZE),
    sort: 'name',
    direction: 'asc',
  }).toString();

  const { data: products, isLoading } = useQuery({
    queryKey: ['classification', projectId, queryString],
    queryFn: () => api<ProductListResponse>(`/api/projects/${projectId}/products?${queryString}`),
    enabled: Boolean(projectId),
  });

  const { data: classes } = useQuery({
    queryKey: ['etim-classes', classSearch],
    queryFn: () => api<{ items: EtimClassItem[] }>(`/api/etim/classes?search=${encodeURIComponent(classSearch)}`),
    enabled: Boolean(pickerFor),
  });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['classification', projectId] });
    queryClient.invalidateQueries({ queryKey: ['classification-summary', projectId] });
    queryClient.invalidateQueries({ queryKey: ['products', projectId] });
    queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    queryClient.invalidateQueries({ queryKey: ['product'] });
  };

  const setFilter = (next: Filter) => {
    const search = new URLSearchParams(params);
    if (next === 'all') search.delete('classification');
    else search.set('classification', next);
    search.delete('page');
    setParams(search, { replace: true });
  };

  const batch = useMutation({
    mutationFn: () => api<{ suggested: number; skipped: number; total: number }>(`/api/projects/${projectId}/classify-batch`, { method: 'POST', body: {} }),
    onSuccess: (result) => {
      toast.success(
        `${result.suggested} classification${result.suggested === 1 ? '' : 's'} suggested`,
        result.skipped > 0 ? `${result.skipped} product(s) had no usable signal for a class suggestion.` : 'Review and approve the suggestions below.',
      );
      invalidate();
    },
    onError: (error: Error) => toast.error('Batch classification failed', error.message),
  });

  const classify = useMutation({
    mutationFn: (input: { productId: string; classCode?: string }) =>
      api<ClassificationMapping>(`/api/products/${input.productId}/classify`, { method: 'POST', body: { classCode: input.classCode } }),
    onSuccess: () => {
      toast.success('Classification updated', 'Review mapped features before approving.');
      setPickerFor(null);
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not classify product', error.message),
  });

  const approve = useMutation({
    mutationFn: (productId: string) =>
      api<ClassificationMapping>(`/api/products/${productId}/classification`, { method: 'PATCH', body: { status: 'approved' } }),
    onSuccess: () => {
      toast.success('Classification approved', 'The ETIM mapping is now part of the product record.');
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not approve classification', error.message),
  });

  const base = `/projects/${projectId}`;
  const total = summary?.total ?? 0;
  const approved = summary?.approved ?? 0;
  const suggested = summary?.suggested ?? 0;
  const missing = summary?.missing ?? 0;
  const coverage = total > 0 ? Math.round((approved / total) * 100) : 0;

  return (
    <div>
      <PageHeader
        eyebrow={
          <span className="flex items-center gap-1.5">
            <Link to={base} className="hover:text-accent">
              {project?.name ?? 'Catalogue project'}
            </Link>
            <ChevronRight className="h-3 w-3" /> Classification
          </span>
        }
        title="ETIM classification"
        description="Class suggestions come from product names, categories and extracted attributes. Missing features are reported as gaps and never filled with guessed values."
        actions={
          <>
            <Button variant="secondary" onClick={() => batch.mutate()} loading={batch.isPending} icon={<Sparkles className="h-4 w-4" />}>
              Suggest for all
            </Button>
            <Link to={`${base}/products`}>
              <Button variant="dark">Open products</Button>
            </Link>
          </>
        }
        meta={
          <span className="flex items-center gap-2">
            <Badge tone="neutral">ETIM {summary?.meta.version ?? 'sample'}</Badge>
            <span className="font-mono text-2xs text-muted">{coverage}% approved coverage</span>
          </span>
        }
      />

      {summary && !summary.meta.licensed && (
        <Callout tone="warning" title="Development ETIM sample" className="mb-3">
          This dataset contains a small demo subset and is not a licensed ETIM release. Production workspaces must load a licensed ETIM classification
          dataset before publishing classified data.
        </Callout>
      )}

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {[
          { label: 'Products', value: total, detail: 'in this project', tone: 'text-ink' },
          { label: 'Approved', value: approved, detail: 'ready for export', tone: 'text-signal' },
          { label: 'Suggested', value: suggested, detail: 'waiting for review', tone: 'text-accent' },
          { label: 'Unclassified', value: missing, detail: 'no mapping yet', tone: missing > 0 ? 'text-warn' : 'text-ink' },
        ].map((tile) => (
          <Card key={tile.label} className="p-4">
            <div className="label-mono">{tile.label}</div>
            <div className={cn('mt-2 font-mono text-2xl leading-none', tile.tone)}>{summaryLoading ? '—' : tile.value}</div>
            <div className="mt-1.5 text-2xs text-muted">{tile.detail}</div>
          </Card>
        ))}
      </div>

      <div className="mt-3 grid gap-3 lg:grid-cols-[1.6fr_1fr]">
        <Card>
          <CardHeader
            monoLabel="Coverage"
            title="Classification readiness"
            description="Approved mappings count towards export readiness. Suggested mappings require a human decision."
          />
          <div className="px-4 py-5">
            <div className="flex items-end justify-between gap-4">
              <div>
                <div className="flex items-baseline gap-1">
                  <span className="text-[42px] font-semibold leading-none tracking-[-0.04em]">{coverage}</span>
                  <span className="font-mono text-sm text-muted">%</span>
                </div>
                <div className="mt-1.5 text-2xs text-muted">
                  {approved} of {total} products approved
                </div>
              </div>
              <div className="flex gap-4 text-right">
                <div>
                  <div className="label-mono">Suggested</div>
                  <div className="font-mono text-sm text-accent">{suggested}</div>
                </div>
                <div>
                  <div className="label-mono">Missing</div>
                  <div className="font-mono text-sm text-warn">{missing}</div>
                </div>
              </div>
            </div>
            <Progress value={coverage} tone={coverage >= 80 ? 'success' : 'accent'} className="mt-4" />
          </div>
        </Card>

        <Card>
          <CardHeader monoLabel="Gap analysis" title="Most frequent missing ETIM features" />
          {(summary?.gaps ?? []).length === 0 ? (
            <EmptyState icon={<CheckCircle2 className="h-5 w-5" />} title="No feature gaps" description="Every suggested class has values for its required features." />
          ) : (
            <ul className="divide-y divide-line">
              {summary!.gaps.slice(0, 6).map((gap) => (
                <li key={gap.etim_feature} className="flex items-center justify-between gap-3 px-4 py-2.5">
                  <span className="min-w-0 truncate text-[13px] text-ink-soft">{gap.etim_feature}</span>
                  <span className="shrink-0 font-mono text-2xs text-warn">{gap.n} products</span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <Card className="mt-3">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line p-3">
          <div className="flex flex-wrap gap-1">
            {(
              [
                { value: 'all', label: 'All products' },
                { value: 'suggested', label: `Suggested (${suggested})` },
                { value: 'missing', label: `Unclassified (${missing})` },
                { value: 'approved', label: `Approved (${approved})` },
              ] as { value: Filter; label: string }[]
            ).map((tab) => (
              <button
                key={tab.value}
                onClick={() => setFilter(tab.value)}
                className={cn(
                  'rounded-sm border px-2.5 py-1.5 text-2xs font-medium transition-colors',
                  filter === tab.value ? 'border-ink bg-ink text-paper' : 'border-line text-muted hover:border-ink/30 hover:text-ink',
                )}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <span className="font-mono text-2xs text-muted">{products?.total ?? 0} matching</span>
        </div>

        {isLoading ? (
          <div className="space-y-2 p-4">
            {Array.from({ length: 6 }).map((_, index) => (
              <Skeleton key={index} className="h-10" />
            ))}
          </div>
        ) : (products?.items ?? []).length === 0 ? (
          <EmptyState
            icon={<Tags className="h-5 w-5" />}
            title="No products in this view"
            description={
              filter === 'all'
                ? 'Upload product data first, then run classification.'
                : 'Switch to another tab or classify the remaining products.'
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] border-collapse text-left">
              <thead>
                <tr className="border-b border-line bg-paper/60">
                  {['Product', 'Category', 'ETIM class', 'Status', 'Actions'].map((heading) => (
                    <th key={heading} className="px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-muted">
                      {heading}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {products!.items.map((product) => {
                  const approvedMapping = product.classificationStatus === 'approved';
                  return (
                    <tr key={product.id} className="group hover:bg-paper/50">
                      <td className="px-4 py-2.5">
                        <Link to={`${base}/products/${product.id}`} className="block max-w-[320px] truncate text-[13px] font-medium text-ink hover:text-accent">
                          {product.name}
                        </Link>
                        <div className="font-mono text-[10px] text-muted">{product.sku}</div>
                      </td>
                      <td className="px-4 py-2.5 text-2xs text-muted">{product.category ?? '—'}</td>
                      <td className="px-4 py-2.5">
                        {product.classificationCode ? (
                          <div>
                            <span className="font-mono text-2xs text-ink">{product.classificationCode}</span>
                          </div>
                        ) : (
                          <span className="text-2xs text-muted">No class</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5">
                        {product.classificationStatus ? (
                          <Badge tone={product.classificationStatus === 'approved' ? 'success' : 'accent'}>{product.classificationStatus}</Badge>
                        ) : (
                          <Badge tone="warning">unclassified</Badge>
                        )}
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="flex items-center justify-end gap-1">
                          {!product.classificationCode && (
                            <Button
                              size="sm"
                              variant="secondary"
                              loading={classify.isPending && classify.variables?.productId === product.id && !classify.variables?.classCode}
                              onClick={() => classify.mutate({ productId: product.id })}
                            >
                              Suggest
                            </Button>
                          )}
                          {product.classificationCode && product.classificationStatus !== 'approved' && (
                            <Button
                              size="sm"
                              variant="dark"
                              loading={approve.isPending && approve.variables === product.id}
                              onClick={() => approve.mutate(product.id)}
                            >
                              Approve
                            </Button>
                          )}
                          <Button size="sm" variant="ghost" onClick={() => setPickerFor(product.id)}>
                            {product.classificationCode ? 'Change' : 'Choose'}
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {(products?.items ?? []).length > 0 && (
          <Pagination
            page={page}
            pageSize={products?.pageSize ?? PAGE_SIZE}
            total={products?.total ?? 0}
            onPage={(next) => {
              const search = new URLSearchParams(params);
              search.set('page', String(next));
              setParams(search, { replace: true });
            }}
          />
        )}
      </Card>

      <div className="mt-3 flex items-start gap-2 rounded-md border border-dashed border-line-strong bg-surface/60 px-4 py-3 text-2xs leading-5 text-muted">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-info" />
        <span>
          Classes and features follow the ETIM classification model. The bundled sample is clearly marked as unlicensed development data; swapping in a licensed
          release only requires replacing the dataset used by the classification service.
        </span>
      </div>

      <Modal
        open={Boolean(pickerFor)}
        onClose={() => {
          setPickerFor(null);
          setClassSearch('');
        }}
        title="Choose an ETIM class"
        description="The selected class is mapped against extracted attributes. Features without a source value stay flagged as missing."
        width="lg"
        footer={
          <Button
            variant="ghost"
            onClick={() => {
              setPickerFor(null);
              setClassSearch('');
            }}
          >
            Cancel
          </Button>
        }
      >
        <div className="space-y-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
            <Input
              value={classSearch}
              onChange={(event) => setClassSearch(event.target.value)}
              placeholder="Search by code, name or group…"
              className="pl-8"
              aria-label="Search ETIM classes"
              autoFocus
            />
          </div>
          <div className="max-h-[340px] divide-y divide-line overflow-y-auto rounded-sm border border-line">
            {(classes?.items ?? []).map((klass) => (
              <button
                key={klass.code}
                className="flex w-full items-start justify-between gap-3 px-3 py-2.5 text-left hover:bg-paper"
                onClick={() => pickerFor && classify.mutate({ productId: pickerFor, classCode: klass.code })}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-2xs text-accent">{klass.code}</span>
                    <span className="truncate text-[13px] text-ink">{klass.name}</span>
                  </div>
                  <div className="mt-0.5 text-[10px] text-muted">
                    {titleCase(klass.group)} · {klass.features.length} features · {klass.features.filter((feature) => feature.required).length} required
                  </div>
                </div>
                <ChevronRight className="mt-1 h-3.5 w-3.5 shrink-0 text-line-strong" />
              </button>
            ))}
            {(classes?.items ?? []).length === 0 && (
              <div className="flex items-center justify-center gap-2 px-3 py-10 text-2xs text-muted">
                <TriangleAlert className="h-3.5 w-3.5" /> No classes match this search.
              </div>
            )}
          </div>
        </div>
      </Modal>
    </div>
  );
}
