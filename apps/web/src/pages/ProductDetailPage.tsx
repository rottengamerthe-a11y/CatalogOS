import { useEffect, useState } from 'react';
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
import type { ClassificationMapping, ProductSource, ProductStatus } from '@catalogos/shared';
import { api } from '@/lib/api';
import { cn, formatDateTime, formatRelative, titleCase } from '@/lib/format';
import { toast } from '@/lib/toast';
import type { EtimClassItem, ProductDetailResponse } from '@/lib/types';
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

export default function ProductDetailPage() {
  const { projectId = '', productId = '' } = useParams();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<TabKey>('attributes');
  const [confirmApprove, setConfirmApprove] = useState(false);
  const [addAttributeOpen, setAddAttributeOpen] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [attributeDraft, setAttributeDraft] = useState({ value: '', unit: '' });
  const [newAttribute, setNewAttribute] = useState({ key: '', value: '', unit: '' });
  const [classPickerOpen, setClassPickerOpen] = useState(false);
  const [classSearch, setClassSearch] = useState('');
  const [core, setCore] = useState({ sku: '', name: '', brand: '', category: '', description: '' });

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
      brand: product.brand ?? '',
      category: product.category ?? '',
      description: product.description ?? '',
    });
  }, [product?.id, product?.updatedAt]);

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

  const saveCore = () => {
    if (!product) return;
    const body: Record<string, unknown> = {};
    if (core.sku !== product.sku) body.sku = core.sku.trim();
    if (core.name !== product.name) body.name = core.name.trim();
    if ((core.brand || null) !== product.brand) body.brand = core.brand.trim() || null;
    if ((core.category || null) !== product.category) body.category = core.category.trim() || null;
    if ((core.description || null) !== product.description) body.description = core.description.trim() || null;
    if (Object.keys(body).length === 0) {
      toast.info('Nothing to save', 'No product fields were changed.');
      return;
    }
    patch.mutate(body);
  };

  const saveAttribute = (key: string) => {
    patch.mutate({ attributes: [{ key, value: attributeDraft.value, unit: attributeDraft.unit || null }] });
    setEditingKey(null);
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
  const missingKeys = new Set(product.missingRequired);
  const existingKeys = new Set(product.attributes.map((attribute) => attribute.key));
  const addable = product.allowedAttributes.filter((definition) => !existingKeys.has(definition.key));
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
            {product.brand && <Badge tone="neutral">{product.brand}</Badge>}
            {product.category && <Badge tone="neutral">{product.category}</Badge>}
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
            <Field label="Product name" required htmlFor="product-name">
              <Input id="product-name" value={core.name} onChange={(event) => setCore({ ...core, name: event.target.value })} />
            </Field>
            <Field label="Brand" htmlFor="product-brand">
              <Input id="product-brand" value={core.brand} onChange={(event) => setCore({ ...core, brand: event.target.value })} placeholder="Not extracted" />
            </Field>
            <Field label="Category" htmlFor="product-category">
              <Input id="product-category" value={core.category} onChange={(event) => setCore({ ...core, category: event.target.value })} placeholder="Not extracted" />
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
                <table className="w-full min-w-[860px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-line bg-paper/60">
                      {['Attribute', 'Value', 'Confidence', 'Status', 'Source', ''].map((heading) => (
                        <th key={heading} className="px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-muted">
                          {heading}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {[...grouped.entries()].map(([group, attributes]) => [
                      <tr key={`group-${group}`} className="border-b border-line bg-paper/80">
                        <td colSpan={6} className="px-4 py-1.5 font-mono text-[10px] uppercase tracking-[0.14em] text-muted">
                          {group}
                        </td>
                      </tr>,
                      ...attributes.map((attribute) => {
                        const editing = editingKey === attribute.key;
                        return (
                          <tr key={attribute.id} className={cn('border-b border-line/70', missingKeys.has(attribute.key) && 'bg-warn-soft/30')}>
                            <td className="px-4 py-2.5">
                              <div className="text-[13px] text-ink">{attribute.label}</div>
                              <div className="font-mono text-[10px] text-muted">{attribute.key}</div>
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
                                  <Button variant="ghost" size="icon" onClick={() => saveAttribute(attribute.key)} aria-label="Save attribute">
                                    <Check className="h-3.5 w-3.5 text-signal" />
                                  </Button>
                                  <Button variant="ghost" size="icon" onClick={() => setEditingKey(null)} aria-label="Cancel edit">
                                    <X className="h-3.5 w-3.5" />
                                  </Button>
                                </div>
                              ) : (
                                <span className="font-mono text-[13px] text-ink">
                                  {attribute.value}
                                  {attribute.unit ? <span className="ml-1 text-muted">{attribute.unit}</span> : null}
                                </span>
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
                              <Badge tone={attribute.status === 'approved' ? 'success' : attribute.status === 'suggested' ? 'warning' : 'neutral'}>
                                {attribute.status}
                              </Badge>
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
                                  </div>
                                </div>
                              ) : (
                                <span className="text-2xs text-muted">Manual entry</span>
                              )}
                            </td>
                            <td className="px-4 py-2.5 text-right">
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={() => {
                                  setEditingKey(attribute.key);
                                  setAttributeDraft({ value: attribute.value, unit: attribute.unit ?? '' });
                                }}
                                aria-label={`Edit ${attribute.label}`}
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </Button>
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
              Each reference records the exact sheet, row, cell or PDF page a value came from. Raw source values are kept verbatim.
            </div>
            {product.sources.length === 0 ? (
              <EmptyState icon={<FileText className="h-5 w-5" />} title="No source references" description="This product was created manually or its source was removed." />
            ) : (
              <div className="overflow-x-auto border-t border-line">
                <table className="w-full min-w-[760px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-line bg-paper/60">
                      {['File', 'Locator', 'Field', 'Raw value', 'Confidence'].map((heading) => (
                        <th key={heading} className="px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-muted">
                          {heading}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {product.sources.map((source) => (
                      <tr key={source.id}>
                        <td className="px-4 py-2.5 text-[13px] text-ink">{source.fileName ?? source.fileId.slice(0, 8)}</td>
                        <td className="px-4 py-2.5 font-mono text-2xs text-ink-soft">{locatorLabel(source.locator as Record<string, unknown>) ?? '—'}</td>
                        <td className="px-4 py-2.5 font-mono text-2xs text-muted">{source.field ?? '—'}</td>
                        <td className="max-w-[280px] truncate px-4 py-2.5 font-mono text-2xs text-ink-soft">{source.rawValue ?? '—'}</td>
                        <td className="px-4 py-2.5 font-mono text-2xs text-muted">{Math.round(source.confidence * 100)}%</td>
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
                patch.mutate({ attributes: [{ key: newAttribute.key, value: newAttribute.value.trim(), unit: newAttribute.unit || null }] });
                setAddAttributeOpen(false);
                setNewAttribute({ key: '', value: '', unit: '' });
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
                setNewAttribute({ key: event.target.value, value: '', unit: definition?.unit ?? '' });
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

      <ConfirmDialog
        open={confirmApprove}
        onClose={() => setConfirmApprove(false)}
        onConfirm={() => {
          patch.mutate({ status: 'approved' });
          setConfirmApprove(false);
        }}
        title="Approve this product record?"
        description="Approval confirms the data is accurate and ready for distributor export. Critical validation issues should be resolved first."
        confirmLabel="Approve product"
        tone="dark"
        loading={patch.isPending}
      />
    </div>
  );
}
