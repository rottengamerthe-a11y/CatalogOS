import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Check,
  ChevronRight,
  CircleSlash,
  ClipboardCheck,
  ExternalLink,
  FileText,
  FolderTree,
  GitMerge,
  History,
  Layers,
  Link2,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Tags,
  Trash2,
  X,
} from 'lucide-react';
import type {
  CategoryTreeNode,
  ClassificationMapping,
  EvidenceStatus,
  ProductSource,
  ProductStatus,
} from '@catalogos/shared';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { cn, formatDateTime, formatRelative, titleCase } from '@/lib/format';
import { getNameResolutionMeta } from '@/lib/identity';
import { toast } from '@/lib/toast';
import type {
  CategoryTreeResponse,
  DuplicateCandidatesResponse,
  EtimClassItem,
  ProductDetailResponse,
  ProductMergeResult,
} from '@/lib/types';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  EmptyState,
  Field,
  Input,
  Modal,
  Progress,
  Select,
  SeverityBadge,
  Skeleton,
  StatusPill,
  Tabs,
  Textarea,
} from '@/components/ui';

type TabKey = 'attributes' | 'issues' | 'sources' | 'history';

function locatorLabel(locator: Record<string, unknown> | null | undefined): string | null {
  if (!locator) return null;
  const sheet = typeof locator.sheet === 'string' ? locator.sheet : null;
  const cell = typeof locator.cell === 'string' ? locator.cell : null;
  const row = typeof locator.row === 'number' ? locator.row : null;
  const page = typeof locator.page === 'number' ? locator.page : null;
  if (sheet) return cell ? `${sheet} · ${cell}` : row ? `${sheet} · row ${row}` : sheet;
  if (page) return `Page ${page}`;
  if (cell) return cell;
  return null;
}

function evidenceTone(status: EvidenceStatus | string): 'neutral' | 'success' | 'warning' | 'danger' | 'info' {
  switch (status) {
    case 'approved':
      return 'success';
    case 'verified':
      return 'info';
    case 'conflict':
      return 'danger';
    case 'unverified':
      return 'warning';
    case 'rejected':
      return 'neutral';
    default:
      return 'neutral';
  }
}

function evidenceLabel(status: EvidenceStatus | string): string {
  return status === 'unverified' ? 'needs review' : status;
}

function formatConditionEntries(
  conditions?: Record<string, string | null | undefined> | null,
  conditionSignature?: string,
): Array<{ label: string; value: string }> {
  if (conditions) {
    const entries = Object.entries(conditions)
      .filter(([, v]) => typeof v === 'string' && v.trim().length > 0)
      .map(([k, v]) => ({ label: k, value: String(v).trim() }));
    if (entries.length > 0) return entries;
  }
  if (conditionSignature && conditionSignature.trim().length > 0) {
    return conditionSignature
      .split('|')
      .map((part) => {
        const idx = part.indexOf('=');
        return idx > 0
          ? { label: part.slice(0, idx), value: part.slice(idx + 1) }
          : { label: 'condition', value: part };
      })
      .filter((e) => e.value.length > 0);
  }
  return [];
}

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

export default function ProductDetailPage() {
  const { projectId = '', productId = '' } = useParams();
  const queryClient = useQueryClient();
  const { hasRole, isInternal } = useAuth();
  // Internal support can inspect evidence but cannot publish customer data.
  const canReviewClaims = !isInternal && hasRole('owner', 'admin', 'editor');
  const canMerge = !isInternal && hasRole('owner', 'admin', 'editor');
  const [tab, setTab] = useState<TabKey>('attributes');
  const [confirmApprove, setConfirmApprove] = useState(false);
  const [addAttributeOpen, setAddAttributeOpen] = useState(false);
  const [editingAttrId, setEditingAttrId] = useState<string | null>(null);
  const [attributeDraft, setAttributeDraft] = useState({ value: '', unit: '' });
  const [newAttribute, setNewAttribute] = useState({
    key: '',
    value: '',
    unit: '',
    voltage: '',
    poles: '',
    frequency: '',
    configuration: '',
  });
  const [classPickerOpen, setClassPickerOpen] = useState(false);
  const [classSearch, setClassSearch] = useState('');
  const [core, setCore] = useState({ sku: '', name: '', productFamily: '', brand: '', category: '', description: '' });
  const [coreCategoryId, setCoreCategoryId] = useState('');
  const [mergeOpen, setMergeOpen] = useState(false);
  const [mergeSelection, setMergeSelection] = useState<Set<string>>(new Set());

  const { data: product, isLoading } = useQuery({
    queryKey: ['product', productId],
    queryFn: () => api<ProductDetailResponse>(`/api/products/${productId}`),
    enabled: Boolean(productId),
  });

  useEffect(() => {
    if (!product) return;
    setCore({
      sku: product.sku,
      name: product.name,
      productFamily: product.productFamily ?? '',
      brand: product.brand ?? '',
      category: product.category ?? '',
      description: product.description ?? '',
    });
    setCoreCategoryId(product.categoryId ?? '');
  }, [product?.id, product?.updatedAt]);

  const { data: categoryTree } = useQuery({
    queryKey: ['categories'],
    queryFn: () => api<CategoryTreeResponse>('/api/categories'),
  });
  const categoryOptions = useMemo(() => flattenCategories(categoryTree?.items ?? []), [categoryTree]);

  const { data: duplicateData, isFetching: duplicatesLoading } = useQuery({
    queryKey: ['duplicates', productId],
    queryFn: () => api<DuplicateCandidatesResponse>(`/api/products/${productId}/duplicates`),
    enabled: mergeOpen && Boolean(productId),
  });
  const duplicateCandidates = duplicateData?.items ?? [];

  const { data: classes } = useQuery({
    queryKey: ['etim-classes', classSearch],
    queryFn: () => api<{ items: EtimClassItem[]; total: number }>(`/api/etim/classes?search=${encodeURIComponent(classSearch)}`),
    enabled: classPickerOpen,
  });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['product', productId] });
    queryClient.invalidateQueries({ queryKey: ['products'] });
    queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    queryClient.invalidateQueries({ queryKey: ['projects'] });
    queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    queryClient.invalidateQueries({ queryKey: ['classification-summary'] });
    queryClient.invalidateQueries({ queryKey: ['classification'] });
    queryClient.invalidateQueries({ queryKey: ['validation'] });
  };

  const patch = useMutation({
    mutationFn: (body: Record<string, unknown>) => api(`/api/products/${productId}`, { method: 'PATCH', body }),
    onSuccess: () => {
      toast.success('Product updated', 'Changes were recorded in the audit log.');
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not save product', error.message),
  });

  const resolveIssue = useMutation({
    mutationFn: (input: { id: string; status: 'approved' | 'rejected'; applyCorrection?: boolean }) =>
      api<{ ok: boolean; appliedCorrection: boolean }>(`/api/issues/${input.id}`, {
        method: 'PATCH',
        body: { status: input.status, applyCorrection: input.applyCorrection },
      }),
    onSuccess: (result, input) => {
      toast.success(
        input.status === 'approved' ? 'Issue accepted' : 'Issue dismissed',
        result.appliedCorrection ? 'The suggested correction was applied to the product.' : undefined,
      );
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not resolve issue', error.message),
  });

  const reviewClaim = useMutation({
    mutationFn: (input: { sourceId: string; status: 'approved' | 'rejected' | 'unverified'; applyToProduct?: boolean }) =>
      api<{ ok: boolean; applied: boolean }>(`/api/products/${productId}/sources/${input.sourceId}`, {
        method: 'PATCH',
        body: { status: input.status, applyToProduct: input.applyToProduct },
      }),
    onSuccess: (result, input) => {
      toast.success(
        input.status === 'approved' ? 'Evidence approved' : input.status === 'rejected' ? 'Evidence rejected' : 'Evidence marked unverified',
        result.applied ? 'The verified value was applied to the product record.' : undefined,
      );
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not review evidence', error.message),
  });

  const verifyAttribute = useMutation({
    mutationFn: (attributeId: string) =>
      api<{ ok: boolean }>(`/api/products/${productId}/attributes/${attributeId}/verify`, {
        method: 'POST',
      }),
    onSuccess: () => {
      toast.success('Attribute verified', 'Supporting source evidence confirmed without altering extracted provenance.');
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not verify attribute', error.message),
  });

  const revalidate = useMutation({
    mutationFn: () => api<{ issues: unknown[] }>(`/api/products/${productId}/revalidate`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Validation re-run', 'The issue list reflects the current product data.');
      invalidate();
    },
    onError: (error: Error) => toast.error('Validation failed', error.message),
  });

  const classify = useMutation({
    mutationFn: (body: { classCode?: string } = {}) =>
      api<ClassificationMapping>(`/api/products/${productId}/classify`, { method: 'POST', body }),
    onSuccess: () => {
      toast.success('ETIM suggestion updated', 'Review the mapped features before approving.');
      setClassPickerOpen(false);
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not classify product', error.message),
  });

  const approveClassification = useMutation({
    mutationFn: () => api<ClassificationMapping>(`/api/products/${productId}/classification`, { method: 'PATCH', body: { status: 'approved' } }),
    onSuccess: () => {
      toast.success('Classification approved', 'The mapping can now be used in exports.');
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not approve classification', error.message),
  });

  const mergeDuplicates = useMutation({
    mutationFn: () =>
      api<ProductMergeResult>('/api/products/merge', {
        method: 'POST',
        body: {
          canonicalProductId: productId,
          duplicateProductIds: [...mergeSelection],
          confirm: true,
        },
      }),
    onSuccess: (result) => {
      toast.success(
        `${result.merged} duplicate${result.merged === 1 ? '' : 's'} merged`,
        `${result.movedClaims} source claim(s) and ${result.movedAttributes} attribute(s) moved; ${result.conflicts} conflict(s) kept for review.`,
      );
      setMergeOpen(false);
      setMergeSelection(new Set());
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not merge products', error.message),
  });

  const saveCore = () => {
    if (!product) return;
    const body: Record<string, unknown> = {};
    if (core.sku !== product.sku) body.sku = core.sku.trim();
    if (core.name !== product.name) body.name = core.name.trim();
    if ((core.productFamily.trim() || null) !== (product.productFamily ?? null)) {
      body.productFamily = core.productFamily.trim() || null;
    }
    if ((core.brand || null) !== product.brand) body.brand = core.brand.trim() || null;
    if ((core.category || null) !== product.category) body.category = core.category.trim() || null;
    if ((core.description || null) !== product.description) body.description = core.description.trim() || null;
    if ((coreCategoryId || null) !== (product.categoryId ?? null)) body.categoryId = coreCategoryId || null;
    if (Object.keys(body).length === 0) {
      toast.info('Nothing to save', 'No product fields were changed.');
      return;
    }
    patch.mutate(body);
  };

  const saveAttribute = (attribute: ProductDetailResponse['attributes'][number]) => {
    patch.mutate({
      attributes: [
        {
          id: attribute.id,
          key: attribute.key,
          conditionSignature: attribute.conditionSignature ?? '',
          value: attributeDraft.value,
          unit: attributeDraft.unit || null,
        },
      ],
    });
    setEditingAttrId(null);
  };

  if (isLoading || !product) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-24 w-2/3" />
        <div className="grid gap-3 lg:grid-cols-[1.6fr_1fr]">
          <Skeleton className="h-72" />
          <Skeleton className="h-72" />
        </div>
      </div>
    );
  }

  const grouped = new Map<string, ProductDetailResponse['attributes']>();
  for (const attribute of product.attributes) {
    const list = grouped.get(attribute.group) ?? [];
    list.push(attribute);
    grouped.set(attribute.group, list);
  }
  const openIssues = product.issues.filter((issue) => issue.status === 'open');
  const criticalCount = openIssues.filter((issue) => issue.severity === 'critical').length;
  const unverifiedAttrCount = product.attributes.filter(
    (attribute) =>
      attribute.status !== 'rejected' &&
      attribute.value.trim() !== '' &&
      (attribute.evidenceStatus === 'unverified' || attribute.evidenceStatus === 'conflict'),
  ).length;
  const approvalBlockers: string[] = [];
  if (criticalCount > 0) approvalBlockers.push(`${criticalCount} open critical validation issue${criticalCount === 1 ? '' : 's'}`);
  if (product.evidence.conflict > 0) approvalBlockers.push(`${product.evidence.conflict} conflicting source claim${product.evidence.conflict === 1 ? '' : 's'}`);
  if (unverifiedAttrCount > 0) approvalBlockers.push(`${unverifiedAttrCount} unverified technical attribute${unverifiedAttrCount === 1 ? '' : 's'}`);
  const missingKeys = new Set(product.missingRequired);
  const addable = product.allowedAttributes;
  const base = `/projects/${product.projectId}`;

  const statusActions: { status: ProductStatus; label: string; variant: 'dark' | 'secondary' | 'ghost' }[] = [
    { status: 'approved', label: 'Approve', variant: 'dark' },
    { status: 'needs_review', label: 'Send to review', variant: 'secondary' },
    { status: 'rejected', label: 'Reject', variant: 'ghost' },
  ];

  return (
    <div>
      <div className="mb-5 flex flex-wrap items-end justify-between gap-4 border-b border-line pb-5">
        <div className="min-w-0">
          <div className="label-mono mb-2 flex flex-wrap items-center gap-1.5">
            <Link to={`${base}/products`} className="hover:text-accent">
              Products
            </Link>
            <ChevronRight className="h-3 w-3" />
            <span className="font-mono normal-case tracking-normal">{product.sku}</span>
          </div>
          <h1 className="text-[26px] font-semibold leading-tight tracking-[-0.03em] text-ink">{product.name}</h1>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <StatusPill status={product.status} />
            <Badge tone={getNameResolutionMeta(product.nameResolutionStatus).tone}>
              {getNameResolutionMeta(product.nameResolutionStatus).label}
            </Badge>
            {product.productFamily && <Badge tone="neutral">Family: {product.productFamily}</Badge>}
            {product.brand && <Badge tone="neutral">{product.brand}</Badge>}
            {(product.categoryPath || product.category) && (
              <Badge tone={product.categoryId ? 'info' : 'neutral'}>
                {product.categoryPath ?? product.category}
              </Badge>
            )}
            {product.evidence.conflict > 0 && (
              <Badge tone="danger" dot>
                {product.evidence.conflict} conflicting value{product.evidence.conflict === 1 ? '' : 's'}
              </Badge>
            )}
            {product.evidence.unverified > 0 && (
              <Badge tone="warning" dot>
                {product.evidence.unverified} need review
              </Badge>
            )}
            {product.evidence.potentialDuplicate && <Badge tone="warning">Possible duplicate</Badge>}
            {product.evidence.extractionMethods.includes('ai') && <Badge tone="accent">AI-assisted</Badge>}
            {criticalCount > 0 && (
              <Badge tone="danger" dot>
                {criticalCount} critical issue{criticalCount === 1 ? '' : 's'}
              </Badge>
            )}
            {product.classification && (
              <Badge tone={product.classification.status === 'approved' ? 'success' : 'accent'}>
                ETIM {product.classification.classCode}
              </Badge>
            )}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canMerge && (
            <Button
              variant="secondary"
              size="sm"
              icon={<GitMerge className="h-3.5 w-3.5" />}
              onClick={() => {
                setMergeSelection(new Set());
                setMergeOpen(true);
              }}
            >
              Find duplicates
            </Button>
          )}
          <Button variant="ghost" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={() => revalidate.mutate()} loading={revalidate.isPending}>
            Re-run validation
          </Button>
          {statusActions
            .filter((action) => action.status !== product.status)
            .map((action) => (
              <Button
                key={action.status}
                variant={action.variant}
                size="sm"
                onClick={() => (action.status === 'approved' ? setConfirmApprove(true) : patch.mutate({ status: action.status }))}
                loading={patch.isPending && patch.variables?.status === action.status}
              >
                {action.label}
              </Button>
            ))}
        </div>
      </div>

      <div className="grid gap-3 lg:grid-cols-[1.55fr_1fr]">
        <Card>
          <CardHeader
            monoLabel="Core record"
            title="Identification"
            description="Values are exactly what the source documents contain. Empty fields stay empty until someone supplies a verified value."
            actions={
              <Button variant="dark" size="sm" icon={<Save className="h-3.5 w-3.5" />} onClick={saveCore} loading={patch.isPending}>
                Save changes
              </Button>
            }
          />
          <div className="grid gap-3 p-4 sm:grid-cols-2">
            <Field label="Manufacturer part number" required htmlFor="product-sku">
              <Input id="product-sku" value={core.sku} onChange={(event) => setCore({ ...core, sku: event.target.value })} className="font-mono text-[13px]" />
            </Field>
            <Field
              label="Product name"
              required
              htmlFor="product-name"
              hint={getNameResolutionMeta(product.nameResolutionStatus).description}
            >
              <Input id="product-name" value={core.name} onChange={(event) => setCore({ ...core, name: event.target.value })} />
            </Field>
            <Field
              label="Product family"
              htmlFor="product-family"
              hint="Source-grounded family or series context, separate from taxonomy category."
            >
              <Input
                id="product-family"
                value={core.productFamily}
                onChange={(event) => setCore({ ...core, productFamily: event.target.value })}
                placeholder="Not extracted"
              />
            </Field>
            <Field label="Brand" htmlFor="product-brand">
              <Input id="product-brand" value={core.brand} onChange={(event) => setCore({ ...core, brand: event.target.value })} placeholder="Not extracted" />
            </Field>
            <Field label="Category" htmlFor="product-category">
              <Input id="product-category" value={core.category} onChange={(event) => setCore({ ...core, category: event.target.value })} placeholder="Not extracted" />
            </Field>
            <Field
              label="Structured category"
              htmlFor="product-category-id"
              hint="Links this record to the taxonomy so its required attributes are validated."
            >
              <Select
                id="product-category-id"
                value={coreCategoryId}
                onChange={(event) => {
                  const nextId = event.target.value;
                  setCoreCategoryId(nextId);
                  const node = categoryOptions.find((entry) => entry.node.id === nextId)?.node;
                  if (node && !core.category.trim()) setCore({ ...core, category: node.name });
                }}
              >
                <option value="">No structured category</option>
                {categoryOptions.map(({ node, depth }) => (
                  <option key={node.id} value={node.id}>
                    {'— '.repeat(depth)}
                    {node.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Description" htmlFor="product-description" className="sm:col-span-2">
              <Textarea
                id="product-description"
                value={core.description}
                onChange={(event) => setCore({ ...core, description: event.target.value })}
                placeholder="Not extracted"
                className="min-h-[64px]"
              />
            </Field>
          </div>
          {product.missingRequired.length > 0 && (
            <div className="border-t border-line bg-warn-soft/40 px-4 py-2.5 text-2xs text-warn">
              Missing required: {product.missingRequired.map((key) => titleCase(key.replace(/_/g, ' '))).join(', ')}
            </div>
          )}
          {product.duplicateCandidates.length > 0 && (
            <div className="border-t border-line bg-warn-soft/30 px-4 py-2.5 text-2xs text-warn">
              Possible duplicate{product.duplicateCandidates.length === 1 ? '' : 's'}:{' '}
              {product.duplicateCandidates.map((candidate, index) => (
                <span key={candidate.id}>
                  {index > 0 && ', '}
                  <Link to={`${base}/products/${candidate.id}`} className="font-mono underline decoration-dotted">
                    {candidate.sku || candidate.name}
                  </Link>
                </span>
              ))}
              . Records stay separate until a reviewer confirms they are the same product.
            </div>
          )}
        </Card>

        <div className="space-y-3">
          <Card>
            <CardHeader monoLabel="Quality" title="Readiness" />
            <div className="grid grid-cols-2 gap-4 px-4 py-4">
              <div>
                <div className="label-mono">Completeness</div>
                <div className="mt-1 flex items-baseline gap-1">
                  <span className="text-2xl font-semibold leading-none">{product.completeness}</span>
                  <span className="font-mono text-2xs text-muted">%</span>
                </div>
                <Progress value={product.completeness} className="mt-2" tone={product.completeness >= 80 ? 'success' : 'accent'} />
              </div>
              <div>
                <div className="label-mono">Confidence</div>
                <div className="mt-1 flex items-baseline gap-1">
                  <span className="text-2xl font-semibold leading-none">{Math.round(product.confidence * 100)}</span>
                  <span className="font-mono text-2xs text-muted">%</span>
                </div>
                <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-ink/[0.07]">
                  <div className="h-full rounded-full bg-info" style={{ width: `${Math.round(product.confidence * 100)}%` }} />
                </div>
              </div>
            </div>
            <div className="grid grid-cols-3 divide-x divide-line border-t border-line text-center">
              {[
                { label: 'Attributes', value: product.attributeCount },
                { label: 'Open issues', value: product.openIssues },
                { label: 'Sources', value: product.sources.length },
              ].map((item) => (
                <div key={item.label} className="px-2 py-2.5">
                  <div className="label-mono">{item.label}</div>
                  <div className={cn('font-mono text-sm', item.label === 'Open issues' && item.value > 0 ? 'text-danger' : 'text-ink')}>{item.value}</div>
                </div>
              ))}
            </div>
            <div className="border-t border-line px-4 py-3">
              <div className="flex items-center justify-between">
                <span className="label-mono">Evidence</span>
                <span className="font-mono text-[10px] text-muted">
                  {product.evidence.total} claim{product.evidence.total === 1 ? '' : 's'}
                </span>
              </div>
              <div className="mt-2 grid grid-cols-2 gap-1.5">
                {[
                  { label: 'Verified', value: product.evidence.verified, tone: 'info' as const },
                  { label: 'Needs review', value: product.evidence.unverified, tone: 'warning' as const },
                  { label: 'Conflicting', value: product.evidence.conflict, tone: 'danger' as const },
                  { label: 'Approved', value: product.evidence.approved, tone: 'success' as const },
                  { label: 'Missing', value: product.evidence.missing, tone: 'warning' as const },
                ].map((item) => (
                  <div key={item.label} className="flex items-center justify-between rounded-sm border border-line px-2 py-1">
                    <span className="text-2xs text-muted">{item.label}</span>
                    <Badge tone={item.value > 0 ? item.tone : 'neutral'}>{item.value}</Badge>
                  </div>
                ))}
              </div>
              {product.evidence.extractionMethods.length > 0 && (
                <p className="mt-2 text-2xs text-muted">
                  Sources: {product.evidence.extractionMethods.map((method) => (method === 'ai' ? 'AI-assisted' : method)).join(', ')}
                </p>
              )}
            </div>
          </Card>

          <Card>
            <CardHeader
              monoLabel="Classification"
              title={product.classification ? `ETIM ${product.classification.classCode}` : 'Not classified'}
              description={product.classification?.className}
              actions={<Tags className="h-4 w-4 text-muted" />}
            />
            {product.classification ? (
              <div className="px-4 py-3">
                <div className="flex items-center justify-between gap-2">
                  <Badge tone={product.classification.status === 'approved' ? 'success' : 'accent'} dot>
                    {product.classification.status}
                  </Badge>
                  <span className="font-mono text-2xs text-muted">{Math.round(product.classification.confidence * 100)}% confidence</span>
                </div>
                <div className="mt-3 space-y-1.5">
                  {product.classification.attributes.slice(0, 5).map((feature) => (
                    <div key={feature.etimFeature} className="flex items-center justify-between gap-2 text-2xs">
                      <span className="truncate text-muted">{feature.etimLabel}</span>
                      {feature.missing ? (
                        <span className="shrink-0 font-mono text-[10px] text-warn">not in source</span>
                      ) : (
                        <span className="shrink-0 font-mono text-ink-soft">{feature.value}</span>
                      )}
                    </div>
                  ))}
                </div>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {product.classification.status !== 'approved' && (
                    <Button
                      variant="dark"
                      size="sm"
                      icon={<ShieldCheck className="h-3.5 w-3.5" />}
                      onClick={() => approveClassification.mutate()}
                      loading={approveClassification.isPending}
                    >
                      Approve mapping
                    </Button>
                  )}
                  <Button variant="secondary" size="sm" onClick={() => setClassPickerOpen(true)}>
                    Change class
                  </Button>
                </div>
              </div>
            ) : (
              <div className="px-4 py-4">
                <p className="text-2xs leading-5 text-muted">
                  ETIM classification is suggested from the product name, category and extracted attributes. Missing features are flagged, never invented.
                </p>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  <Button variant="dark" size="sm" onClick={() => classify.mutate({})} loading={classify.isPending}>
                    Suggest class
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => setClassPickerOpen(true)}>
                    Choose manually
                  </Button>
                </div>
              </div>
            )}
          </Card>
        </div>
      </div>

      {approvalBlockers.length > 0 && (
        <div className="mt-3 rounded-md border border-warn/30 bg-warn-soft/40 px-4 py-2.5 text-2xs text-warn">
          <span className="font-medium">Approval &amp; export blocked:</span> Resolve {approvalBlockers.join('; ')} before approving this product.
        </div>
      )}

      <Card className="mt-3">
        <div className="px-4 pt-2">
          <Tabs
            tabs={[
              { value: 'attributes', label: 'Attributes', count: product.attributeCount },
              { value: 'issues', label: 'Validation', count: openIssues.length },
              { value: 'sources', label: 'Source references', count: product.sources.length },
              { value: 'history', label: 'History' },
            ]}
            value={tab}
            onChange={setTab}
          />
        </div>

        {tab === 'attributes' && (
          <div>
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
              <p className="text-2xs text-muted">
                {product.attributes.length} extracted attributes across {grouped.size} groups. Edited values are marked approved with full confidence.
              </p>
              <Button variant="secondary" size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setAddAttributeOpen(true)}>
                Add attribute
              </Button>
            </div>
            {product.attributes.length === 0 ? (
              <EmptyState
                icon={<Layers className="h-5 w-5" />}
                title="No attributes extracted"
                description="Upload a datasheet or spreadsheet with technical columns, or add verified attributes manually."
              />
            ) : (
              <div className="overflow-x-auto border-t border-line">
                <table className="w-full min-w-[960px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-line bg-paper/60">
                      {['Attribute', 'Conditions', 'Value', 'Confidence', 'Status', 'Source', ''].map((heading) => (
                        <th key={heading} className="px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-muted">
                          {heading}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {[...grouped.entries()].map(([group, attributes]) => [
                      <tr key={`group-${group}`} className="border-b border-line bg-paper/80">
                        <td colSpan={7} className="px-4 py-1.5 font-mono text-[10px] uppercase tracking-[0.14em] text-muted">
                          {group}
                        </td>
                      </tr>,
                      ...attributes.map((attribute) => {
                        const editing = editingAttrId === attribute.id;
                        const condEntries = formatConditionEntries(attribute.conditions, attribute.conditionSignature);
                        const matchingSources = product.sources.filter(
                          (s) =>
                            s.field === attribute.key &&
                            (s.conditionSignature ?? '') === (attribute.conditionSignature ?? ''),
                        );
                        return (
                          <tr
                            key={attribute.id}
                            className={cn(
                              'border-b border-line/70',
                              attribute.evidenceStatus === 'conflict'
                                ? 'bg-danger-soft/20'
                                : missingKeys.has(attribute.key) && 'bg-warn-soft/30',
                            )}
                          >
                            <td className="px-4 py-2.5">
                              <div className="text-[13px] text-ink">{attribute.label}</div>
                              <div className="font-mono text-[10px] text-muted">{attribute.key}</div>
                            </td>
                            <td className="px-4 py-2.5">
                              {condEntries.length > 0 ? (
                                <div className="flex flex-wrap gap-1">
                                  {condEntries.map((entry) => (
                                    <span
                                      key={`${entry.label}-${entry.value}`}
                                      className="inline-flex items-center rounded border border-line bg-paper px-1.5 py-0.5 font-mono text-[10px] text-ink-soft"
                                      title={`${entry.label}: ${entry.value}`}
                                    >
                                      {entry.value}
                                    </span>
                                  ))}
                                </div>
                              ) : (
                                <span className="font-mono text-[10px] text-muted">Unconditioned</span>
                              )}
                            </td>
                            <td className="px-4 py-2.5">
                              {editing ? (
                                <div className="flex items-center gap-1.5">
                                  <Input
                                    value={attributeDraft.value}
                                    onChange={(event) => setAttributeDraft({ ...attributeDraft, value: event.target.value })}
                                    className="h-7 w-28 text-[13px]"
                                    autoFocus
                                  />
                                  <Input
                                    value={attributeDraft.unit}
                                    onChange={(event) => setAttributeDraft({ ...attributeDraft, unit: event.target.value })}
                                    className="h-7 w-14 font-mono text-2xs"
                                    placeholder="unit"
                                  />
                                  <Button variant="ghost" size="icon" onClick={() => saveAttribute(attribute)} aria-label="Save attribute">
                                    <Check className="h-3.5 w-3.5 text-signal" />
                                  </Button>
                                  <Button variant="ghost" size="icon" onClick={() => setEditingAttrId(null)} aria-label="Cancel edit">
                                    <X className="h-3.5 w-3.5" />
                                  </Button>
                                </div>
                              ) : (
                                <>
                                  <span className="font-mono text-[13px] text-ink">
                                    {attribute.value}
                                    {attribute.unit ? <span className="ml-1 text-muted">{attribute.unit}</span> : null}
                                  </span>
                                  {attribute.valueSource === 'manual' && (
                                    <span
                                      className="ml-1.5 inline-flex align-middle"
                                      title={
                                        attribute.manualEditedAt
                                          ? `Typed manually ${formatRelative(attribute.manualEditedAt)}; the original claim is retained.`
                                          : 'Typed manually; the original claim is retained.'
                                      }
                                    >
                                      <Badge tone="accent">manual</Badge>
                                    </span>
                                  )}
                                  {attribute.rawValue && attribute.rawValue.trim() !== attribute.value.trim() && (
                                    <div
                                      className="mt-0.5 max-w-[220px] truncate font-mono text-[10px] text-muted"
                                      title={attribute.sourceContext ?? attribute.rawValue}
                                    >
                                      source: {attribute.rawValue}
                                    </div>
                                  )}
                                </>
                              )}
                            </td>
                            <td className="px-4 py-2.5">
                              <span
                                className={cn(
                                  'font-mono text-2xs',
                                  attribute.confidence >= 0.9 ? 'text-signal' : attribute.confidence >= 0.6 ? 'text-ink-soft' : 'text-warn',
                                )}
                              >
                                {Math.round(attribute.confidence * 100)}%
                              </span>
                            </td>
                            <td className="px-4 py-2.5">
                              <div className="flex flex-col items-start gap-1">
                                <Badge tone={attribute.status === 'approved' ? 'success' : attribute.status === 'suggested' ? 'warning' : 'neutral'}>
                                  {attribute.status}
                                </Badge>
                                <Badge tone={evidenceTone(attribute.evidenceStatus)}>{evidenceLabel(attribute.evidenceStatus)}</Badge>
                              </div>
                            </td>
                            <td className="px-4 py-2.5">
                              {attribute.sourceFileName ? (
                                <div className="flex items-start gap-1.5">
                                  <Link2 className="mt-0.5 h-3 w-3 shrink-0 text-muted" />
                                  <div className="min-w-0">
                                    <div className="truncate text-2xs text-ink-soft" title={attribute.sourceFileName}>
                                      {attribute.sourceFileName}
                                    </div>
                                    <div className="font-mono text-[10px] text-muted">{locatorLabel(attribute.sourceLocator) ?? 'no locator'}</div>
                                    {matchingSources.length > 1 && (
                                      <button
                                        type="button"
                                        onClick={() => setTab('sources')}
                                        className="font-mono text-[10px] text-accent hover:underline"
                                      >
                                        +{matchingSources.length - 1} more claim{matchingSources.length - 1 === 1 ? '' : 's'}
                                      </button>
                                    )}
                                    {attribute.valueSource === 'manual' && (
                                      <div className="font-mono text-[10px] text-accent">claim retained</div>
                                    )}
                                  </div>
                                </div>
                              ) : (
                                <span className="text-2xs text-muted">Manual entry</span>
                              )}
                            </td>
                            <td className="px-4 py-2.5 text-right">
                              <div className="flex items-center justify-end gap-1">
                                {canReviewClaims &&
                                  attribute.evidenceStatus === 'unverified' &&
                                  (attribute.sourceId || attribute.valueSource === 'manual') && (
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      onClick={() => verifyAttribute.mutate(attribute.id)}
                                      disabled={verifyAttribute.isPending}
                                      aria-label={`Verify ${attribute.label}${condEntries.length > 0 ? ` (${condEntries.map((e) => e.value).join(', ')})` : ''}`}
                                      title="Verify extracted value against supporting evidence"
                                    >
                                      <ShieldCheck className="h-3.5 w-3.5 text-signal" />
                                    </Button>
                                  )}
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  onClick={() => {
                                    setEditingAttrId(attribute.id);
                                    setAttributeDraft({ value: attribute.value, unit: attribute.unit ?? '' });
                                  }}
                                  aria-label={`Edit ${attribute.label}${condEntries.length > 0 ? ` (${condEntries.map((e) => e.value).join(', ')})` : ''}`}
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </Button>
                              </div>
                            </td>
                          </tr>
                        );
                      }),
                    ])}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {tab === 'issues' && (
          <div>
            {product.issues.length === 0 ? (
              <EmptyState icon={<ShieldCheck className="h-5 w-5" />} title="No validation issues" description="All rules pass for this product." />
            ) : (
              <ul className="divide-y divide-line">
                {product.issues.map((issue) => (
                  <li key={issue.id} className={cn('px-4 py-3', issue.status !== 'open' && 'bg-paper/40')}>
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <SeverityBadge severity={issue.severity} />
                          <span className="font-mono text-[10px] uppercase tracking-[0.1em] text-muted">{issue.ruleCode}</span>
                          {issue.field && <Badge tone="neutral">{issue.field}</Badge>}
                          {issue.status !== 'open' && <Badge tone="neutral">{issue.status}</Badge>}
                        </div>
                        <p className="mt-1.5 text-[13px] leading-5 text-ink">{issue.message}</p>
                        {issue.suggestion && (
                          <p className="mt-1 flex items-center gap-1.5 text-2xs text-muted">
                            <ClipboardCheck className="h-3 w-3" /> Suggested value: <span className="font-mono text-ink-soft">{issue.suggestion}</span>
                          </p>
                        )}
                        {issue.resolvedByName && (
                          <p className="mt-1 text-2xs text-muted">
                            {issue.status} by {issue.resolvedByName} · {formatRelative(issue.resolvedAt)}
                          </p>
                        )}
                      </div>
                      {issue.status === 'open' && (
                        <div className="flex shrink-0 items-center gap-1.5">
                          {issue.suggestion && (
                            <Button
                              size="sm"
                              variant="dark"
                              icon={<Check className="h-3.5 w-3.5" />}
                              onClick={() => resolveIssue.mutate({ id: issue.id, status: 'approved', applyCorrection: true })}
                              loading={resolveIssue.isPending}
                            >
                              Accept
                            </Button>
                          )}
                          <Button
                            size="sm"
                            variant="secondary"
                            icon={<CircleSlash className="h-3.5 w-3.5" />}
                            onClick={() => resolveIssue.mutate({ id: issue.id, status: 'rejected' })}
                            disabled={resolveIssue.isPending}
                          >
                            Dismiss
                          </Button>
                        </div>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {tab === 'sources' && (
          <div>
            <div className="px-4 py-3 text-2xs text-muted">
              Every claim keeps the manufacturer&apos;s raw value and CatalogOS&apos; normalised value, the exact sheet, row, cell or PDF page, the surrounding source text,
              and how it was obtained. Conflicting claims are kept side by side until a reviewer decides.
            </div>
            {product.sources.length === 0 ? (
              <EmptyState icon={<FileText className="h-5 w-5" />} title="No source references" description="This product was created manually or its source was removed." />
            ) : (
              <div className="overflow-x-auto border-t border-line">
                <table className="w-full min-w-[1160px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-line bg-paper/60">
                      {['File', 'Locator', 'Field', 'Source value', 'Normalised', 'Method', 'Evidence', 'Actions'].map((heading) => (
                        <th key={heading} className="px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-muted">
                          {heading}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {product.sources.map((source) => (
                      <tr key={source.id} className={cn(source.evidenceStatus === 'conflict' && 'bg-danger-soft/20')}>
                        <td className="max-w-[180px] px-4 py-2.5">
                          <div className="truncate text-[13px] text-ink" title={source.fileName ?? undefined}>
                            {source.fileName ?? source.fileId.slice(0, 8)}
                          </div>
                          {source.sourceContext && (
                            <div className="mt-0.5 max-w-[260px] truncate font-mono text-[10px] text-muted" title={source.sourceContext}>
                              {source.sourceContext}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-2.5 font-mono text-2xs text-ink-soft">{locatorLabel(source.locator as Record<string, unknown>) ?? 'Not established'}</td>
                        <td className="px-4 py-2.5">
                          <div className="font-mono text-2xs text-muted">{source.field ?? '—'}</div>
                          <div className="text-[10px] text-muted">{source.fieldLabel ?? ''}</div>
                          {source.conditionSignature && (
                            <div className="mt-0.5 flex flex-wrap gap-1">
                              {formatConditionEntries(null, source.conditionSignature).map((entry) => (
                                <span
                                  key={`${entry.label}-${entry.value}`}
                                  className="inline-flex items-center rounded border border-line bg-paper px-1 py-0.5 font-mono text-[10px] text-ink-soft"
                                >
                                  {entry.value}
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="max-w-[240px] px-4 py-2.5 font-mono text-2xs text-ink-soft">
                          <div className="truncate" title={source.rawValue ?? undefined}>{source.rawValue ?? '—'}</div>
                        </td>
                        <td className="px-4 py-2.5 font-mono text-2xs text-ink">
                          {source.normalizedValue ?? '—'}
                          {source.unit ? <span className="ml-1 text-muted">{source.unit}</span> : null}
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="font-mono text-2xs text-muted">{source.extractionMethod === 'ai' ? 'AI-assisted' : source.extractionMethod}</div>
                          {source.provider && <div className="text-[10px] text-muted">{source.provider}</div>}
                          <div className="mt-1 font-mono text-[10px] text-muted">{Math.round(source.confidence * 100)}%</div>
                        </td>
                        <td className="px-4 py-2.5">
                          <Badge tone={evidenceTone(source.evidenceStatus)} dot>
                            {evidenceLabel(source.evidenceStatus)}
                          </Badge>
                          {source.reviewedAt && <div className="mt-1 text-[10px] text-muted">{formatRelative(source.reviewedAt)}</div>}
                        </td>
                        <td className="px-4 py-2.5">
                          {canReviewClaims && source.evidenceStatus !== 'approved' && (
                            <div className="flex flex-col gap-1">
                              <Button
                                size="sm"
                                variant="secondary"
                                onClick={() => reviewClaim.mutate({ sourceId: source.id, status: 'approved', applyToProduct: true })}
                                disabled={reviewClaim.isPending || (!source.normalizedValue && !source.rawValue?.trim())}
                              >
                                Approve &amp; apply
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => reviewClaim.mutate({ sourceId: source.id, status: 'approved' })}
                                disabled={reviewClaim.isPending}
                              >
                                Approve only
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => reviewClaim.mutate({ sourceId: source.id, status: 'rejected' })}
                                disabled={reviewClaim.isPending}
                              >
                                Reject
                              </Button>
                            </div>
                          )}
                          {canReviewClaims && source.evidenceStatus === 'approved' && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => reviewClaim.mutate({ sourceId: source.id, status: 'unverified' })}
                              disabled={reviewClaim.isPending}
                            >
                              Reopen
                            </Button>
                          )}
                          {!canReviewClaims && <span className="text-[10px] text-muted">View only</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {tab === 'history' && (
          <div>
            {product.history.length === 0 ? (
              <EmptyState icon={<History className="h-5 w-5" />} title="No recorded changes" description="Approvals, edits and classification changes appear here." />
            ) : (
              <ul className="divide-y divide-line">
                {product.history.map((entry) => (
                  <li key={entry.id} className="flex items-start gap-3 px-4 py-3">
                    <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-2xs text-ink">{entry.action}</span>
                        <span className="text-2xs text-muted">{entry.actorEmail ?? 'system'}</span>
                      </div>
                      {Object.keys(entry.metadata ?? {}).length > 0 && (
                        <pre className="mt-1 overflow-x-auto whitespace-pre-wrap break-all rounded-sm bg-paper px-2 py-1 font-mono text-[10px] text-muted">
                          {JSON.stringify(entry.metadata)}
                        </pre>
                      )}
                    </div>
                    <span className="shrink-0 font-mono text-[10px] text-muted">{formatDateTime(entry.createdAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Card>

      <div className="mt-4 flex items-center justify-between">
        <Link to={`${base}/products`} className="flex items-center gap-1.5 text-2xs text-muted hover:text-accent">
          <ArrowLeft className="h-3.5 w-3.5" /> Back to product table
        </Link>
        <Link to={`${base}/classification`} className="flex items-center gap-1.5 text-2xs text-muted hover:text-accent">
          Classification workspace <ExternalLink className="h-3.5 w-3.5" />
        </Link>
      </div>

      <Modal
        open={addAttributeOpen}
        onClose={() => setAddAttributeOpen(false)}
        title="Add a verified attribute"
        description="Only add values you can verify. CatalogOS never fills technical fields on its own."
        footer={
          <>
            <Button variant="ghost" onClick={() => setAddAttributeOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="dark"
              disabled={!newAttribute.key || !newAttribute.value.trim()}
              loading={patch.isPending}
              onClick={() => {
                const cond: Record<string, string> = {};
                if (newAttribute.voltage.trim()) cond.voltage = newAttribute.voltage.trim();
                if (newAttribute.poles.trim()) cond.poles = newAttribute.poles.trim();
                if (newAttribute.frequency.trim()) cond.frequency = newAttribute.frequency.trim();
                if (newAttribute.configuration.trim()) cond.configuration = newAttribute.configuration.trim();
                patch.mutate({
                  attributes: [
                    {
                      key: newAttribute.key,
                      value: newAttribute.value.trim(),
                      unit: newAttribute.unit || null,
                      ...(Object.keys(cond).length > 0 ? { conditions: cond } : {}),
                    },
                  ],
                });
                setAddAttributeOpen(false);
                setNewAttribute({ key: '', value: '', unit: '', voltage: '', poles: '', frequency: '', configuration: '' });
              }}
            >
              Add attribute
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="Attribute" required htmlFor="new-attribute-key">
            <Select
              id="new-attribute-key"
              value={newAttribute.key}
              onChange={(event) => {
                const definition = addable.find((item) => item.key === event.target.value);
                setNewAttribute({ ...newAttribute, key: event.target.value, value: '', unit: definition?.unit ?? '' });
              }}
            >
              <option value="">Select an attribute…</option>
              {addable.map((definition) => (
                <option key={definition.key} value={definition.key}>
                  {definition.label} ({definition.group})
                </option>
              ))}
            </Select>
          </Field>
          <div className="grid grid-cols-[1fr_90px] gap-3">
            <Field label="Value" required htmlFor="new-attribute-value">
              <Input
                id="new-attribute-value"
                value={newAttribute.value}
                onChange={(event) => setNewAttribute({ ...newAttribute, value: event.target.value })}
                placeholder="Exact value from a verified source"
              />
            </Field>
            <Field label="Unit" htmlFor="new-attribute-unit">
              <Input
                id="new-attribute-unit"
                value={newAttribute.unit}
                onChange={(event) => setNewAttribute({ ...newAttribute, unit: event.target.value })}
                className="font-mono"
                placeholder="V"
              />
            </Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Voltage condition" htmlFor="new-attribute-voltage">
              <Input
                id="new-attribute-voltage"
                value={newAttribute.voltage}
                onChange={(event) => setNewAttribute({ ...newAttribute, voltage: event.target.value })}
                placeholder="e.g. 240 V"
              />
            </Field>
            <Field label="Poles condition" htmlFor="new-attribute-poles">
              <Input
                id="new-attribute-poles"
                value={newAttribute.poles}
                onChange={(event) => setNewAttribute({ ...newAttribute, poles: event.target.value })}
                placeholder="e.g. 3P"
              />
            </Field>
          </div>
        </div>
      </Modal>

      <Modal
        open={classPickerOpen}
        onClose={() => setClassPickerOpen(false)}
        title="Choose an ETIM class"
        description="The bundled ETIM sample is for development. Selections are mapped against the extracted attributes; gaps remain visible."
        width="lg"
        footer={
          <Button variant="ghost" onClick={() => setClassPickerOpen(false)}>
            Cancel
          </Button>
        }
      >
        <div className="space-y-3">
          <Input
            value={classSearch}
            onChange={(event) => setClassSearch(event.target.value)}
            placeholder="Search class code, name or group…"
            aria-label="Search ETIM classes"
            autoFocus
          />
          <div className="max-h-[320px] divide-y divide-line overflow-y-auto rounded-sm border border-line">
            {(classes?.items ?? []).map((klass) => (
              <button
                key={klass.code}
                className="flex w-full items-start justify-between gap-3 px-3 py-2.5 text-left hover:bg-paper"
                onClick={() => classify.mutate({ classCode: klass.code })}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-2xs text-accent">{klass.code}</span>
                    <span className="truncate text-[13px] text-ink">{klass.name}</span>
                  </div>
                  <div className="mt-0.5 text-[10px] text-muted">
                    {klass.group} · {klass.features.length} features · {klass.features.filter((feature) => feature.required).length} required
                  </div>
                </div>
                <ChevronRight className="mt-1 h-3.5 w-3.5 shrink-0 text-line-strong" />
              </button>
            ))}
            {(classes?.items ?? []).length === 0 && (
              <div className="px-3 py-8 text-center text-2xs text-muted">No classes match “{classSearch}”.</div>
            )}
          </div>
        </div>
      </Modal>

      <Modal
        open={mergeOpen}
        onClose={() => setMergeOpen(false)}
        title="Review possible duplicates"
        description={`“${product.sku} · ${product.name}” stays the canonical record. Only the records you select are merged, and only after confirmation.`}
        width="xl"
        footer={
          <>
            <Button variant="ghost" onClick={() => setMergeOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              icon={<GitMerge className="h-3.5 w-3.5" />}
              disabled={mergeSelection.size === 0}
              loading={mergeDuplicates.isPending}
              onClick={() => mergeDuplicates.mutate()}
            >
              Merge {mergeSelection.size || ''} into this record
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="rounded-sm border border-warn/25 bg-warn-soft/40 px-3 py-2 text-2xs leading-4 text-warn">
            Source claims, attributes and classification move to this record. A conflicting value is kept with a conflict flag for review. The duplicate
            product row is deleted only after that move; the merge is recorded in the audit history.
          </div>
          {duplicatesLoading ? (
            <div className="space-y-2">
              {Array.from({ length: 3 }).map((_, index) => (
                <Skeleton key={index} className="h-16" />
              ))}
            </div>
          ) : duplicateCandidates.length === 0 ? (
            <EmptyState
              icon={<GitMerge className="h-5 w-5" />}
              title="No duplicates found"
              description="CatalogOS compares SKU, exact name and the GTIN/EAN identifier. Names alone are never enough to merge automatically."
            />
          ) : (
            <div className="max-h-[420px] space-y-2 overflow-y-auto">
              {duplicateCandidates.map((candidate) => {
                const canonicalValues = new Map(
                  product.attributes.map((attribute) => [
                    attribute.key,
                    `${attribute.value}${attribute.unit ? ` ${attribute.unit}` : ''}`.trim(),
                  ]),
                );
                const conflicts = candidate.attributes.filter((attribute) => {
                  const current = canonicalValues.get(attribute.key);
                  if (!current) return false;
                  const next = `${attribute.value}${attribute.unit ? ` ${attribute.unit}` : ''}`.trim();
                  return current !== next;
                });
                const checked = mergeSelection.has(candidate.id);
                return (
                  <label
                    key={candidate.id}
                    className={cn(
                      'flex cursor-pointer items-start gap-3 rounded-md border px-3 py-2.5 transition-colors',
                      checked ? 'border-accent/40 bg-accent-soft/40' : 'border-line bg-surface hover:border-ink/25',
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setMergeSelection((prev) => {
                          const next = new Set(prev);
                          if (next.has(candidate.id)) next.delete(candidate.id);
                          else next.add(candidate.id);
                          return next;
                        })
                      }
                      className="mt-1 h-3.5 w-3.5"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-2xs text-ink">{candidate.sku || '(no SKU)'}</span>
                        <span className="text-[13px] font-medium text-ink">{candidate.name}</span>
                        <StatusPill status={candidate.status} />
                        {candidate.matchingIdentifiers.map((identifier) => (
                          <Badge key={identifier} tone="info" className="font-mono uppercase">
                            {identifier}
                          </Badge>
                        ))}
                        {candidate.conflictCount > 0 && <Badge tone="danger">{candidate.conflictCount} conflicts</Badge>}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-2xs text-muted">
                        <span>{candidate.brand ?? 'No brand'}</span>
                        <span>·</span>
                        <span>{candidate.category ?? 'No category'}</span>
                        <span>·</span>
                        <span>{candidate.attributeCount} attributes</span>
                        <span>·</span>
                        <span>{candidate.sourceCount} claims</span>
                        <span>·</span>
                        <span>{candidate.completeness}% complete</span>
                      </div>
                      {conflicts.length > 0 && (
                        <div className="mt-1.5 rounded-sm border border-danger/20 bg-danger-soft/30 px-2 py-1 text-[10px] leading-4 text-danger">
                          Conflicting values kept for review:{' '}
                          {conflicts
                            .slice(0, 6)
                            .map((attribute) => attribute.label || attribute.key)
                            .join(', ')}
                          {conflicts.length > 6 ? ` +${conflicts.length - 6} more` : ''}
                        </div>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </div>
      </Modal>

      <ConfirmDialog
        open={confirmApprove}
        onClose={() => setConfirmApprove(false)}
        onConfirm={() => {
          patch.mutate({ status: 'approved' });
          setConfirmApprove(false);
        }}
        title="Approve this product record?"
        description={
          approvalBlockers.length > 0
            ? `Cannot approve for export yet. Resolve: ${approvalBlockers.join('; ')}.`
            : 'Approval confirms the data is accurate and ready for distributor export.'
        }
        confirmLabel="Approve product"
        tone="dark"
        loading={patch.isPending}
      />
    </div>
  );
}
