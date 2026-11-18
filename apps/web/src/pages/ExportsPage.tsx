import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Download,
  FileCode2,
  FileDown,
  FileSpreadsheet,
  FileText,
  Layers,
  Plus,
  Settings2,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type { CatalogueProject, ExportFormat, ExportJob, ExportTemplate } from '@catalogos/shared';
import { api, ApiError } from '@/lib/api';
import { cn, formatDateTime, formatRelative } from '@/lib/format';
import { toast } from '@/lib/toast';
import type { DashboardResponse, ExportError } from '@/lib/types';
import {
  Badge,
  Button,
  Callout,
  Card,
  CardHeader,
  EmptyState,
  Field,
  Input,
  Modal,
  PageHeader,
  Skeleton,
  StatusPill,
} from '@/components/ui';

const FORMATS: { value: ExportFormat; label: string; detail: string; icon: typeof FileSpreadsheet }[] = [
  { value: 'xlsx', label: 'Excel workbook', detail: 'Distributor price list, one sheet', icon: FileSpreadsheet },
  { value: 'csv', label: 'CSV', detail: 'PIM and ERP import, UTF-8', icon: FileText },
  { value: 'json', label: 'JSON', detail: 'API feed with nested specifications', icon: FileCode2 },
];

const TEMPLATE_COLUMNS: { column: string; source: string; attributeKey?: string; label: string }[] = [
  { column: 'SKU', source: 'field', attributeKey: 'sku', label: 'Manufacturer part number' },
  { column: 'Product name', source: 'field', attributeKey: 'name', label: 'Product name' },
  { column: 'Description', source: 'field', attributeKey: 'description', label: 'Long description' },
  { column: 'Brand', source: 'field', attributeKey: 'brand', label: 'Brand' },
  { column: 'Category', source: 'field', attributeKey: 'category', label: 'Category' },
  { column: 'ETIM class', source: 'classification', attributeKey: 'etim_class', label: 'ETIM classification' },
  { column: 'Specifications', source: 'attributes', label: 'All specifications (flattened)' },
  { column: 'Status', source: 'field', attributeKey: 'status', label: 'Approval status' },
];

export default function ExportsPage() {
  const { projectId = '' } = useParams();
  const queryClient = useQueryClient();
  const [format, setFormat] = useState<ExportFormat>('xlsx');
  const [templateId, setTemplateId] = useState('');
  const [templateOpen, setTemplateOpen] = useState(false);
  const [templateName, setTemplateName] = useState('');
  const [templateFormat, setTemplateFormat] = useState<ExportFormat>('xlsx');
  const [templateColumns, setTemplateColumns] = useState<string[]>(TEMPLATE_COLUMNS.map((column) => column.column));
  const [templateDefault, setTemplateDefault] = useState(false);
  const [blocked, setBlocked] = useState<{ message: string; errors: ExportError[]; fileName: string | null } | null>(null);
  const [errorJob, setErrorJob] = useState<ExportJob | null>(null);

  const { data: project } = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api<CatalogueProject>(`/api/projects/${projectId}`),
    enabled: Boolean(projectId),
  });

  const { data: dashboard } = useQuery({
    queryKey: ['dashboard', projectId],
    queryFn: () => api<DashboardResponse>(`/api/dashboard?projectId=${projectId}`),
    enabled: Boolean(projectId),
  });

  const { data: templates = [] } = useQuery({
    queryKey: ['export-templates'],
    queryFn: () => api<ExportTemplate[]>('/api/export-templates'),
  });

  const { data: exports, isLoading } = useQuery({
    queryKey: ['exports', projectId],
    queryFn: () => api<ExportJob[]>(`/api/exports?projectId=${projectId}`),
    enabled: Boolean(projectId),
  });

  const compatibleTemplates = templates.filter((template) => template.format === format);

  const runExport = useMutation({
    mutationFn: () =>
      api<ExportJob & { message: string }>('/api/exports', {
        method: 'POST',
        body: { projectId, format, templateId: templateId || null },
      }),
    onSuccess: (job) => {
      toast.success('Export generated', job.message);
      queryClient.invalidateQueries({ queryKey: ['exports', projectId] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
    onError: (error: Error) => {
      queryClient.invalidateQueries({ queryKey: ['exports', projectId] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      if (error instanceof ApiError && error.status === 422 && error.details) {
        const payload = error.details as Partial<ExportJob> & { message?: string };
        setBlocked({
          message: error.message,
          errors: (payload.errors as ExportError[]) ?? [],
          fileName: payload.errorReportFileName ?? null,
        });
      } else {
        toast.error('Export failed', error.message);
      }
    },
  });

  const createTemplate = useMutation({
    mutationFn: () =>
      api<ExportTemplate>('/api/export-templates', {
        method: 'POST',
        body: {
          name: templateName.trim(),
          format: templateFormat,
          mapping: TEMPLATE_COLUMNS.filter((column) => templateColumns.includes(column.column)).map(({ label, ...mapping }) => mapping),
          isDefault: templateDefault,
        },
      }),
    onSuccess: () => {
      toast.success('Export template saved', 'It is available for future exports in this workspace.');
      setTemplateOpen(false);
      setTemplateName('');
      setTemplateDefault(false);
      queryClient.invalidateQueries({ queryKey: ['export-templates'] });
    },
    onError: (error: Error) => toast.error('Could not save template', error.message),
  });

  const deleteTemplate = useMutation({
    mutationFn: (id: string) => api(`/api/export-templates/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('Template removed');
      setTemplateId('');
      queryClient.invalidateQueries({ queryKey: ['export-templates'] });
    },
    onError: (error: Error) => toast.error('Could not remove template', error.message),
  });

  const downloadFile = async (jobId: string, kind: 'download' | 'error-report') => {
    try {
      const result = await api<{ url: string; fileName: string }>(`/api/exports/${jobId}/${kind}`);
      const link = document.createElement('a');
      link.href = result.url;
      link.download = result.fileName;
      link.click();
    } catch (error) {
      toast.error('Download failed', (error as Error).message);
    }
  };

  const approved = dashboard?.approvedProducts ?? 0;
  const total = dashboard?.totalProducts ?? 0;
  const notApproved = Math.max(0, total - approved);
  const excludedProducts = (job: ExportJob) => new Set(job.errors.map((error) => error.entityId)).size;
  const activeTemplate = templates.find((template) => template.id === templateId) ?? null;
  const recent = exports ?? [];
  const blockedCount = recent.filter((job) => job.status === 'failed').length;

  const mappingPreview = useMemo(
    () => activeTemplate?.mapping.map((entry) => entry.column) ?? ['SKU', 'Product name', 'Description', 'Brand', 'Category', 'ETIM class', 'Specifications', 'Status'],
    [activeTemplate],
  );

  return (
    <div>
      <PageHeader
        eyebrow={
          <span className="flex items-center gap-1.5">
            <Link to={`/projects/${projectId}`} className="hover:text-accent">
              {project?.name ?? 'Catalogue project'}
            </Link>
            <ChevronRight className="h-3 w-3" /> Exports
          </span>
        }
        title="Publishing and exports"
        description="Generated files only contain approved products, approved attributes and approved classifications. Products with open critical issues are excluded and listed in a downloadable validation report."
        actions={
          <>
            <Button variant="secondary" icon={<Settings2 className="h-4 w-4" />} onClick={() => setTemplateOpen(true)}>
              New template
            </Button>
            <Button
              variant="dark"
              icon={<FileDown className="h-4 w-4" />}
              onClick={() => runExport.mutate()}
              loading={runExport.isPending}
              disabled={total === 0}
            >
              Generate {format.toUpperCase()}
            </Button>
          </>
        }
        meta={
          <>
            <Badge tone={notApproved === 0 && total > 0 ? 'success' : 'warning'} dot>
              {approved} approved · {notApproved} not approved
            </Badge>
            {blockedCount > 0 && (
              <Badge tone="danger" dot>
                {blockedCount} blocked export{blockedCount === 1 ? '' : 's'}
              </Badge>
            )}
          </>
        }
      />

      <div className="grid gap-3 lg:grid-cols-[1.5fr_1fr]">
        <Card>
          <CardHeader monoLabel="Export builder" title="Choose a format" description="Format and template determine the file structure. Validation always runs before generation." />
          <div className="grid gap-2 p-4 sm:grid-cols-3">
            {FORMATS.map((item) => {
              const active = format === item.value;
              return (
                <button
                  key={item.value}
                  onClick={() => setFormat(item.value)}
                  className={cn(
                    'flex flex-col items-start gap-2 rounded-md border p-3 text-left transition-colors',
                    active ? 'border-ink bg-ink/[0.03] shadow-card' : 'border-line bg-surface hover:border-ink/30',
                  )}
                >
                  <span
                    className={cn(
                      'flex h-8 w-8 items-center justify-center rounded-sm border',
                      active ? 'border-accent/30 bg-accent-soft text-accent' : 'border-line bg-paper text-muted',
                    )}
                  >
                    <item.icon className="h-4 w-4" />
                  </span>
                  <span className="text-[13px] font-medium text-ink">{item.label}</span>
                  <span className="text-[10px] leading-4 text-muted">{item.detail}</span>
                </button>
              );
            })}
          </div>

          <div className="space-y-3 border-t border-line px-4 py-4">
            <Field
              label="Export template"
              hint={
                compatibleTemplates.length === 0
                  ? 'No saved template for this format. The standard catalogue columns are used.'
                  : 'Templates are shared across the workspace.'
              }
              htmlFor="export-template"
            >
              <div className="flex items-center gap-2">
                <select
                  id="export-template"
                  value={templateId}
                  onChange={(event) => setTemplateId(event.target.value)}
                  className="field h-9 flex-1 cursor-pointer"
                >
                  <option value="">Standard catalogue columns</option>
                  {compatibleTemplates.map((template) => (
                    <option key={template.id} value={template.id}>
                      {template.name}
                      {template.isDefault ? ' (default)' : ''}
                    </option>
                  ))}
                </select>
                {activeTemplate && (
                  <Button variant="ghost" size="icon" aria-label="Delete template" onClick={() => deleteTemplate.mutate(activeTemplate.id)}>
                    <Trash2 className="h-3.5 w-3.5 text-danger/70" />
                  </Button>
                )}
              </div>
            </Field>

            <div className="rounded-sm border border-line bg-paper/60 px-3 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="label-mono flex items-center gap-1.5">
                  <Layers className="h-3 w-3" /> Columns ({mappingPreview.length})
                </div>
                <span className="font-mono text-[10px] text-muted">
                  {approved}/{total} products exportable
                </span>
              </div>
              <div className="mt-2 flex flex-wrap gap-1">
                {mappingPreview.map((column) => (
                  <span key={column} className="rounded-sm border border-line bg-surface px-1.5 py-0.5 font-mono text-[10px] text-ink-soft">
                    {column}
                  </span>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-2xs text-muted">
                {notApproved > 0
                  ? `${notApproved} product(s) will be checked and excluded with a validation report.`
                  : 'All products are approved. Unapproved attributes and classifications are left out.'}
              </span>
              <Button variant="dark" onClick={() => runExport.mutate()} loading={runExport.isPending} disabled={total === 0}>
                Generate export
              </Button>
            </div>
          </div>
        </Card>

        <div className="space-y-3">
          <Card>
            <CardHeader monoLabel="Policy" title="Publishing gate" />
            <div className="space-y-2.5 px-4 py-4">
              {[
                { label: 'Product status is approved', ok: approved > 0, value: `${approved} approved` },
                { label: 'No open critical issues', ok: (dashboard?.criticalIssues ?? 0) === 0, value: `${dashboard?.criticalIssues ?? 0} affected` },
                { label: 'Only approved attributes included', ok: true, value: 'others omitted' },
                { label: 'Only approved classifications included', ok: true, value: 'others omitted' },
                { label: 'Source traceability retained', ok: true, value: 'always on' },
              ].map((check) => (
                <div key={check.label} className="flex items-center gap-2.5">
                  {check.ok ? (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-signal" />
                  ) : (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warn" />
                  )}
                  <span className="min-w-0 flex-1 text-[13px] text-ink-soft">{check.label}</span>
                  <span className="shrink-0 font-mono text-[10px] text-muted">{check.value}</span>
                </div>
              ))}
            </div>
            <div className="border-t border-line px-4 py-3">
              <Callout tone="info" title="Exports are reproducible">
                Each job records the format, template, product count and excluded records. Download the error report to hand corrections back to the data owner.
              </Callout>
            </div>
          </Card>

          <Card>
            <CardHeader monoLabel="Templates" title="Saved layouts" actions={<Badge tone="neutral">{templates.length}</Badge>} />
            {templates.length === 0 ? (
              <div className="px-4 py-5 text-2xs leading-5 text-muted">
                No saved templates yet. Create one to control which columns distributors receive.
              </div>
            ) : (
              <ul className="divide-y divide-line">
                {templates.map((template) => (
                  <li key={template.id} className="flex items-center gap-2 px-4 py-2.5">
                    <span className="flex h-6 w-6 items-center justify-center rounded-sm border border-line bg-paper font-mono text-[9px] uppercase text-muted">
                      {template.format}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] text-ink">{template.name}</div>
                      <div className="font-mono text-[10px] text-muted">{template.mapping.length} columns</div>
                    </div>
                    {template.isDefault && <Badge tone="success">default</Badge>}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </div>

      <Card className="mt-3">
        <CardHeader
          monoLabel="History"
          title="Export jobs"
          description="Files are stored with short-lived signed links. Validation reports list every excluded product and reason."
        />
        {isLoading ? (
          <div className="space-y-2 p-4">
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
          </div>
        ) : recent.length === 0 ? (
          <EmptyState
            icon={<FileDown className="h-5 w-5" />}
            title="No exports yet"
            description="Approve products, then generate the first distributor file."
            action={
              <Button variant="dark" onClick={() => runExport.mutate()} disabled={total === 0}>
                Generate {format.toUpperCase()}
              </Button>
            }
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[900px] border-collapse text-left">
              <thead>
                <tr className="border-b border-line bg-paper/60">
                  {['Created', 'Format', 'Status', 'Products', 'Excluded', 'Files', ''].map((heading) => (
                    <th key={heading} className="px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-muted">
                      {heading}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {recent.map((job) => (
                  <tr key={job.id} className="hover:bg-paper/50">
                    <td className="whitespace-nowrap px-4 py-3 text-2xs text-ink-soft">
                      {formatDateTime(job.createdAt)}
                      <div className="font-mono text-[10px] text-muted">{formatRelative(job.createdAt)}</div>
                    </td>
                    <td className="px-4 py-3">
                      <span className="font-mono text-2xs uppercase text-ink">{job.format}</span>
                    </td>
                    <td className="px-4 py-3">
                      <StatusPill status={job.status} />
                      {job.errorMessage && <p className="mt-1 max-w-[260px] text-[10px] leading-4 text-danger">{job.errorMessage}</p>}
                    </td>
                    <td className="px-4 py-3 font-mono text-2xs text-ink-soft">{job.productCount}</td>
                    <td className="px-4 py-3">
                      {job.errors.length > 0 ? (
                        <button className="font-mono text-2xs text-warn hover:underline" onClick={() => setErrorJob(job)}>
                          {excludedProducts(job)} excluded
                        </button>
                      ) : (
                        <span className="font-mono text-2xs text-muted">0</span>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap items-center gap-1">
                        {job.status === 'succeeded' && (
                          <Button size="sm" variant="secondary" icon={<Download className="h-3.5 w-3.5" />} onClick={() => downloadFile(job.id, 'download')}>
                            Download
                          </Button>
                        )}
                        {job.errorReportFileName && (
                          <Button size="sm" variant="ghost" icon={<FileText className="h-3.5 w-3.5" />} onClick={() => downloadFile(job.id, 'error-report')}>
                            Errors
                          </Button>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right">
                      {job.errors.length > 0 && (
                        <button onClick={() => setErrorJob(job)} aria-label="Inspect excluded products" className="text-muted hover:text-accent">
                          <ChevronRight className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal
        open={templateOpen}
        onClose={() => setTemplateOpen(false)}
        title="New export template"
        description="Choose the columns distributors receive. Specifications are flattened into a single semicolon-separated column."
        width="lg"
        footer={
          <>
            <Button variant="ghost" onClick={() => setTemplateOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="dark"
              onClick={() => createTemplate.mutate()}
              loading={createTemplate.isPending}
              disabled={templateName.trim().length < 2 || templateColumns.length === 0}
            >
              Save template
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Template name" required htmlFor="template-name">
              <Input id="template-name" value={templateName} onChange={(event) => setTemplateName(event.target.value)} placeholder="Distributor standard" autoFocus />
            </Field>
            <Field label="Default format" htmlFor="template-format">
              <select
                id="template-format"
                value={templateFormat}
                onChange={(event) => setTemplateFormat(event.target.value as ExportFormat)}
                className="field h-9 cursor-pointer"
              >
                {FORMATS.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <div>
            <div className="mb-1.5 text-[13px] font-medium text-ink-soft">Columns</div>
            <div className="grid gap-1 sm:grid-cols-2">
              {TEMPLATE_COLUMNS.map((column) => {
                const locked = column.column === 'SKU';
                const checked = templateColumns.includes(column.column);
                return (
                  <label
                    key={column.column}
                    className={cn(
                      'flex items-center gap-2 rounded-sm border px-2.5 py-1.5 text-[13px]',
                      checked ? 'border-line-strong bg-paper/60' : 'border-line bg-surface',
                      locked && 'opacity-70',
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={locked}
                      onChange={() =>
                        setTemplateColumns((prev) =>
                          prev.includes(column.column) ? prev.filter((value) => value !== column.column) : [...prev, column.column],
                        )
                      }
                      className="h-3.5 w-3.5"
                    />
                    <span className="flex-1 text-ink-soft">{column.label}</span>
                    <span className="font-mono text-[10px] text-muted">{column.column}</span>
                  </label>
                );
              })}
            </div>
          </div>
          <label className="flex items-center gap-2 text-[13px] text-ink-soft">
            <input type="checkbox" checked={templateDefault} onChange={(event) => setTemplateDefault(event.target.checked)} className="h-3.5 w-3.5" />
            Use as the workspace default template
          </label>
        </div>
      </Modal>

      <Modal
        open={Boolean(blocked)}
        onClose={() => setBlocked(null)}
        title="Export blocked"
        description={blocked?.message}
        width="lg"
        footer={
          <>
            {blocked?.fileName && (
              <Button variant="secondary" icon={<FileText className="h-3.5 w-3.5" />} onClick={() => recent[0] && downloadFile(recent[0].id, 'error-report')}>
                Download error report
              </Button>
            )}
            <Button variant="dark" onClick={() => setBlocked(null)}>
              Close
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Callout tone="danger" title="Nothing passed the publishing gate">
            Products must be approved and free of open critical issues. Resolve the findings below, then generate the export again.
          </Callout>
          <div className="max-h-[300px] divide-y divide-line overflow-y-auto rounded-sm border border-line">
            {(blocked?.errors ?? []).slice(0, 100).map((error, index) => (
              <div key={`${error.entityId}-${index}`} className="px-3 py-2">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-2xs text-ink">{error.sku}</span>
                  {error.field && <Badge tone="neutral">{error.field}</Badge>}
                  <Badge tone="danger">{error.severity}</Badge>
                </div>
                <p className="mt-0.5 text-2xs leading-4 text-muted">{error.message}</p>
              </div>
            ))}
            {(blocked?.errors ?? []).length === 0 && <div className="px-3 py-6 text-center text-2xs text-muted">No detailed errors were returned.</div>}
          </div>
        </div>
      </Modal>

      <Modal
        open={Boolean(errorJob)}
        onClose={() => setErrorJob(null)}
        title="Excluded products"
        description={errorJob ? `${excludedProducts(errorJob)} product(s) were left out of this export, with ${errorJob.errors.length} finding(s).` : undefined}
        width="lg"
        footer={
          <>
            {errorJob && (
              <Button variant="secondary" icon={<Download className="h-3.5 w-3.5" />} onClick={() => downloadFile(errorJob.id, 'error-report')}>
                Download CSV
              </Button>
            )}
            <Button variant="ghost" onClick={() => setErrorJob(null)}>
              Close
            </Button>
          </>
        }
      >
        <div className="max-h-[360px] divide-y divide-line overflow-y-auto rounded-sm border border-line">
          {(errorJob?.errors ?? []).slice(0, 200).map((error, index) => (
            <div key={`${error.entityId}-${index}`} className="px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-2xs text-ink">{error.sku}</span>
                {error.field && <Badge tone="neutral">{error.field}</Badge>}
                <Badge tone={error.severity === 'critical' ? 'danger' : 'warning'}>{error.severity}</Badge>
              </div>
              <p className="mt-0.5 text-2xs leading-4 text-muted">{error.message}</p>
            </div>
          ))}
        </div>
      </Modal>

      <div className="mt-3 flex items-start gap-2 rounded-md border border-dashed border-line-strong bg-surface/60 px-4 py-3 text-2xs leading-5 text-muted">
        <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-signal" />
        <span>
          Exported files contain only approved products, attributes and classifications, and only values that exist in your source documents or were verified by
          a reviewer. Unapproved attributes and classifications are omitted, not estimated. Missing technical data is exported as an empty field.
        </span>
      </div>

      <div className="mt-3 flex justify-end">
        <Link to={`/projects/${projectId}/validation`} className="text-2xs font-medium text-accent hover:underline">
          Resolve remaining validation issues <ChevronRight className="ml-0.5 inline h-3 w-3" />
        </Link>
      </div>
    </div>
  );
}
