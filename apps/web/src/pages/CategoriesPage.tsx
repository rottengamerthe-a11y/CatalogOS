import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronRight,
  FolderPlus,
  FolderTree,
  Layers,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import type {
  AttributeTemplate,
  CategoryAttributeRecord,
  CategoryAttributeType,
  CategoryScheme,
  CategoryTreeNode,
} from '@catalogos/shared';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { cn } from '@/lib/format';
import { toast } from '@/lib/toast';
import type {
  ApplyTemplateResponse,
  AttributeTemplatesResponse,
  CategoryAttributesResponse,
  CategoryTreeResponse,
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
  PageHeader,
  Select,
  Skeleton,
  Textarea,
} from '@/components/ui';

const SCHEMES: { value: CategoryScheme; label: string }[] = [
  { value: 'custom', label: 'Custom taxonomy' },
  { value: 'etim', label: 'ETIM (reserved)' },
  { value: 'other', label: 'Other standard' },
];

const DATA_TYPES: CategoryAttributeType[] = ['string', 'number', 'boolean', 'enum'];

interface FlatNode {
  node: CategoryTreeNode;
  depth: number;
}

function flatten(nodes: CategoryTreeNode[], depth = 0): FlatNode[] {
  const rows: FlatNode[] = [];
  for (const node of nodes) {
    rows.push({ node, depth });
    rows.push(...flatten(node.children, depth + 1));
  }
  return rows;
}

function collectIds(node: CategoryTreeNode): Set<string> {
  const ids = new Set<string>([node.id]);
  for (const child of node.children) {
    for (const id of collectIds(child)) ids.add(id);
  }
  return ids;
}

interface CategoryDraft {
  name: string;
  parentId: string;
  description: string;
  scheme: CategoryScheme;
  externalCode: string;
  sortOrder: string;
}

const EMPTY_CATEGORY: CategoryDraft = {
  name: '',
  parentId: '',
  description: '',
  scheme: 'custom',
  externalCode: '',
  sortOrder: '',
};

interface AttributeDraft {
  key: string;
  label: string;
  dataType: CategoryAttributeType;
  unit: string;
  required: boolean;
  enumValues: string;
  helpText: string;
}

const EMPTY_ATTRIBUTE: AttributeDraft = {
  key: '',
  label: '',
  dataType: 'string',
  unit: '',
  required: false,
  enumValues: '',
  helpText: '',
};

function parseEnumValues(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export default function CategoriesPage() {
  const queryClient = useQueryClient();
  const { hasRole, isInternal } = useAuth();
  const canManage = !isInternal && hasRole('owner', 'admin');

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [categoryModal, setCategoryModal] = useState<{ open: boolean; mode: 'create' | 'edit' }>({
    open: false,
    mode: 'create',
  });
  const [categoryDraft, setCategoryDraft] = useState<CategoryDraft>(EMPTY_CATEGORY);
  const [attributeOpen, setAttributeOpen] = useState(false);
  const [attributeDraft, setAttributeDraft] = useState<AttributeDraft>(EMPTY_ATTRIBUTE);
  const [applyOpen, setApplyOpen] = useState(false);
  const [applyTemplateId, setApplyTemplateId] = useState('');
  const [applyOverwrite, setApplyOverwrite] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<CategoryTreeNode | null>(null);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [templateName, setTemplateName] = useState('');
  const [templateDescription, setTemplateDescription] = useState('');
  const [templateRows, setTemplateRows] = useState<AttributeDraft[]>([{ ...EMPTY_ATTRIBUTE }]);
  const [deleteTemplateId, setDeleteTemplateId] = useState<string | null>(null);

  const { data: tree, isLoading } = useQuery({
    queryKey: ['categories'],
    queryFn: () => api<CategoryTreeResponse>('/api/categories'),
  });
  const nodes = tree?.items ?? [];
  const flat = useMemo(() => flatten(nodes), [nodes]);
  const selected = flat.find((entry) => entry.node.id === selectedId)?.node ?? null;

  useEffect(() => {
    if (!selectedId && flat.length > 0) setSelectedId(flat[0]!.node.id);
  }, [flat, selectedId]);

  useEffect(() => {
    if (selectedId && !flat.some((entry) => entry.node.id === selectedId)) {
      setSelectedId(flat[0]?.node.id ?? null);
    }
  }, [flat, selectedId]);

  const { data: attributeData, isLoading: attributesLoading } = useQuery({
    queryKey: ['category-attributes', selectedId],
    queryFn: () => api<CategoryAttributesResponse>(`/api/categories/${selectedId}/attributes`),
    enabled: Boolean(selectedId),
  });
  const attributes = attributeData?.items ?? [];

  const { data: templateData } = useQuery({
    queryKey: ['attribute-templates'],
    queryFn: () => api<AttributeTemplatesResponse>('/api/attribute-templates'),
  });
  const templates = templateData?.items ?? [];

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['categories'] });
    queryClient.invalidateQueries({ queryKey: ['category-attributes'] });
    queryClient.invalidateQueries({ queryKey: ['attribute-templates'] });
    queryClient.invalidateQueries({ queryKey: ['products'] });
  };

  const saveCategory = useMutation({
    mutationFn: () => {
      const body = {
        name: categoryDraft.name.trim(),
        parentId: categoryDraft.parentId || null,
        description: categoryDraft.description.trim() || null,
        scheme: categoryDraft.scheme,
        externalCode: categoryDraft.externalCode.trim() || null,
        sortOrder: categoryDraft.sortOrder ? Number(categoryDraft.sortOrder) : undefined,
      };
      if (categoryModal.mode === 'create') {
        return api<{ id: string }>('/api/categories', { method: 'POST', body });
      }
      return api(`/api/categories/${selectedId}`, { method: 'PATCH', body });
    },
    onSuccess: (result) => {
      toast.success(
        categoryModal.mode === 'create' ? 'Category created' : 'Category updated',
        'The taxonomy change is recorded in the audit log.',
      );
      if (categoryModal.mode === 'create' && result && typeof result === 'object' && 'id' in result) {
        setSelectedId((result as { id: string }).id);
      }
      setCategoryModal({ open: false, mode: 'create' });
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not save category', error.message),
  });

  const deleteCategory = useMutation({
    mutationFn: (id: string) => api(`/api/categories/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('Category deleted');
      setDeleteTarget(null);
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not delete category', error.message),
  });

  const saveAttribute = useMutation({
    mutationFn: () =>
      api<CategoryAttributeRecord>(`/api/categories/${selectedId}/attributes`, {
        method: 'POST',
        body: {
          key: attributeDraft.key.trim(),
          label: attributeDraft.label.trim(),
          dataType: attributeDraft.dataType,
          unit: attributeDraft.unit.trim() || null,
          required: attributeDraft.required,
          enumValues: parseEnumValues(attributeDraft.enumValues),
          helpText: attributeDraft.helpText.trim() || null,
        },
      }),
    onSuccess: () => {
      toast.success('Attribute definition saved', 'New products in this category inherit the requirement.');
      setAttributeOpen(false);
      setAttributeDraft(EMPTY_ATTRIBUTE);
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not save attribute', error.message),
  });

  const deleteAttribute = useMutation({
    mutationFn: (attributeId: string) =>
      api(`/api/categories/${selectedId}/attributes/${attributeId}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('Attribute definition removed');
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not remove attribute', error.message),
  });

  const applyTemplate = useMutation({
    mutationFn: () =>
      api<ApplyTemplateResponse>(`/api/categories/${selectedId}/apply-template`, {
        method: 'POST',
        body: { templateId: applyTemplateId, overwrite: applyOverwrite },
      }),
    onSuccess: (result) => {
      toast.success(
        `${result.applied} attribute definition${result.applied === 1 ? '' : 's'} applied`,
        result.skipped > 0 ? `${result.skipped} already existed and ${applyOverwrite ? 'were replaced' : 'were kept'}.` : undefined,
      );
      setApplyOpen(false);
      setApplyTemplateId('');
      setApplyOverwrite(false);
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not apply template', error.message),
  });

  const createTemplate = useMutation({
    mutationFn: () =>
      api<AttributeTemplate>('/api/attribute-templates', {
        method: 'POST',
        body: {
          name: templateName.trim(),
          description: templateDescription.trim() || null,
          attributes: templateRows
            .filter((row) => row.key.trim() && row.label.trim())
            .map((row) => ({
              key: row.key.trim(),
              label: row.label.trim(),
              dataType: row.dataType,
              unit: row.unit.trim() || null,
              required: row.required,
              enumValues: parseEnumValues(row.enumValues),
              helpText: row.helpText.trim() || null,
            })),
        },
      }),
    onSuccess: () => {
      toast.success('Attribute template saved', 'Apply it to any category in the tree.');
      setTemplateOpen(false);
      setTemplateName('');
      setTemplateDescription('');
      setTemplateRows([{ ...EMPTY_ATTRIBUTE }]);
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not save template', error.message),
  });

  const deleteTemplate = useMutation({
    mutationFn: (id: string) => api(`/api/attribute-templates/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('Template removed');
      setDeleteTemplateId(null);
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not remove template', error.message),
  });

  const openCreate = (parentId = '') => {
    setCategoryDraft({ ...EMPTY_CATEGORY, parentId });
    setCategoryModal({ open: true, mode: 'create' });
  };

  const openEdit = () => {
    if (!selected) return;
    setCategoryDraft({
      name: selected.name,
      parentId: selected.parentId ?? '',
      description: selected.description ?? '',
      scheme: selected.scheme,
      externalCode: selected.externalCode ?? '',
      sortOrder: String(selected.sortOrder ?? 0),
    });
    setCategoryModal({ open: true, mode: 'edit' });
  };

  const parentExcluded = selected ? collectIds(selected) : new Set<string>();
  const parentOptions = flat.filter((entry) => !parentExcluded.has(entry.node.id));

  const templateAttributeCount = templateRows.filter((row) => row.key.trim() && row.label.trim()).length;

  return (
    <div>
      <PageHeader
        eyebrow="Workspace"
        title="Category taxonomy"
        description="Maintain a hierarchical, organisation-scoped taxonomy with reusable attribute templates. Categories carry a scheme and optional external code so a licensed ETIM dataset can be attached later without inventing codes."
        actions={
          canManage ? (
            <Button variant="dark" icon={<FolderPlus className="h-4 w-4" />} onClick={() => openCreate()}>
              New category
            </Button>
          ) : undefined
        }
        meta={
          <>
            <span className="font-mono text-2xs text-muted">{flat.length} categories</span>
            <span className="font-mono text-2xs text-muted">{templates.length} templates</span>
            {!canManage && <Badge tone="neutral">Read only</Badge>}
          </>
        }
      />

      <div className="grid gap-3 lg:grid-cols-[1fr_1.55fr]">
        <Card>
          <CardHeader
            monoLabel="Hierarchy"
            title="Category tree"
            actions={<Badge tone="neutral">{flat.length}</Badge>}
          />
          {isLoading ? (
            <div className="space-y-2 p-4">
              {Array.from({ length: 6 }).map((_, index) => (
                <Skeleton key={index} className="h-8" />
              ))}
            </div>
          ) : flat.length === 0 ? (
            <EmptyState
              icon={<FolderTree className="h-5 w-5" />}
              title="No categories yet"
              description="Create a root category, then add children for product families. Attributes defined on a parent are inherited by its descendants."
              action={
                canManage ? (
                  <Button variant="dark" onClick={() => openCreate()}>
                    Create the first category
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <ul className="max-h-[640px] divide-y divide-line overflow-y-auto">
              {flat.map(({ node, depth }) => {
                const active = node.id === selectedId;
                return (
                  <li key={node.id}>
                    <button
                      onClick={() => setSelectedId(node.id)}
                      className={cn(
                        'group flex w-full items-center gap-2 px-3 py-2 text-left transition-colors',
                        active ? 'bg-accent-soft/60' : 'hover:bg-paper/60',
                      )}
                      style={{ paddingLeft: 12 + depth * 16 }}
                    >
                      <FolderTree className={cn('h-3.5 w-3.5 shrink-0', active ? 'text-accent' : 'text-muted')} />
                      <span className={cn('min-w-0 flex-1 truncate text-[13px]', active ? 'font-medium text-ink' : 'text-ink-soft')}>
                        {node.name}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-muted">{node.productCount}</span>
                      {node.requiredAttributeCount > 0 && (
                        <span className="shrink-0 rounded-sm bg-warn-soft px-1 font-mono text-[9px] text-warn">
                          {node.requiredAttributeCount} req
                        </span>
                      )}
                      <ChevronRight className={cn('h-3 w-3 shrink-0', active ? 'text-accent' : 'text-line-strong')} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        <div className="space-y-3">
          {selected ? (
            <Card>
              <CardHeader
                monoLabel="Selected category"
                title={selected.path}
                description={selected.description ?? 'No description recorded.'}
                actions={
                  canManage ? (
                    <>
                      <Button variant="ghost" size="icon" aria-label="Edit category" onClick={openEdit}>
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="Delete category"
                        onClick={() => setDeleteTarget(selected)}
                      >
                        <Trash2 className="h-3.5 w-3.5 text-danger/70" />
                      </Button>
                    </>
                  ) : undefined
                }
              />
              <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
                <Badge tone="neutral">{selected.scheme}</Badge>
                {selected.externalCode && (
                  <Badge tone="info" className="font-mono">
                    {selected.externalCode}
                  </Badge>
                )}
                {selected.templateId && <Badge tone="accent">template applied</Badge>}
                <span className="font-mono text-[10px] text-muted">{selected.productCount} products</span>
                <span className="font-mono text-[10px] text-muted">{selected.requiredAttributeCount} required attributes</span>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                <div>
                  <div className="text-[13px] font-medium text-ink-soft">Attribute definitions</div>
                  <div className="text-2xs text-muted">
                    Required attributes are validated per product. Inherited definitions come from ancestor categories.
                  </div>
                </div>
                {canManage && (
                  <div className="flex items-center gap-1.5">
                    {templates.length > 0 && (
                      <Button variant="secondary" size="sm" icon={<Layers className="h-3.5 w-3.5" />} onClick={() => setApplyOpen(true)}>
                        Apply template
                      </Button>
                    )}
                    <Button
                      variant="dark"
                      size="sm"
                      icon={<Plus className="h-3.5 w-3.5" />}
                      onClick={() => {
                        setAttributeDraft(EMPTY_ATTRIBUTE);
                        setAttributeOpen(true);
                      }}
                    >
                      Add attribute
                    </Button>
                  </div>
                )}
              </div>

              {attributesLoading ? (
                <div className="space-y-2 px-4 pb-4">
                  {Array.from({ length: 4 }).map((_, index) => (
                    <Skeleton key={index} className="h-8" />
                  ))}
                </div>
              ) : attributes.length === 0 ? (
                <div className="border-t border-line px-4 py-8 text-center text-2xs text-muted">
                  No attribute definitions yet. Add one here or apply a reusable template.
                </div>
              ) : (
                <div className="overflow-x-auto border-t border-line">
                  <table className="w-full min-w-[640px] border-collapse text-left">
                    <thead>
                      <tr className="border-b border-line bg-paper/60">
                        {['Attribute', 'Type', 'Unit', 'Requirement', 'Source', ''].map((heading) => (
                          <th key={heading} className="px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-muted">
                            {heading}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {attributes.map((attribute) => (
                        <tr key={attribute.id}>
                          <td className="px-4 py-2.5">
                            <div className="text-[13px] text-ink">{attribute.label}</div>
                            <div className="font-mono text-[10px] text-muted">{attribute.key}</div>
                            {attribute.helpText && <div className="mt-0.5 max-w-[320px] text-[10px] text-muted">{attribute.helpText}</div>}
                          </td>
                          <td className="px-4 py-2.5">
                            <Badge tone="neutral">{attribute.dataType}</Badge>
                            {attribute.dataType === 'enum' && attribute.enumValues.length > 0 && (
                              <div className="mt-1 font-mono text-[10px] text-muted">{attribute.enumValues.join(' / ')}</div>
                            )}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-2xs text-ink-soft">{attribute.unit ?? '—'}</td>
                          <td className="px-4 py-2.5">
                            {attribute.required ? <Badge tone="warning">required</Badge> : <span className="text-2xs text-muted">optional</span>}
                          </td>
                          <td className="px-4 py-2.5">
                            {attribute.inherited ? <Badge tone="info">inherited</Badge> : <span className="text-2xs text-muted">local</span>}
                          </td>
                          <td className="px-4 py-2.5 text-right">
                            {canManage && !attribute.inherited && (
                              <Button
                                variant="ghost"
                                size="icon"
                                aria-label={`Remove ${attribute.label}`}
                                onClick={() => deleteAttribute.mutate(attribute.id)}
                                loading={deleteAttribute.isPending && deleteAttribute.variables === attribute.id}
                              >
                                <Trash2 className="h-3.5 w-3.5 text-danger/70" />
                              </Button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          ) : (
            <Card>
              <EmptyState
                icon={<FolderTree className="h-5 w-5" />}
                title="Select a category"
                description="Choose a category in the tree to review its attribute definitions."
              />
            </Card>
          )}
        </div>
      </div>

      <Card className="mt-3">
        <CardHeader
          monoLabel="Reusable definitions"
          title="Attribute templates"
          description="Templates are shared across the organisation. Applying one copies its definitions into a category; nothing is applied automatically."
          actions={
            canManage ? (
              <Button variant="secondary" size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setTemplateOpen(true)}>
                New template
              </Button>
            ) : undefined
          }
        />
        {templates.length === 0 ? (
          <div className="px-4 py-6 text-2xs text-muted">
            No templates yet. Group commonly requested attributes (voltage, current, IP rating) into a template and reuse it.
          </div>
        ) : (
          <ul className="divide-y divide-line">
            {templates.map((template) => (
              <li key={template.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm border border-line bg-paper text-muted">
                  <Layers className="h-3.5 w-3.5" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-medium text-ink">{template.name}</div>
                  <div className="truncate text-2xs text-muted">
                    {template.description ?? `${template.attributes.length} attribute definitions`}
                  </div>
                </div>
                <Badge tone="neutral">{template.attributes.length} attributes</Badge>
                {canManage && (
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Delete ${template.name}`}
                    onClick={() => setDeleteTemplateId(template.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5 text-danger/70" />
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Modal
        open={categoryModal.open}
        onClose={() => setCategoryModal({ open: false, mode: 'create' })}
        title={categoryModal.mode === 'create' ? 'New category' : 'Edit category'}
        description="Categories are scoped to your organisation. A product can keep the manufacturer's wording while linking to a structured category."
        width="lg"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCategoryModal({ open: false, mode: 'create' })}>
              Cancel
            </Button>
            <Button
              variant="dark"
              onClick={() => saveCategory.mutate()}
              loading={saveCategory.isPending}
              disabled={!categoryDraft.name.trim()}
            >
              {categoryModal.mode === 'create' ? 'Create category' : 'Save changes'}
            </Button>
          </>
        }
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" required htmlFor="category-name">
            <Input
              id="category-name"
              value={categoryDraft.name}
              onChange={(event) => setCategoryDraft({ ...categoryDraft, name: event.target.value })}
              placeholder="e.g. Circuit breakers"
              autoFocus
            />
          </Field>
          <Field label="Parent category" htmlFor="category-parent" hint="Leave empty to create a root category.">
            <Select
              id="category-parent"
              value={categoryDraft.parentId}
              onChange={(event) => setCategoryDraft({ ...categoryDraft, parentId: event.target.value })}
            >
              <option value="">Root category</option>
              {parentOptions.map((entry) => (
                <option key={entry.node.id} value={entry.node.id}>
                  {'— '.repeat(entry.depth)}
                  {entry.node.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Scheme" htmlFor="category-scheme" hint="ETIM is reserved for a licensed dataset; no codes are invented here.">
            <Select
              id="category-scheme"
              value={categoryDraft.scheme}
              onChange={(event) => setCategoryDraft({ ...categoryDraft, scheme: event.target.value as CategoryScheme })}
            >
              {SCHEMES.map((scheme) => (
                <option key={scheme.value} value={scheme.value}>
                  {scheme.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="External code" htmlFor="category-external" hint="Optional identifier from an external standard.">
            <Input
              id="category-external"
              value={categoryDraft.externalCode}
              onChange={(event) => setCategoryDraft({ ...categoryDraft, externalCode: event.target.value })}
              placeholder="Not assigned"
              className="font-mono text-[13px]"
            />
          </Field>
          <Field label="Sort order" htmlFor="category-sort">
            <Input
              id="category-sort"
              type="number"
              min={0}
              value={categoryDraft.sortOrder}
              onChange={(event) => setCategoryDraft({ ...categoryDraft, sortOrder: event.target.value })}
              placeholder="0"
            />
          </Field>
          <Field label="Description" htmlFor="category-description" className="sm:col-span-2">
            <Textarea
              id="category-description"
              value={categoryDraft.description}
              onChange={(event) => setCategoryDraft({ ...categoryDraft, description: event.target.value })}
              placeholder="What belongs in this category?"
              className="min-h-[72px]"
            />
          </Field>
        </div>
      </Modal>

      <Modal
        open={attributeOpen}
        onClose={() => setAttributeOpen(false)}
        title="Add an attribute definition"
        description="Required definitions raise a validation issue on every product in this category that lacks a value. Values are never fabricated."
        width="lg"
        footer={
          <>
            <Button variant="ghost" onClick={() => setAttributeOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="dark"
              onClick={() => saveAttribute.mutate()}
              loading={saveAttribute.isPending}
              disabled={!attributeDraft.key.trim() || !attributeDraft.label.trim()}
            >
              Save definition
            </Button>
          </>
        }
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Attribute key" required htmlFor="attribute-key" hint="Lower-case letters, digits and underscores.">
            <Input
              id="attribute-key"
              value={attributeDraft.key}
              onChange={(event) => setAttributeDraft({ ...attributeDraft, key: event.target.value })}
              placeholder="breaking_capacity"
              className="font-mono text-[13px]"
              autoFocus
            />
          </Field>
          <Field label="Label" required htmlFor="attribute-label">
            <Input
              id="attribute-label"
              value={attributeDraft.label}
              onChange={(event) => setAttributeDraft({ ...attributeDraft, label: event.target.value })}
              placeholder="Breaking capacity"
            />
          </Field>
          <Field label="Data type" htmlFor="attribute-type">
            <Select
              id="attribute-type"
              value={attributeDraft.dataType}
              onChange={(event) => setAttributeDraft({ ...attributeDraft, dataType: event.target.value as CategoryAttributeType })}
            >
              {DATA_TYPES.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Unit" htmlFor="attribute-unit" hint="Recommended unit for consistent values.">
            <Input
              id="attribute-unit"
              value={attributeDraft.unit}
              onChange={(event) => setAttributeDraft({ ...attributeDraft, unit: event.target.value })}
              placeholder="kA"
              className="font-mono"
            />
          </Field>
          {attributeDraft.dataType === 'enum' && (
            <Field
              label="Allowed values"
              htmlFor="attribute-enum"
              className="sm:col-span-2"
              hint="Comma-separated. Validation rejects values outside this list."
            >
              <Input
                id="attribute-enum"
                value={attributeDraft.enumValues}
                onChange={(event) => setAttributeDraft({ ...attributeDraft, enumValues: event.target.value })}
                placeholder="C, D, K, Z"
              />
            </Field>
          )}
          <Field label="Help text" htmlFor="attribute-help" className="sm:col-span-2">
            <Textarea
              id="attribute-help"
              value={attributeDraft.helpText}
              onChange={(event) => setAttributeDraft({ ...attributeDraft, helpText: event.target.value })}
              placeholder="Explain how to verify this value from a datasheet."
              className="min-h-[64px]"
            />
          </Field>
          <label className="flex items-center gap-2 text-[13px] text-ink-soft sm:col-span-2">
            <input
              type="checkbox"
              checked={attributeDraft.required}
              onChange={(event) => setAttributeDraft({ ...attributeDraft, required: event.target.checked })}
              className="h-3.5 w-3.5"
            />
            Required for every product in this category
          </label>
        </div>
      </Modal>

      <Modal
        open={applyOpen}
        onClose={() => setApplyOpen(false)}
        title="Apply an attribute template"
        description="Choose a reusable template. Existing local definitions are kept unless you explicitly allow overwriting."
        footer={
          <>
            <Button variant="ghost" onClick={() => setApplyOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="dark"
              onClick={() => applyTemplate.mutate()}
              loading={applyTemplate.isPending}
              disabled={!applyTemplateId}
            >
              Apply template
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="Template" required htmlFor="apply-template">
            <Select id="apply-template" value={applyTemplateId} onChange={(event) => setApplyTemplateId(event.target.value)}>
              <option value="">Select a template…</option>
              {templates.map((template) => (
                <option key={template.id} value={template.id}>
                  {template.name} ({template.attributes.length} attributes)
                </option>
              ))}
            </Select>
          </Field>
          <label className="flex items-start gap-2 text-[13px] text-ink-soft">
            <input
              type="checkbox"
              checked={applyOverwrite}
              onChange={(event) => setApplyOverwrite(event.target.checked)}
              className="mt-0.5 h-3.5 w-3.5"
            />
            Overwrite existing local definitions with the template values
          </label>
        </div>
      </Modal>

      <Modal
        open={templateOpen}
        onClose={() => setTemplateOpen(false)}
        title="New attribute template"
        description="A template is a reusable list of definitions. Define it once, then apply it to categories."
        width="xl"
        footer={
          <>
            <Button variant="ghost" onClick={() => setTemplateOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="dark"
              onClick={() => createTemplate.mutate()}
              loading={createTemplate.isPending}
              disabled={!templateName.trim() || templateAttributeCount === 0}
            >
              Save template
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Template name" required htmlFor="template-name">
              <Input id="template-name" value={templateName} onChange={(event) => setTemplateName(event.target.value)} placeholder="Breaker essentials" autoFocus />
            </Field>
            <Field label="Description" htmlFor="template-description">
              <Input
                id="template-description"
                value={templateDescription}
                onChange={(event) => setTemplateDescription(event.target.value)}
                placeholder="Common LV breaker specifications"
              />
            </Field>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-[13px] font-medium text-ink-soft">Attribute definitions</span>
              <Button
                variant="secondary"
                size="sm"
                icon={<Plus className="h-3.5 w-3.5" />}
                onClick={() => setTemplateRows((prev) => [...prev, { ...EMPTY_ATTRIBUTE }])}
              >
                Add definition
              </Button>
            </div>
            <div className="space-y-2">
              {templateRows.map((row, index) => (
                <div key={index} className="rounded-sm border border-line bg-paper/40 p-2.5">
                  <div className="grid gap-2 sm:grid-cols-[1fr_1fr_120px_90px_auto]">
                    <Input
                      value={row.key}
                      onChange={(event) =>
                        setTemplateRows((prev) => prev.map((item, i) => (i === index ? { ...item, key: event.target.value } : item)))
                      }
                      placeholder="key"
                      aria-label={`Definition ${index + 1} key`}
                      className="font-mono text-[13px]"
                    />
                    <Input
                      value={row.label}
                      onChange={(event) =>
                        setTemplateRows((prev) => prev.map((item, i) => (i === index ? { ...item, label: event.target.value } : item)))
                      }
                      placeholder="Label"
                      aria-label={`Definition ${index + 1} label`}
                    />
                    <Select
                      value={row.dataType}
                      onChange={(event) =>
                        setTemplateRows((prev) =>
                          prev.map((item, i) => (i === index ? { ...item, dataType: event.target.value as CategoryAttributeType } : item)),
                        )
                      }
                      aria-label={`Definition ${index + 1} type`}
                      className="h-9"
                    >
                      {DATA_TYPES.map((type) => (
                        <option key={type} value={type}>
                          {type}
                        </option>
                      ))}
                    </Select>
                    <Input
                      value={row.unit}
                      onChange={(event) =>
                        setTemplateRows((prev) => prev.map((item, i) => (i === index ? { ...item, unit: event.target.value } : item)))
                      }
                      placeholder="unit"
                      aria-label={`Definition ${index + 1} unit`}
                      className="font-mono text-[13px]"
                    />
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove definition ${index + 1}`}
                      disabled={templateRows.length === 1}
                      onClick={() => setTemplateRows((prev) => prev.filter((_, i) => i !== index))}
                    >
                      <Trash2 className="h-3.5 w-3.5 text-danger/70" />
                    </Button>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-3">
                    <label className="flex items-center gap-1.5 text-2xs text-ink-soft">
                      <input
                        type="checkbox"
                        checked={row.required}
                        onChange={(event) =>
                          setTemplateRows((prev) => prev.map((item, i) => (i === index ? { ...item, required: event.target.checked } : item)))
                        }
                        className="h-3 w-3"
                      />
                      Required
                    </label>
                    {row.dataType === 'enum' && (
                      <Input
                        value={row.enumValues}
                        onChange={(event) =>
                          setTemplateRows((prev) => prev.map((item, i) => (i === index ? { ...item, enumValues: event.target.value } : item)))
                        }
                        placeholder="Allowed values, comma-separated"
                        aria-label={`Definition ${index + 1} allowed values`}
                        className="h-7 max-w-[280px] text-2xs"
                      />
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && deleteCategory.mutate(deleteTarget.id)}
        title={`Delete “${deleteTarget?.name ?? 'category'}”?`}
        description="Products linked to this category are detached; their manufacturer category text is kept. Categories with children cannot be deleted until the children are moved or removed."
        confirmLabel="Delete category"
        loading={deleteCategory.isPending}
      />

      <ConfirmDialog
        open={Boolean(deleteTemplateId)}
        onClose={() => setDeleteTemplateId(null)}
        onConfirm={() => deleteTemplateId && deleteTemplate.mutate(deleteTemplateId)}
        title="Delete this attribute template?"
        description="Categories that already received the definitions keep them. The template itself is removed from the workspace."
        confirmLabel="Delete template"
        loading={deleteTemplate.isPending}
      />
    </div>
  );
}
