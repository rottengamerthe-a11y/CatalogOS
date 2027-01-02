import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowDown,
  ArrowUp,
  Boxes,
  FileDown,
  FolderTree,
  Plus,
  Search,
  SlidersHorizontal,
  Tag,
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
  const navigate = useNavigate();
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
  const [density, setDensity] = useState<'standard' | 'compact'>('standard');

  const secondaryFilterCount = [
    category,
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

  const activeStatusTab = issue === 'open' ? 'has_issues' : status || 'all';
  const selectStatusTab = (tab: string) => {
    const next = new URLSearchParams(params);
    next.delete('page');
    if (tab === 'all') {
      next.delete('status');
      next.delete('issue');
    } else if (tab === 'has_issues') {
      next.delete('status');
      next.set('issue', 'open');
    } else {
      next.delete('issue');
      next.set('status', tab);
    }
    setParams(next, { replace: true });
  };

  return (
    <div>
      <PageHeader
        title="Products"
        meta={
          <span className="text-xs font-medium text-muted tabular-nums">
            {data?.total ?? 0}
            {isFetching ? ' · updating…' : ''}
          </span>
        }
        actions={
          <>
            <Link to={`${base}/exports`}>
              <Button variant="secondary" icon={<FileDown className="h-3.5 w-3.5" />}>
                Export
              </Button>
            </Link>
            <Link to={base}>
              <Button variant="primary" icon={<Plus className="h-3.5 w-3.5" />}>
                Add files
              </Button>
            </Link>
          </>
        }
      />

      <div className="flex h-10 items-center justify-between gap-4 border-b border-line">
        <div className="flex h-full items-center gap-1 overflow-x-auto overflow-y-hidden">
          {[
            { id: 'all', label: 'All' },
            { id: 'needs_review', label: 'Needs review' },
            { id: 'approved', label: 'Approved' },
            { id: 'extracted', label: 'Extracted' },
            { id: 'has_issues', label: 'Has issues' },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => selectStatusTab(tab.id)}
              className={cn(
                'flex h-full items-center whitespace-nowrap border-b-2 px-3 text-[13px] font-medium transition-colors',
                activeStatusTab === tab.id ? 'border-accent text-ink' : 'border-transparent text-muted hover:text-ink',
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>
        {filtersActive && (
          <button onClick={clearFilters} className="shrink-0 text-xs font-medium text-accent hover:underline">
            Clear filters
          </button>
        )}
      </div>

      <div className="-mx-4 border-b border-line bg-surface sm:-mx-6">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2 sm:px-6">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="relative w-full max-w-[320px]">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
              <Input
                value={searchDraft}
                onChange={(event) => setSearchDraft(event.target.value)}
                placeholder="Search SKU, name, or attribute…"
                className="h-8 pl-8 text-[13px]"
                aria-label="Search products"
              />
              {searchDraft && (
                <button
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-muted hover:text-ink"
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

            <div className="relative">
              <Button
                type="button"
                size="sm"
                variant={secondaryFilterCount > 0 ? 'primary' : 'secondary'}
                icon={<SlidersHorizontal className="h-3.5 w-3.5" />}
                onClick={() => setFiltersOpen((prev) => !prev)}
              >
                Filters
                {secondaryFilterCount > 0 && (
                  <span className="ml-1 rounded bg-white/20 px-1.5 py-0.5 text-[11px] leading-none tabular-nums">
                    {secondaryFilterCount}
                  </span>
                )}
              </Button>
              {filtersOpen && (
                <div className="absolute left-0 top-10 z-30 w-[300px] rounded-md border border-line bg-surface p-3 shadow-pop">
                  <div className="mb-2.5 flex items-center justify-between border-b border-line pb-2">
                    <span className="text-xs font-semibold text-ink">Filter products</span>
                    <button
                      type="button"
                      onClick={() => setFiltersOpen(false)}
                      className="rounded p-0.5 text-muted hover:text-ink"
                      aria-label="Close filters"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <div className="space-y-2">
                    <Select value={status} onChange={(event) => updateParam('status', event.target.value)} className="h-8 w-full text-[13px]" aria-label="Filter by status">
                      <option value="">All statuses</option>
                      {(['extracted', 'needs_review', 'approved', 'rejected'] as ProductStatus[]).map((value) => (
                        <option key={value} value={value}>
                          {value.replace('_', ' ')}
                        </option>
                      ))}
                    </Select>
                    <Select value={category} onChange={(event) => updateParam('category', event.target.value)} className="h-8 w-full text-[13px]" aria-label="Filter by category">
                      <option value="">All categories</option>
                      {(data?.categories ?? []).map((value) => (
                        <option key={value} value={value}>
                          {value}
                        </option>
                      ))}
                    </Select>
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

          <div className="flex items-center rounded-md border border-line bg-subtle p-0.5 text-xs">
            <button
              type="button"
              onClick={() => setDensity('standard')}
              className={cn('rounded px-2 py-1 font-medium transition-colors', density === 'standard' ? 'bg-surface text-ink' : 'text-muted hover:text-ink')}
            >
              Standard
            </button>
            <button
              type="button"
              onClick={() => setDensity('compact')}
              className={cn('rounded px-2 py-1 font-medium transition-colors', density === 'compact' ? 'bg-surface text-ink' : 'text-muted hover:text-ink')}
            >
              Compact
            </button>
          </div>
        </div>

        {selected.size > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b border-line bg-accent-soft px-4 py-2 sm:px-6">
            <span className="text-xs font-semibold text-accent-dark tabular-nums">{selected.size} selected</span>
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
                  Export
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
          <div className="space-y-2 p-6">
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
                ? 'Try a different status, category, or search term.'
                : 'Upload a price list or datasheet to extract the first product records.'
            }
            action={
              filtersActive ? (
                <Button variant="secondary" onClick={clearFilters}>
                  Clear filters
                </Button>
              ) : (
                <Link to={base}>
                  <Button variant="primary">Add source files</Button>
                </Link>
              )
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[960px] border-collapse text-left">
              <thead>
                <tr className="h-9 border-b border-line bg-subtle">
                  <th className="w-10 pl-4 pr-2 sm:pl-6">
                    <input
                      type="checkbox"
                      checked={allOnPageSelected}
                      onChange={toggleAll}
                      aria-label="Select all products on this page"
                      className="h-3.5 w-3.5 rounded border-line-strong"
                    />
                  </th>
                  <SortHeader label="SKU" sortKey="sku" current={sort} direction={direction} onSort={changeSort} />
                  <SortHeader label="Product" sortKey="name" current={sort} direction={direction} onSort={changeSort} />
                  <th className="px-3 py-2 text-xs font-medium text-muted">Family</th>
                  <SortHeader label="Category" sortKey="category" current={sort} direction={direction} onSort={changeSort} />
                  <SortHeader label="Status" sortKey="status" current={sort} direction={direction} onSort={changeSort} />
                  <SortHeader label="Completeness" sortKey="completeness" current={sort} direction={direction} onSort={changeSort} align="right" />
                  <SortHeader label="Issues" sortKey="openIssues" current={sort} direction={direction} onSort={changeSort} align="right" className="pr-4 sm:pr-6" />
                </tr>
              </thead>
              <tbody className="divide-y divide-line-subtle">
                {items.map((product) => {
                  const isSelected = selected.has(product.id);
                  const rowHeight = density === 'compact' ? 'h-9' : 'h-11';
                  return (
                    <tr
                      key={product.id}
                      onClick={(event) => {
                        const target = event.target as HTMLElement;
                        if (target.closest('input, a, button')) return;
                        navigate(`${base}/products/${product.id}`);
                      }}
                      className={cn(
                        'group cursor-pointer transition-colors hover:bg-subtle',
                        rowHeight,
                        isSelected && 'bg-accent-soft/60',
                      )}
                    >
                      <td className="pl-4 pr-2 sm:pl-6">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleOne(product.id)}
                          aria-label={`Select ${product.sku}`}
                          className="h-3.5 w-3.5 rounded border-line-strong"
                        />
                      </td>
                      <td className="whitespace-nowrap px-3">
                        <Link to={`${base}/products/${product.id}`} className="font-mono text-[12.5px] text-[#374151] hover:text-accent">
                          {product.sku}
                        </Link>
                      </td>
                      <td className="max-w-[320px] px-3">
                        <Link
                          to={`${base}/products/${product.id}`}
                          title={product.name}
                          className="block truncate text-[13px] font-medium text-ink hover:text-accent"
                        >
                          {product.name}
                        </Link>
                      </td>
                      <td className="max-w-[160px] whitespace-nowrap px-3 text-[13px] text-ink-soft">
                        <span className="block truncate" title={product.productFamily ?? undefined}>
                          {product.productFamily ?? '—'}
                        </span>
                      </td>
                      <td className="max-w-[200px] whitespace-nowrap px-3 text-[13px] text-ink-soft">
                        <span className="block truncate" title={product.categoryPath ?? product.category ?? undefined}>
                          {product.category ?? '—'}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-3">
                        <StatusPill status={product.status} />
                      </td>
                      <td className="whitespace-nowrap px-3 text-right">
                        <div className="inline-flex items-center justify-end gap-2">
                          <span className="text-[13px] font-medium text-ink-soft tabular-nums">{product.completeness}%</span>
                          <div className="h-1 w-12 overflow-hidden rounded-full bg-line">
                            <div
                              className={cn('h-full rounded-full', product.completeness >= 90 ? 'bg-signal' : 'bg-accent')}
                              style={{ width: `${product.completeness}%` }}
                            />
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap pl-3 pr-4 text-right text-[13px] tabular-nums sm:pr-6">
                        {product.openIssues === 0 ? (
                          <span className="text-muted">—</span>
                        ) : (
                          <span className={cn('font-medium', product.criticalIssues > 0 ? 'text-danger' : 'text-warn')}>
                            {product.criticalIssues > 0 ? `${product.criticalIssues} critical` : `${product.openIssues} review`}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {items.length > 0 && (
          <div className="border-t border-line px-2 sm:px-4">
            <Pagination
              page={page}
              pageSize={data?.pageSize ?? PAGE_SIZE}
              total={data?.total ?? 0}
              onPage={(next) => {
                updateParam('page', String(next));
                setSelected(new Set());
              }}
            />
          </div>
        )}
      </div>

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
  align = 'left',
  className,
}: {
  label: string;
  sortKey: SortKey;
  current: SortKey;
  direction: 'asc' | 'desc';
  onSort: (key: SortKey) => void;
  align?: 'left' | 'right';
  className?: string;
}) {
  const active = current === sortKey;
  const Icon = !active ? ArrowUp : direction === 'asc' ? ArrowUp : ArrowDown;
  return (
    <th className={cn('px-3 py-2', align === 'right' && 'text-right', className)}>
      <button
        onClick={() => onSort(sortKey)}
        className={cn(
          'group/sort inline-flex items-center gap-1 text-xs font-medium transition-colors',
          align === 'right' && 'flex-row-reverse',
          active ? 'text-ink' : 'text-muted hover:text-ink',
        )}
      >
        {label}
        <Icon className={cn('h-3 w-3 transition-opacity', active ? 'text-accent opacity-100' : 'text-muted opacity-0 group-hover/sort:opacity-70')} />
      </button>
    </th>
  );
}
