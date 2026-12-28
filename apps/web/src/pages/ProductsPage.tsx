import { useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Boxes,
  CheckCheck,
  ChevronRight,
  FileDown,
  FolderTree,
  Search,
  SlidersHorizontal,
  Tag,
  Tags,
  Trash2,
  X,
} from 'lucide-react';
import { NAME_RESOLUTION_STATUSES, type CatalogueProject, type CategoryTreeNode, type Product, type ProductStatus } from '@catalogos/shared';
import { api } from '@/lib/api';
import { cn, formatRelative } from '@/lib/format';
import { getNameResolutionMeta } from '@/lib/identity';
import { toast } from '@/lib/toast';
import type { CategoryTreeResponse, ProductListResponse } from '@/lib/types';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Field,
  Input,
  Modal,
  PageHeader,
  Pagination,
  Select,
  Skeleton,
  StatusPill,
} from '@/components/ui';

const PAGE_SIZE = 25;

type SortKey = 'sku' | 'name' | 'category' | 'status' | 'completeness' | 'updatedAt' | 'openIssues';

interface FlatCategory {
  node: CategoryTreeNode;
  depth: number;
}

function flattenCategories(nodes: CategoryTreeNode[], depth = 0): FlatCategory[] {
  const rows: FlatCategory[] = [];
  for (const node of nodes) {
    rows.push({ node, depth });
    rows.push(...flattenCategories(node.children, depth + 1));
  }
  return rows;
}

export default function ProductsPage() {
  const { projectId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const queryClient = useQueryClient();

  const search = params.get('search') ?? '';
  const status = params.get('status') ?? '';
  const category = params.get('category') ?? '';
  const categoryId = params.get('categoryId') ?? '';
  const productFamily = params.get('productFamily') ?? '';
  const nameResolutionStatus = params.get('nameResolutionStatus') ?? '';
  const issue = params.get('issue') ?? '';
  const classification = params.get('classification') ?? '';
  const evidence = params.get('evidence') ?? '';
  const duplicate = params.get('duplicate') ?? '';
  const sort = (params.get('sort') as SortKey | null) ?? 'updatedAt';
  const direction = params.get('direction') === 'asc' ? 'asc' : 'desc';
  const page = Math.max(1, Number(params.get('page')) || 1);

  const [searchDraft, setSearchDraft] = useState(search);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkValueOpen, setBulkValueOpen] = useState(false);
  const [bulkValue, setBulkValue] = useState('');
  const [bulkCategoryId, setBulkCategoryId] = useState('');
  const [bulkBrandOpen, setBulkBrandOpen] = useState(false);
  const [bulkBrand, setBulkBrand] = useState('');
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);

  const secondaryFilterCount = [
    categoryId,
    productFamily,
    nameResolutionStatus,
    issue,
    classification,
    evidence,
    duplicate,
  ].filter(Boolean).length;

  useEffect(() => setSearchDraft(search), [search]);

  const updateParam = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key !== 'page') next.delete('page');
    setParams(next, { replace: true });
  };

  const updateSearch = (value: string) => {
    const next = new URLSearchParams(params);
    if (value.trim()) next.set('search', value.trim());
    else next.delete('search');
    next.delete('page');
    setParams(next, { replace: true });
  };

  useEffect(() => {
    if (searchDraft === search) return;
    const timer = setTimeout(() => updateSearch(searchDraft), 350);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchDraft]);

  const { data: categoryTree } = useQuery({
    queryKey: ['categories'],
    queryFn: () => api<CategoryTreeResponse>('/api/categories'),
  });
  const categoryOptions = useMemo(() => flattenCategories(categoryTree?.items ?? []), [categoryTree]);

  const query = useMemo(() => {
    const searchParams = new URLSearchParams();
    if (search) searchParams.set('search', search);
    if (status) searchParams.set('status', status);
    if (category) searchParams.set('category', category);
    if (categoryId) searchParams.set('categoryId', categoryId);
    if (productFamily) searchParams.set('productFamily', productFamily);
    if (nameResolutionStatus) searchParams.set('nameResolutionStatus', nameResolutionStatus);
    if (issue) searchParams.set('issue', issue);
    if (classification) searchParams.set('classification', classification);
    if (evidence) searchParams.set('evidence', evidence);
    if (duplicate) searchParams.set('duplicate', duplicate);
    searchParams.set('sort', sort);
    searchParams.set('direction', direction);
    searchParams.set('page', String(page));
    searchParams.set('pageSize', String(PAGE_SIZE));
    return searchParams.toString();
  }, [search, status, category, categoryId, productFamily, nameResolutionStatus, issue, classification, evidence, duplicate, sort, direction, page]);

  const { data: project } = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api<CatalogueProject>(`/api/projects/${projectId}`),
    enabled: Boolean(projectId),
  });

  const { data, isLoading, isFetching } = useQuery({
    queryKey: ['products', projectId, query],
    queryFn: () => api<ProductListResponse>(`/api/projects/${projectId}/products?${query}`),
    enabled: Boolean(projectId),
  });

  const items = data?.items ?? [];
  const filtersActive = Boolean(
    search || status || category || categoryId || productFamily || nameResolutionStatus || issue || classification || evidence || duplicate,
  );
  const allOnPageSelected = items.length > 0 && items.every((item) => selected.has(item.id));

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: ['products', projectId] });
    queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    queryClient.invalidateQueries({ queryKey: ['validation'] });
    queryClient.invalidateQueries({ queryKey: ['classification'] });
    queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    queryClient.invalidateQueries({ queryKey: ['projects'] });
  };

  const bulk = useMutation({
    mutationFn: (input: { action: string; value?: string; categoryId?: string | null }) =>
      api<{ updated: number; skipped: number }>('/api/products/bulk', {
        method: 'POST',
        body: { productIds: [...selected], ...input },
      }),
    onSuccess: (result, input) => {
      toast.success(
        input.action === 'delete' ? `${result.updated} product(s) deleted` : `${result.updated} product(s) updated`,
        result.skipped > 0 ? `${result.skipped} were outside this workspace and were skipped.` : undefined,
      );
      setSelected(new Set());
      setBulkValueOpen(false);
      setBulkValue('');
      setBulkCategoryId('');
      setBulkBrandOpen(false);
      setBulkBrand('');
      setDeleteOpen(false);
      refresh();
    },
    onError: (error: Error) => toast.error('Bulk action failed', error.message),
  });

  const changeSort = (key: SortKey) => {
    const next = new URLSearchParams(params);
    if (sort === key) next.set('direction', direction === 'asc' ? 'desc' : 'asc');
    else {
      next.set('sort', key);
      next.set('direction', key === 'updatedAt' ? 'desc' : 'asc');
    }
    setParams(next, { replace: true });
  };

  const toggleAll = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allOnPageSelected) for (const item of items) next.delete(item.id);
      else for (const item of items) next.add(item.id);
      return next;
    });
  };

  const toggleOne = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const clearFilters = () => {
    setSearchDraft('');
    setParams(new URLSearchParams(), { replace: true });
  };

  const base = `/projects/${projectId}`;

  return (
    <div>
      <PageHeader
        eyebrow={
          <span className="flex items-center gap-1.5">
            <Link to={`/projects/${projectId}`} className="hover:text-accent">
              {project?.name ?? 'Catalog project'}
            </Link>
            <ChevronRight className="h-3 w-3" /> Products
          </span>
        }
        title="Product records"
        actions={
          <>
            <Link to={`${base}/validation`}>
              <Button variant="secondary" icon={<CheckCheck className="h-4 w-4" />}>
                Validation
              </Button>
            </Link>
            <Link to={base}>
              <Button variant="dark" icon={<Boxes className="h-4 w-4" />}>
                Add source files
              </Button>
            </Link>
          </>
        }
        meta={
          <>
            <span className="font-mono text-2xs text-muted">{data?.total ?? 0} products</span>
            {isFetching && <span className="text-2xs text-muted">refreshing…</span>}
            {filtersActive && (
              <button onClick={clearFilters} className="text-2xs font-medium text-accent hover:underline">
                Clear filters
              </button>
            )}
          </>
        }
      />

      <Card>
        <div className="flex flex-wrap items-center gap-2 border-b border-line p-3">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
            <Input
              value={searchDraft}
              onChange={(event) => setSearchDraft(event.target.value)}
              placeholder="Search SKU, name or description…"
              className="h-8 pl-8 text-[13px]"
              aria-label="Search products"
            />
            {searchDraft && (
              <button
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-sm p-0.5 text-muted hover:text-ink"
                onClick={() => {
                  setSearchDraft('');
                  updateSearch('');
                }}
                aria-label="Clear search"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
          <Select value={status} onChange={(event) => updateParam('status', event.target.value)} className="h-8 w-auto text-[13px]" aria-label="Filter by status">
            <option value="">All statuses</option>
            {(['extracted', 'needs_review', 'approved', 'rejected'] as ProductStatus[]).map((value) => (
              <option key={value} value={value}>
                {value.replace('_', ' ')}
              </option>
            ))}
          </Select>
          <Select value={category} onChange={(event) => updateParam('category', event.target.value)} className="h-8 w-auto text-[13px]" aria-label="Filter by category">
            <option value="">All categories</option>
            {(data?.categories ?? []).map((value) => (
              <option key={value} value={value}>
                {value}
              </option>
            ))}
          </Select>
          <div className="relative">
            <Button
              type="button"
              size="sm"
              variant={secondaryFilterCount > 0 ? 'dark' : 'secondary'}
              icon={<SlidersHorizontal className="h-3.5 w-3.5" />}
              onClick={() => setFiltersOpen((prev) => !prev)}
            >
              Filters
              {secondaryFilterCount > 0 && (
                <span className="ml-1 rounded-sm bg-paper/20 px-1.5 py-0.5 font-mono text-[10px] leading-none tabular-nums">
                  {secondaryFilterCount}
                </span>
              )}
            </Button>
            {filtersOpen && (
              <div className="absolute right-0 top-10 z-30 w-[300px] rounded-md border border-line bg-surface p-3 shadow-pop">
                <div className="mb-2.5 flex items-center justify-between border-b border-line pb-2">
                  <span className="text-xs font-semibold text-ink">Additional filters</span>
                  <button
                    type="button"
                    onClick={() => setFiltersOpen(false)}
                    className="rounded-sm p-0.5 text-muted hover:text-ink"
                    aria-label="Close filters"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
                <div className="space-y-2.5">
                  <Select
                    value={categoryId}
                    onChange={(event) => updateParam('categoryId', event.target.value)}
                    className="h-8 w-full text-[13px]"
                    aria-label="Filter by structured category"
                  >
                    <option value="">All taxonomy categories</option>
                    {categoryOptions.map(({ node, depth }) => (
                      <option key={node.id} value={node.id}>
                        {'— '.repeat(depth)}
                        {node.name}
                      </option>
                    ))}
                  </Select>
                  <Select
                    value={productFamily}
                    onChange={(event) => updateParam('productFamily', event.target.value)}
                    className="h-8 w-full text-[13px]"
                    aria-label="Filter by product family"
                  >
                    <option value="">All product families</option>
                    {(data?.productFamilies ?? []).map((value) => (
                      <option key={value} value={value}>
                        {value}
                      </option>
                    ))}
                  </Select>
                  <Select
                    value={nameResolutionStatus}
                    onChange={(event) => updateParam('nameResolutionStatus', event.target.value)}
                    className="h-8 w-full text-[13px]"
                    aria-label="Filter by identity status"
                  >
                    <option value="">All identity states</option>
                    {NAME_RESOLUTION_STATUSES.map((value) => (
                      <option key={value} value={value}>
                        {getNameResolutionMeta(value).label}
                      </option>
                    ))}
                  </Select>
                  <Select value={issue} onChange={(event) => updateParam('issue', event.target.value)} className="h-8 w-full text-[13px]" aria-label="Filter by issues">
                    <option value="">Any issues</option>
                    <option value="critical">Critical only</option>
                    <option value="open">Open issues</option>
                    <option value="missing">Missing required</option>
                  </Select>
                  <Select
                    value={classification}
                    onChange={(event) => updateParam('classification', event.target.value)}
                    className="h-8 w-full text-[13px]"
                    aria-label="Filter by classification"
                  >
                    <option value="">Any classification</option>
                    <option value="missing">Unclassified</option>
                    <option value="suggested">Suggested</option>
                    <option value="approved">Approved</option>
                  </Select>
                  <Select value={evidence} onChange={(event) => updateParam('evidence', event.target.value)} className="h-8 w-full text-[13px]" aria-label="Filter by evidence">
                    <option value="">Any evidence</option>
                    <option value="verified">Verified evidence</option>
                    <option value="unverified">Needs review</option>
                    <option value="conflict">Conflicting values</option>
                    <option value="approved">Approved evidence</option>
                    <option value="rejected">Rejected evidence</option>
                    <option value="missing">Missing required</option>
                  </Select>
                  <Select value={duplicate} onChange={(event) => updateParam('duplicate', event.target.value)} className="h-8 w-full text-[13px]" aria-label="Filter by duplicates">
                    <option value="">Any duplicate state</option>
                    <option value="potential">Possible duplicates</option>
                  </Select>
                </div>
              </div>
            )}
          </div>
        </div>

        {selected.size > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b border-line bg-accent-soft/60 px-3 py-2">
            <span className="font-mono text-2xs text-accent-dark">{selected.size} selected</span>
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              <Button size="sm" variant="secondary" onClick={() => bulk.mutate({ action: 'approve' })} loading={bulk.isPending}>
                Approve
              </Button>
              <Button size="sm" variant="secondary" onClick={() => bulk.mutate({ action: 'reject' })} disabled={bulk.isPending}>
                Reject
              </Button>
              <Button size="sm" variant="secondary" icon={<FolderTree className="h-3.5 w-3.5" />} onClick={() => setBulkValueOpen(true)} disabled={bulk.isPending}>
                Set category
              </Button>
              <Button size="sm" variant="secondary" icon={<Tag className="h-3.5 w-3.5" />} onClick={() => setBulkBrandOpen(true)} disabled={bulk.isPending}>
                Set brand
              </Button>
              <Link to={`${base}/exports?productIds=${[...selected].join(',')}`}>
                <Button size="sm" variant="secondary" icon={<FileDown className="h-3.5 w-3.5" />}>
                  Export selection
                </Button>
              </Link>
              <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
                Clear
              </Button>
              <Button size="sm" variant="ghost" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setDeleteOpen(true)}>
                Delete
              </Button>
            </div>
          </div>
        )}

        {isLoading ? (
          <div className="space-y-2 p-4">
            {Array.from({ length: 8 }).map((_, index) => (
              <Skeleton key={index} className="h-9" />
            ))}
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Boxes className="h-5 w-5" />}
            title={filtersActive ? 'No products match these filters' : 'No products yet'}
            description={
              filtersActive
                ? 'Try a different status, category or search term.'
                : 'Upload a price list or datasheet collection to extract the first product records.'
            }
            action={
              filtersActive ? (
                <Button variant="secondary" onClick={clearFilters}>
                  Clear filters
                </Button>
              ) : (
                <Link to={base}>
                  <Button variant="dark">Add source files</Button>
                </Link>
              )
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1160px] border-collapse text-left">
              <thead>
                <tr className="border-b border-line bg-paper/60">
                  <th className="w-9 px-3 py-2">
                    <input
                      type="checkbox"
                      checked={allOnPageSelected}
                      onChange={toggleAll}
                      aria-label="Select all products on this page"
                      className="h-3.5 w-3.5 rounded-sm border-line-strong"
                    />
                  </th>
                  <SortHeader label="SKU" sortKey="sku" current={sort} direction={direction} onSort={changeSort} />
                  <SortHeader label="Product" sortKey="name" current={sort} direction={direction} onSort={changeSort} />
                  <SortHeader label="Category" sortKey="category" current={sort} direction={direction} onSort={changeSort} />
                  <SortHeader label="Status" sortKey="status" current={sort} direction={direction} onSort={changeSort} />
                  <SortHeader label="Completeness" sortKey="completeness" current={sort} direction={direction} onSort={changeSort} />
                  <SortHeader label="Issues" sortKey="openIssues" current={sort} direction={direction} onSort={changeSort} />
                  <th className="px-3 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-muted">Evidence</th>
                  <th className="px-3 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-muted">Classification</th>
                  <SortHeader label="Updated" sortKey="updatedAt" current={sort} direction={direction} onSort={changeSort} />
                  <th className="w-8 px-3 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {items.map((product) => {
                  const isSelected = selected.has(product.id);
                  return (
                    <tr key={product.id} className={cn('group transition-colors hover:bg-paper/60', isSelected && 'bg-accent-soft/40')}>
                      <td className="px-3 py-2.5">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleOne(product.id)}
                          aria-label={`Select ${product.sku}`}
                          className="h-3.5 w-3.5 rounded-sm border-line-strong"
                        />
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        <Link to={`${base}/products/${product.id}`} className="font-mono text-2xs text-ink-soft hover:text-accent">
                          {product.sku}
                        </Link>
                      </td>
                      <td className="max-w-[280px] px-3 py-2.5">
                        <Link to={`${base}/products/${product.id}`} className="block truncate text-[13px] font-medium text-ink hover:text-accent">
                          {product.name}
                        </Link>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-muted">
                          <Badge tone={getNameResolutionMeta(product.nameResolutionStatus).tone} className="px-1 py-0 text-[10px] leading-3.5">
                            {getNameResolutionMeta(product.nameResolutionStatus).compactLabel}
                          </Badge>
                          {product.productFamily && (
                            <span className="truncate max-w-[140px]" title={`Family: ${product.productFamily}`}>
                              Family: {product.productFamily}
                            </span>
                          )}
                          <span>{product.attributeCount} attributes</span>
                          {product.criticalIssues > 0 && (
                            <>
                              <span>·</span>
                              <span className="text-danger">{product.criticalIssues} critical</span>
                            </>
                          )}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 text-2xs text-muted">{product.category ?? '—'}</td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        <StatusPill status={product.status} />
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex items-center gap-2">
                          <div className="h-1 w-14 overflow-hidden rounded-full bg-ink/[0.07]">
                            <div
                              className={cn('h-full rounded-full', product.completeness >= 80 ? 'bg-signal' : product.completeness >= 50 ? 'bg-accent' : 'bg-danger')}
                              style={{ width: `${product.completeness}%` }}
                            />
                          </div>
                          <span className="font-mono text-[10px] text-ink-soft">{product.completeness}%</span>
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        {product.openIssues === 0 ? (
                          <span className="font-mono text-2xs text-signal">0</span>
                        ) : (
                          <span className={cn('font-mono text-2xs', product.criticalIssues > 0 ? 'text-danger' : 'text-warn')}>
                            {product.openIssues}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex flex-wrap items-center gap-1">
                          {product.evidence.conflict > 0 && <Badge tone="danger">{product.evidence.conflict} conflict</Badge>}
                          {product.evidence.unverified > 0 && <Badge tone="warning">{product.evidence.unverified} review</Badge>}
                          {product.evidence.conflict === 0 && product.evidence.unverified === 0 && product.evidence.verified > 0 && (
                            <Badge tone="info">{product.evidence.verified} verified</Badge>
                          )}
                          {product.evidence.missing > 0 && <Badge tone="warning">{product.evidence.missing} missing</Badge>}
                          {product.evidence.potentialDuplicate && <Badge tone="warning">duplicate?</Badge>}
                          {product.evidence.extractionMethods.includes('ai') && <Badge tone="accent">AI</Badge>}
                        </div>
                      </td>
                      <td className="px-3 py-2.5">
                        {product.classificationCode ? (
                          <span className="flex items-center gap-1.5">
                            <Tags className="h-3 w-3 text-muted" />
                            <span className="font-mono text-2xs text-ink-soft">{product.classificationCode}</span>
                            <Badge tone={product.classificationStatus === 'approved' ? 'success' : 'accent'}>{product.classificationStatus}</Badge>
                          </span>
                        ) : (
                          <span className="text-2xs text-muted">Unclassified</span>
                        )}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[10px] text-muted">{formatRelative(product.updatedAt)}</td>
                      <td className="px-3 py-2.5">
                        <Link to={`${base}/products/${product.id}`} aria-label={`Open ${product.sku}`}>
                          <ChevronRight className="h-3.5 w-3.5 text-line-strong group-hover:text-accent" />
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {items.length > 0 && (
          <Pagination
            page={page}
            pageSize={data?.pageSize ?? PAGE_SIZE}
            total={data?.total ?? 0}
            onPage={(next) => {
              updateParam('page', String(next));
              setSelected(new Set());
            }}
          />
        )}
      </Card>

      <Modal
        open={bulkValueOpen}
        onClose={() => setBulkValueOpen(false)}
        title="Set category for selected products"
        description="Link the selection to a structured taxonomy category. The manufacturer's wording can be kept separately and is never overwritten unless you supply new text."
        footer={
          <>
            <Button variant="ghost" onClick={() => setBulkValueOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="dark"
              disabled={!bulkCategoryId && !bulkValue.trim()}
              loading={bulk.isPending}
              onClick={() =>
                bulk.mutate({
                  action: 'set_category',
                  categoryId: bulkCategoryId || null,
                  value: bulkValue.trim() || undefined,
                })
              }
            >
              Apply to {selected.size} product{selected.size === 1 ? '' : 's'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="Structured category" htmlFor="bulk-category-id" hint="Clear the selection to detach the structured category.">
            <Select id="bulk-category-id" value={bulkCategoryId} onChange={(event) => setBulkCategoryId(event.target.value)}>
              <option value="">No structured category</option>
              {categoryOptions.map(({ node, depth }) => (
                <option key={node.id} value={node.id}>
                  {'— '.repeat(depth)}
                  {node.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Manufacturer category text" htmlFor="bulk-category-text" hint="Optional. Leave empty to use the structured category name.">
            <Input
              id="bulk-category-text"
              value={bulkValue}
              onChange={(event) => setBulkValue(event.target.value)}
              placeholder="e.g. Miniature circuit breakers"
            />
          </Field>
        </div>
      </Modal>

      <Modal
        open={bulkBrandOpen}
        onClose={() => setBulkBrandOpen(false)}
        title="Set brand for selected products"
        description="The brand is a canonical field. The change is recorded in the audit log for every affected product."
        footer={
          <>
            <Button variant="ghost" onClick={() => setBulkBrandOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="dark"
              disabled={!bulkBrand.trim()}
              loading={bulk.isPending}
              onClick={() => bulk.mutate({ action: 'set_brand', value: bulkBrand.trim() })}
            >
              Apply to {selected.size} product{selected.size === 1 ? '' : 's'}
            </Button>
          </>
        }
      >
        <Field label="Brand" required htmlFor="bulk-brand">
          <Input
            id="bulk-brand"
            value={bulkBrand}
            onChange={(event) => setBulkBrand(event.target.value)}
            placeholder="e.g. Schneider Electric"
            autoFocus
          />
        </Field>
      </Modal>

      <ConfirmDialog
        open={deleteOpen}
        onClose={() => setDeleteOpen(false)}
        onConfirm={() => bulk.mutate({ action: 'delete' })}
        title={`Delete ${selected.size} product${selected.size === 1 ? '' : 's'}?`}
        description="Products, attributes, source references and issues are removed. Source files stay in the project."
        confirmLabel="Delete products"
        loading={bulk.isPending}
      />
    </div>
  );
}

function SortHeader({
  label,
  sortKey,
  current,
  direction,
  onSort,
}: {
  label: string;
  sortKey: SortKey;
  current: SortKey;
  direction: 'asc' | 'desc';
  onSort: (key: SortKey) => void;
}) {
  const active = current === sortKey;
  const Icon = !active ? ArrowUpDown : direction === 'asc' ? ArrowUp : ArrowDown;
  return (
    <th className="px-3 py-2">
      <button
        onClick={() => onSort(sortKey)}
        className={cn(
          'flex items-center gap-1 font-mono text-[10px] uppercase tracking-[0.12em] transition-colors',
          active ? 'text-ink' : 'text-muted hover:text-ink-soft',
        )}
      >
        {label}
        <Icon className={cn('h-3 w-3', active ? 'text-accent' : 'text-line-strong')} />
      </button>
    </th>
  );
}
