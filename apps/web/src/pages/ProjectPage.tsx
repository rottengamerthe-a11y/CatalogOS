import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowRight,
  Boxes,
  CheckCircle2,
  Clock,
  Download,
  FileDown,
  FileSpreadsheet,
  FileText,
  Loader2,
  Play,
  RefreshCw,
  RotateCcw,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import type { CatalogueProject, UploadedFile } from '@catalogos/shared';
import { api } from '@/lib/api';
import { cn, formatBytes, formatRelative } from '@/lib/format';
import { toast } from '@/lib/toast';
import type { JobWithFile, ValidationSummaryResponse } from '@/lib/types';
import { UploadPanel } from '@/components/UploadPanel';
import {
  Badge,
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  EmptyState,
  PageHeader,
  Skeleton,
  StatusPill,
} from '@/components/ui';

function Stat({ label, value, detail, tone }: { label: string; value: string | number; detail?: string; tone?: 'danger' | 'success' }) {
  return (
    <div>
      <div className="label-mono">{label}</div>
      <div className={cn('mt-1 font-mono text-xl leading-none', tone === 'danger' ? 'text-danger' : tone === 'success' ? 'text-signal' : 'text-ink')}>
        {value}
      </div>
      {detail && <div className="mt-1 text-2xs text-muted">{detail}</div>}
    </div>
  );
}

export default function ProjectPage() {
  const { projectId = '' } = useParams();
  const queryClient = useQueryClient();
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<UploadedFile | null>(null);

  const { data: project, isLoading: projectLoading } = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api<CatalogueProject>(`/api/projects/${projectId}`),
    enabled: Boolean(projectId),
  });

  const { data: files = [], isLoading: filesLoading } = useQuery({
    queryKey: ['files', projectId],
    queryFn: () => api<UploadedFile[]>(`/api/projects/${projectId}/files`),
    enabled: Boolean(projectId),
    refetchInterval: (query) =>
      (query.state.data ?? []).some((file) => file.status === 'queued' || file.status === 'processing') ? 2500 : false,
  });

  const { data: summary } = useQuery({
    queryKey: ['validation-summary', projectId],
    queryFn: () => api<ValidationSummaryResponse>(`/api/projects/${projectId}/validation-summary`),
    enabled: Boolean(projectId),
  });

  const jobsQuery = useQuery({
    queryKey: ['jobs', projectId],
    queryFn: () => api<JobWithFile[]>(`/api/projects/${projectId}/jobs`),
    enabled: Boolean(projectId),
    refetchInterval: (query) =>
      (query.state.data ?? []).some((job) => job.status === 'queued' || job.status === 'processing') ? 2000 : false,
  });
  const jobs = jobsQuery.data ?? [];

  const jobByFile = useMemo(() => {
    const map = new Map<string, JobWithFile>();
    for (const job of jobs) if (!map.has(job.fileId)) map.set(job.fileId, job);
    return map;
  }, [jobs]);

  const processed = files.filter((file) => file.status === 'processed').length;
  const failed = files.filter((file) => file.status === 'failed').length;
  const active = files.filter((file) => file.status === 'queued' || file.status === 'processing').length;
  const totalIssues = (summary?.issues ?? []).reduce((sum, issue) => sum + issue.n, 0);
  const criticalIssues = (summary?.issues ?? [])
    .filter((issue) => issue.severity === 'critical')
    .reduce((sum, issue) => sum + issue.n, 0);
  const evidence = summary?.evidence ?? { verified: 0, unverified: 0, conflict: 0, approved: 0, rejected: 0 };
  const productStats = summary?.products ?? { total: 0, needs_review: 0, approved: 0, potential_duplicates: 0 };

  const invalidateProjectData = () => {
    queryClient.invalidateQueries({ queryKey: ['files', projectId] });
    queryClient.invalidateQueries({ queryKey: ['jobs', projectId] });
    queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    queryClient.invalidateQueries({ queryKey: ['projects'] });
    queryClient.invalidateQueries({ queryKey: ['dashboard'] });
    queryClient.invalidateQueries({ queryKey: ['validation-summary', projectId] });
    queryClient.invalidateQueries({ queryKey: ['validation'] });
    queryClient.invalidateQueries({ queryKey: ['usage'] });
  };

  const startProcessing = useMutation({
    mutationFn: (fileId: string) => api(`/api/files/${fileId}/process`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Processing queued', 'The document job will start shortly.');
      invalidateProjectData();
    },
    onError: (error: Error) => toast.error('Could not queue processing', error.message),
  });

  const retryJob = useMutation({
    mutationFn: (jobId: string) => api(`/api/jobs/${jobId}/retry`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Job re-queued', 'Processing will run again with the stored original.');
      invalidateProjectData();
    },
    onError: (error: Error) => toast.error('Could not retry job', error.message),
  });

  const deleteFile = useMutation({
    mutationFn: (fileId: string) => api(`/api/files/${fileId}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('Source file removed', 'Products already extracted from it are kept.');
      setDeleteTarget(null);
      invalidateProjectData();
    },
    onError: (error: Error) => toast.error('Could not remove file', error.message),
  });

  const archive = useMutation({
    mutationFn: () => api(`/api/projects/${projectId}`, { method: 'PATCH', body: { status: 'archived' } }),
    onSuccess: () => {
      toast.success('Project archived', 'You can still inspect its products and exports.');
      setArchiveOpen(false);
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      queryClient.invalidateQueries({ queryKey: ['project', projectId] });
    },
    onError: (error: Error) => toast.error('Could not archive project', error.message),
  });

  const download = async (fileId: string) => {
    try {
      const result = await api<{ url: string; fileName: string }>(`/api/files/${fileId}/download`);
      const link = document.createElement('a');
      link.href = result.url;
      link.download = result.fileName;
      link.click();
    } catch (error) {
      toast.error('Download failed', (error as Error).message);
    }
  };

  if (projectLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-20 w-1/2" />
        <div className="grid gap-3 lg:grid-cols-2">
          <Skeleton className="h-56" />
          <Skeleton className="h-56" />
        </div>
      </div>
    );
  }

  if (!project) {
    return (
      <Card>
        <EmptyState
          title="Project not found"
          description="This project does not exist in your workspace, or you no longer have access to it."
          action={
            <Link to="/projects">
              <Button variant="secondary">Back to projects</Button>
            </Link>
          }
        />
      </Card>
    );
  }

  return (
    <div>
      <PageHeader
        eyebrow={
          <span className="flex items-center gap-2">
            Catalogue project
            <Badge tone={project.status === 'active' ? 'success' : 'neutral'} dot>
              {project.status}
            </Badge>
          </span>
        }
        title={project.name}
        description={project.description ?? 'No description yet. Add one under project settings.'}
        actions={
          <>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setArchiveOpen(true)}
              disabled={project.status === 'archived'}
            >
              Archive project
            </Button>
            <Link to={`/projects/${project.id}/exports`}>
              <Button variant="secondary" icon={<FileDown className="h-4 w-4" />}>
                Export
              </Button>
            </Link>
            <Link to={`/projects/${project.id}/products`}>
              <Button variant="dark" icon={<Boxes className="h-4 w-4" />}>
                Review products
              </Button>
            </Link>
          </>
        }
        meta={
          <>
            <span className="text-2xs text-muted">
              {project.productCount} products · {project.fileCount} source files · updated {formatRelative(project.updatedAt)}
            </span>
            {criticalIssues > 0 && (
              <Badge tone="danger" dot>
                {criticalIssues} critical issue{criticalIssues === 1 ? '' : 's'}
              </Badge>
            )}
            {totalIssues === 0 && files.length > 0 && (
              <Badge tone="success" dot>
                No open validation issues
              </Badge>
            )}
          </>
        }
      />

      <div className="grid gap-3 lg:grid-cols-[1.55fr_1fr]">
        <Card>
          <CardHeader
            monoLabel="Ingestion"
            title="Add source documents"
            description="Spreadsheets, datasheets, PDFs and ZIP archives. Originals are stored unchanged for traceability."
          />
          <div className="p-4">
            <UploadPanel projectId={project.id} />
          </div>
        </Card>

        <Card>
          <CardHeader monoLabel="Readiness" title="Processing status" />
          <div className="grid grid-cols-2 gap-4 px-4 py-4 sm:grid-cols-4 lg:grid-cols-2">
            <Stat label="Products" value={project.productCount} detail="extracted records" />
            <Stat label="Source files" value={files.length} detail={`${processed} processed`} />
            <Stat
              label="In queue"
              value={active}
              detail={active > 0 ? 'extraction running' : 'nothing processing'}
              tone={active > 0 ? undefined : 'success'}
            />
            <Stat
              label="Open issues"
              value={totalIssues}
              detail={criticalIssues > 0 ? `${criticalIssues} critical` : 'no critical issues'}
              tone={criticalIssues > 0 ? 'danger' : 'success'}
            />
          </div>
          <div className="border-t border-line px-4 py-3">
            <div className="flex items-center justify-between">
              <span className="label-mono">Evidence</span>
              <span className="font-mono text-[10px] text-muted">{productStats.needs_review} product(s) awaiting review</span>
            </div>
            <div className="mt-2 grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-2">
              {[
                { label: 'Verified', value: evidence.verified, tone: 'info' as const },
                { label: 'Needs review', value: evidence.unverified, tone: 'warning' as const },
                { label: 'Conflicting', value: evidence.conflict, tone: 'danger' as const },
                { label: 'Approved', value: evidence.approved, tone: 'success' as const },
                { label: 'Potential duplicates', value: productStats.potential_duplicates, tone: 'warning' as const },
              ].map((item) => (
                <div key={item.label} className="flex items-center justify-between rounded-sm border border-line px-2 py-1">
                  <span className="text-2xs text-muted">{item.label}</span>
                  <Badge tone={item.value > 0 ? item.tone : 'neutral'}>{item.value}</Badge>
                </div>
              ))}
            </div>
          </div>
          <div className="space-y-2 border-t border-line px-4 py-3">
            <Link
              to={`/projects/${project.id}/validation`}
              className="group flex items-center justify-between rounded-sm border border-line bg-paper/60 px-3 py-2 text-[13px] hover:border-ink/30"
            >
              <span className="flex items-center gap-2 text-ink-soft">
                <AlertTriangle className="h-3.5 w-3.5 text-muted" />
                Open the validation queue
              </span>
              <ArrowRight className="h-3.5 w-3.5 text-line-strong group-hover:text-accent" />
            </Link>
            <Link
              to={`/projects/${project.id}/products?evidence=conflict`}
              className="group flex items-center justify-between rounded-sm border border-line bg-paper/60 px-3 py-2 text-[13px] hover:border-ink/30"
            >
              <span className="flex items-center gap-2 text-ink-soft">
                <FileText className="h-3.5 w-3.5 text-muted" />
                Review evidence and conflicts
              </span>
              <ArrowRight className="h-3.5 w-3.5 text-line-strong group-hover:text-accent" />
            </Link>
            <Link
              to={`/projects/${project.id}/classification`}
              className="group flex items-center justify-between rounded-sm border border-line bg-paper/60 px-3 py-2 text-[13px] hover:border-ink/30"
            >
              <span className="flex items-center gap-2 text-ink-soft">
                <CheckCircle2 className="h-3.5 w-3.5 text-muted" />
                ETIM classification
              </span>
              <ArrowRight className="h-3.5 w-3.5 text-line-strong group-hover:text-accent" />
            </Link>
            {failed > 0 && (
              <div className="flex items-start gap-2 rounded-sm border border-danger/20 bg-danger-soft px-3 py-2 text-2xs text-danger">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                {failed} file{failed === 1 ? '' : 's'} failed to process. Open the row below for the error.
              </div>
            )}
          </div>
        </Card>
      </div>

      <Card className="mt-3">
        <CardHeader
          monoLabel="Source files"
          title="Documents and processing jobs"
          description="Every extracted value points back to one of these files."
          actions={
            <Button variant="ghost" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={invalidateProjectData}>
              Refresh
            </Button>
          }
        />
        {filesLoading ? (
          <div className="space-y-2 p-4">
            <Skeleton className="h-10" />
            <Skeleton className="h-10" />
          </div>
        ) : files.length === 0 ? (
          <EmptyState
            icon={<UploadCloud className="h-5 w-5" />}
            title="No source documents yet"
            description="Upload an XLSX, XLS, or CSV price list, or a PDF datasheet to start extraction."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[880px] border-collapse text-left">
              <thead>
                <tr className="border-b border-line bg-paper/60">
                  {['File', 'Size', 'Uploaded', 'Processing', 'Metadata', ''].map((heading) => (
                    <th key={heading} className="px-4 py-2 text-left font-mono text-[10px] uppercase tracking-[0.12em] text-muted">
                      {heading}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {files.map((file) => {
                  const job = jobByFile.get(file.id);
                  const busy = file.status === 'queued' || file.status === 'processing';
                  const Icon = file.fileName.toLowerCase().endsWith('.pdf') ? FileText : FileSpreadsheet;
                  return (
                    <tr key={file.id} className="group align-top hover:bg-paper/50">
                      <td className="px-4 py-3">
                        <div className="flex items-start gap-2.5">
                          <Icon className="mt-0.5 h-4 w-4 shrink-0 text-muted" />
                          <div className="min-w-0">
                            <div className="truncate text-[13px] font-medium text-ink" title={file.fileName}>
                              {file.fileName}
                            </div>
                            <div className="font-mono text-[10px] text-muted">{file.checksum.slice(0, 12)}</div>
                          </div>
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 font-mono text-2xs text-muted">{formatBytes(file.sizeBytes)}</td>
                      <td className="whitespace-nowrap px-4 py-3 text-2xs text-muted">{formatRelative(file.createdAt)}</td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap items-center gap-2">
                          {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" /> : null}
                          <StatusPill status={file.status} />
                          {job?.status === 'completed' &&
                            (job.stats?.outcomeKind === 'zero_products' ||
                              job.stats?.recognized === false ||
                              (job.stats?.productsCreated ?? 0) +
                                (job.stats?.productsUpdated ?? 0) +
                                (job.stats?.productsUnchanged ?? 0) ===
                                0) && (
                              <span className="inline-flex items-center rounded-md border border-warn/25 bg-warn-soft px-2 py-0.5 font-mono text-[10px] font-medium text-warn">
                                zero products
                              </span>
                            )}
                          {job?.status === 'completed' &&
                            job.stats?.outcomeKind !== 'zero_products' &&
                            (job.stats?.reviewRequired || (job.stats?.warnings?.length ?? 0) > 0) && (
                              <span className="inline-flex items-center rounded-md border border-warn/25 bg-warn-soft px-2 py-0.5 font-mono text-[10px] font-medium text-warn">
                                needs review
                              </span>
                            )}
                        </div>
                        {job && job.status === 'processing' && (
                          <div className="mt-1.5 w-40">
                            <div className="h-1 overflow-hidden rounded-full bg-ink/[0.07]">
                              <div className="h-full bg-accent transition-[width]" style={{ width: `${job.progress}%` }} />
                            </div>
                            <div className="mt-1 font-mono text-[10px] text-muted">
                              {job.stage} · {Math.round(job.progress)}%
                            </div>
                          </div>
                        )}
                        {job && job.status === 'queued' && (
                          <div className="mt-1 flex items-center gap-1 font-mono text-[10px] text-muted">
                            <Clock className="h-3 w-3" /> waiting for worker
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        {file.status === 'failed' ? (
                          <p className="max-w-[300px] text-2xs leading-4 text-danger">{file.errorMessage ?? job?.error ?? 'Processing failed'}</p>
                        ) : job?.stats && job.status === 'completed' ? (
                          <div className="space-y-0.5 text-2xs text-muted">
                            <div className="font-mono text-ink-soft">
                              {job.stats.format ? job.stats.format.toUpperCase() : 'Document'}
                              {job.stats.pages ? ` · ${job.stats.pages} page${job.stats.pages === 1 ? '' : 's'}` : ''}
                              {job.stats.sheetNames?.length
                                ? ` · ${job.stats.sheetNames.length} sheet${job.stats.sheetNames.length === 1 ? '' : 's'}`
                                : ''}
                              {job.stats.rowCount != null ? ` · ${job.stats.rowCount} rows` : ''}
                              {job.stats.columnCount != null ? ` · ${job.stats.columnCount} columns` : ''}
                            </div>
                            {job.stats.sheetNames?.length ? (
                              <div className="max-w-[300px] truncate" title={job.stats.sheetNames.join(', ')}>
                                Sheets: {job.stats.sheetNames.join(', ')}
                              </div>
                            ) : null}
                            {(job.stats.productsCreated != null || job.stats.productsUpdated != null) && (
                              <div className="font-mono text-2xs text-ink-soft">
                                {job.stats.productsCreated ?? 0} created · {job.stats.productsUpdated ?? 0} updated
                                {job.stats.conflicts ? ` · ${job.stats.conflicts} conflicts` : ''}
                                {job.stats.unverifiedFields ? ` · ${job.stats.unverifiedFields} need review` : ''}
                                {job.stats.aiUsed ? ` · ${job.stats.provider ?? 'AI'} assisted` : ''}
                              </div>
                            )}
                            {job.stats.usage && job.stats.usage.totalTokens > 0 && (
                              <div className="font-mono text-[10px] text-muted">
                                {job.stats.usage.requests} AI request(s) · {job.stats.usage.totalTokens} tokens
                              </div>
                            )}
                            {((job.stats.productsCreated ?? 0) +
                              (job.stats.productsUpdated ?? 0) +
                              (job.stats.productsUnchanged ?? 0) ===
                              0 ||
                              job.stats.outcomeKind === 'zero_products' ||
                              job.stats.recognized === false) && (
                              <div className="text-2xs font-medium text-warn">
                                No product records were recognised. Manual review or XLSX/CSV upload is required.
                              </div>
                            )}
                            {job.stats.outcomeKind === 'partial_with_warnings' && (
                              <div className="text-2xs font-medium text-warn">
                                Partial extraction — manual review required; extracted records may be incomplete.
                              </div>
                            )}
                            {(job.stats.warnings ?? []).length > 0 && (
                              <ul className="max-w-[360px] list-disc space-y-0.5 pl-4 text-warn">
                                {(job.stats.warnings ?? []).map((w, idx) => (
                                  <li key={idx} className="break-words">
                                    {w}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </div>
                        ) : (
                          <span className="text-2xs text-muted">—</span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            title="Download original"
                            aria-label={`Download ${file.fileName}`}
                            onClick={() => download(file.id)}
                          >
                            <Download className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            title="Process again"
                            aria-label={`Process ${file.fileName} again`}
                            loading={startProcessing.isPending && startProcessing.variables === file.id}
                            onClick={() => startProcessing.mutate(file.id)}
                          >
                            <Play className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            title="Retry last job"
                            aria-label={`Retry last job for ${file.fileName}`}
                            disabled={!job || job.status === 'queued' || job.status === 'processing'}
                            loading={retryJob.isPending && retryJob.variables === job?.id}
                            onClick={() => job && retryJob.mutate(job.id)}
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            title="Remove file"
                            aria-label={`Remove ${file.fileName}`}
                            onClick={() => setDeleteTarget(file)}
                          >
                            <Trash2 className="h-3.5 w-3.5 text-danger/70" />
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
      </Card>

      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        <Card>
          <CardHeader
            monoLabel="Issues by rule"
            title="Where validation fails"
            actions={
              <Link to={`/projects/${project.id}/validation`} className="text-2xs font-medium text-accent hover:underline">
                Open queue
              </Link>
            }
          />
          {(summary?.issues ?? []).length === 0 ? (
            <EmptyState
              icon={<CheckCircle2 className="h-5 w-5" />}
              title="No open validation issues"
              description="Every extracted product passes the active validation rules."
            />
          ) : (
            <ul className="divide-y divide-line">
              {summary!.issues.slice(0, 7).map((issue) => (
                <li key={`${issue.severity}-${issue.rule_code}`} className="flex items-center gap-3 px-4 py-2.5">
                  <span
                    className={cn(
                      'h-1.5 w-1.5 shrink-0 rounded-full',
                      issue.severity === 'critical' ? 'bg-danger' : issue.severity === 'warning' ? 'bg-warn' : 'bg-info',
                    )}
                  />
                  <span className="min-w-0 flex-1 truncate font-mono text-2xs text-ink-soft">{issue.rule_code}</span>
                  <Badge tone={issue.severity === 'critical' ? 'danger' : issue.severity === 'warning' ? 'warning' : 'info'}>
                    {issue.severity}
                  </Badge>
                  <span className="w-8 shrink-0 text-right font-mono text-2xs text-ink">{issue.n}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card>
          <CardHeader monoLabel="Audit trail" title="Latest processing jobs" />
          {jobs.length === 0 ? (
            <EmptyState icon={<Clock className="h-5 w-5" />} title="No jobs yet" description="Upload a file to create the first extraction job." />
          ) : (
            <ul className="divide-y divide-line">
              {jobs.slice(0, 7).map((job) => (
                <li key={job.id} className="flex items-center gap-3 px-4 py-2.5">
                  <StatusPill status={job.status} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] text-ink">{job.fileName}</div>
                    <div className="font-mono text-[10px] text-muted">
                      {job.stage} · {job.finishedAt ? formatRelative(job.finishedAt) : formatRelative(job.createdAt)}
                    </div>
                  </div>
                  {job.error && <span className="max-w-[180px] truncate text-2xs text-danger">{job.error}</span>}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <ConfirmDialog
        open={archiveOpen}
        onClose={() => setArchiveOpen(false)}
        onConfirm={() => archive.mutate()}
        title="Archive this catalogue project?"
        description="Archived projects stay readable, but no new files or exports should be created. You can reactivate it later."
        confirmLabel="Archive project"
        tone="dark"
        loading={archive.isPending}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && deleteFile.mutate(deleteTarget.id)}
        title="Remove this source file?"
        description={`"${deleteTarget?.fileName ?? ''}" will be removed from storage. Products already extracted from it are kept, but their source reference will no longer open.`}
        confirmLabel="Remove file"
        loading={deleteFile.isPending}
      />
    </div>
  );
}
