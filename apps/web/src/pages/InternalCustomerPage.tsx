import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronRight,
  FileSpreadsheet,
  Plus,
  StickyNote,
  UserCheck,
} from 'lucide-react';
import type { OnboardingTask } from '@catalogos/shared';
import { api } from '@/lib/api';
import { cn, formatBytes, formatDate, formatRelative, titleCase } from '@/lib/format';
import { toast } from '@/lib/toast';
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
  Select,
  Skeleton,
  StatusPill,
  Textarea,
} from '@/components/ui';

interface CustomerDetail {
  organization: { id: string; name: string; slug: string; industry: string | null; country: string | null; plan: string; createdAt: string };
  members: { id: string; role: string; email: string; fullName: string }[];
  projects: { id: string; name: string; status: string; productCount: number; fileCount: number; updatedAt: string }[];
  files: { id: string; fileName: string; status: string; sizeBytes: number; jobStatus: string | null; jobError: string | null; createdAt: string }[];
  issueBreakdown: { severity: string; rule_code: string; n: number }[];
  tasks: OnboardingTask[];
  subscription: { plan: string; status: string; seats: number; productLimit: number } | null;
  productStats: { total: number; approved: number; awaitingReview: number };
}

interface Specialist {
  id: string;
  email: string;
  fullName: string;
}

const TASK_STATUSES: OnboardingTask['status'][] = ['pending', 'in_progress', 'blocked', 'complete'];

export default function InternalCustomerPage() {
  const { organizationId = '' } = useParams();
  const queryClient = useQueryClient();
  const [notesTask, setNotesTask] = useState<OnboardingTask | null>(null);
  const [notesDraft, setNotesDraft] = useState('');
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [newTask, setNewTask] = useState({ title: '', description: '', projectId: '', assigneeId: '' });

  const { data, isLoading } = useQuery({
    queryKey: ['internal-customer', organizationId],
    queryFn: () => api<CustomerDetail>(`/api/internal/customers/${organizationId}`),
    enabled: Boolean(organizationId),
  });

  const { data: specialists = [] } = useQuery({
    queryKey: ['internal-specialists'],
    queryFn: () => api<Specialist[]>('/api/internal/specialists'),
  });

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['internal-customer', organizationId] });
    queryClient.invalidateQueries({ queryKey: ['internal-overview'] });
  };

  const updateTask = useMutation({
    mutationFn: (input: { id: string; body: Record<string, unknown> }) =>
      api<OnboardingTask>(`/api/internal/onboarding/${input.id}`, { method: 'PATCH', body: input.body }),
    onSuccess: () => {
      toast.success('Onboarding task updated');
      setNotesTask(null);
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not update task', error.message),
  });

  const createTask = useMutation({
    mutationFn: () =>
      api<OnboardingTask>('/api/internal/onboarding', {
        method: 'POST',
        body: {
          organizationId,
          projectId: newTask.projectId || null,
          title: newTask.title.trim(),
          description: newTask.description.trim() || null,
          assigneeId: newTask.assigneeId || null,
        },
      }),
    onSuccess: () => {
      toast.success('Onboarding task created', 'The customer sees it in their onboarding page.');
      setNewTaskOpen(false);
      setNewTask({ title: '', description: '', projectId: '', assigneeId: '' });
      invalidate();
    },
    onError: (error: Error) => toast.error('Could not create task', error.message),
  });

  const issueTotals = useMemo(() => {
    const totals = { critical: 0, warning: 0, info: 0 };
    for (const issue of data?.issueBreakdown ?? []) {
      if (issue.severity === 'critical') totals.critical += issue.n;
      else if (issue.severity === 'warning') totals.warning += issue.n;
      else totals.info += issue.n;
    }
    return totals;
  }, [data?.issueBreakdown]);

  if (isLoading || !data) {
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

  const openTasks = data.tasks.filter((task) => task.status !== 'complete');

  return (
    <div>
      <PageHeader
        eyebrow={
          <span className="flex items-center gap-1.5">
            <Link to="/internal" className="hover:text-accent">
              Onboarding desk
            </Link>
            <ChevronRight className="h-3 w-3" /> {data.organization.slug}
          </span>
        }
        title={data.organization.name}
        description={`${data.organization.industry ?? 'Industry not set'} · ${data.organization.country ?? 'Country not set'} · customer since ${formatDate(
          data.organization.createdAt,
        )}`}
        actions={
          <>
            <Badge tone="accent" dot className="hidden sm:inline-flex">
              Internal only
            </Badge>
            <Button variant="dark" icon={<Plus className="h-4 w-4" />} onClick={() => setNewTaskOpen(true)}>
              New task
            </Button>
          </>
        }
        meta={
          <>
            <Badge tone="neutral" className="capitalize">
              {data.organization.plan} plan
            </Badge>
            <span className="font-mono text-2xs text-muted">
              {data.productStats.total} products · {data.members.length} members
            </span>
            {openTasks.length > 0 && (
              <Badge tone="warning" dot>
                {openTasks.length} open task{openTasks.length === 1 ? '' : 's'}
              </Badge>
            )}
          </>
        }
      />

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {[
          { label: 'Products', value: data.productStats.total, detail: `${data.productStats.approved} approved` },
          { label: 'Awaiting review', value: data.productStats.awaitingReview, detail: 'customer must approve' },
          { label: 'Critical issues', value: issueTotals.critical, detail: `${issueTotals.warning} warnings` },
          { label: 'Open tasks', value: openTasks.length, detail: `${data.tasks.length} total tasks` },
        ].map((tile) => (
          <Card key={tile.label} className="p-4">
            <div className="label-mono">{tile.label}</div>
            <div className={cn('mt-2 font-mono text-2xl leading-none', tile.label === 'Critical issues' && tile.value > 0 ? 'text-danger' : 'text-ink')}>
              {tile.value}
            </div>
            <div className="mt-1.5 text-2xs text-muted">{tile.detail}</div>
          </Card>
        ))}
      </div>

      <div className="mt-3 grid gap-3 lg:grid-cols-[1.5fr_1fr]">
        <div className="space-y-3">
          <Card>
            <CardHeader monoLabel="Onboarding" title="Tasks and customer approvals" description="A task can only be completed after the customer approves the technical data." />
            {data.tasks.length === 0 ? (
              <EmptyState
                icon={<UserCheck className="h-5 w-5" />}
                title="No onboarding tasks"
                description="Create the first task to give the customer a clear onboarding plan."
                action={
                  <Button variant="dark" size="sm" onClick={() => setNewTaskOpen(true)}>
                    New task
                  </Button>
                }
              />
            ) : (
              <ul className="divide-y divide-line">
                {data.tasks.map((task) => (
                  <li key={task.id} className="px-4 py-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge tone={task.status === 'complete' ? 'success' : task.status === 'blocked' ? 'danger' : 'accent'} dot>
                            {task.status.replace('_', ' ')}
                          </Badge>
                          {task.customerApproved && (
                            <Badge tone="success" dot>
                              customer approved
                            </Badge>
                          )}
                          {task.projectName && <Badge tone="neutral">{task.projectName}</Badge>}
                        </div>
                        <div className="mt-1.5 text-[13px] font-medium text-ink">{task.title}</div>
                        {task.description && <p className="mt-0.5 text-2xs leading-4 text-muted">{task.description}</p>}
                        {task.notes && (
                          <p className="mt-1.5 whitespace-pre-wrap rounded-sm bg-paper px-2 py-1 text-2xs leading-4 text-ink-soft">{task.notes}</p>
                        )}
                        <div className="mt-1 font-mono text-[10px] text-muted">
                          {task.assigneeEmail ?? 'unassigned'} · updated {formatRelative(task.updatedAt)}
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-col items-end gap-1.5">
                        <Select
                          value={task.status}
                          onChange={(event) => updateTask.mutate({ id: task.id, body: { status: event.target.value } })}
                          className="h-7 w-[130px] text-2xs"
                          aria-label={`Status for ${task.title}`}
                        >
                          {TASK_STATUSES.map((status) => (
                            <option key={status} value={status} disabled={status === 'complete' && !task.customerApproved}>
                              {titleCase(status)}
                            </option>
                          ))}
                        </Select>
                        <Select
                          value={task.assigneeId ?? ''}
                          onChange={(event) => updateTask.mutate({ id: task.id, body: { assigneeId: event.target.value || null } })}
                          className="h-7 w-[160px] text-2xs"
                          aria-label={`Assignee for ${task.title}`}
                        >
                          <option value="">Unassigned</option>
                          {specialists.map((specialist) => (
                            <option key={specialist.id} value={specialist.id}>
                              {specialist.fullName}
                            </option>
                          ))}
                        </Select>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<StickyNote className="h-3.5 w-3.5" />}
                          onClick={() => {
                            setNotesTask(task);
                            setNotesDraft(task.notes ?? '');
                          }}
                        >
                          Notes
                        </Button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card>
            <CardHeader monoLabel="Source files" title="Uploaded documents" description="Latest 50 files across the customer's projects." />
            {data.files.length === 0 ? (
              <EmptyState icon={<FileSpreadsheet className="h-5 w-5" />} title="No files uploaded" description="The customer has not uploaded source documents yet." />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[760px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-line bg-paper/60">
                      {['File', 'Size', 'File status', 'Job', 'Uploaded'].map((heading) => (
                        <th key={heading} className="px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-muted">
                          {heading}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {data.files.map((file) => (
                      <tr key={file.id}>
                        <td className="max-w-[280px] truncate px-4 py-2.5 text-[13px] text-ink" title={file.fileName}>
                          {file.fileName}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 font-mono text-2xs text-muted">{formatBytes(file.sizeBytes)}</td>
                        <td className="px-4 py-2.5">
                          <StatusPill status={file.status} />
                        </td>
                        <td className="px-4 py-2.5">
                          {file.jobStatus ? <StatusPill status={file.jobStatus} /> : <span className="text-2xs text-muted">—</span>}
                          {file.jobError && <div className="mt-1 max-w-[260px] text-[10px] leading-4 text-danger">{file.jobError}</div>}
                        </td>
                        <td className="whitespace-nowrap px-4 py-2.5 text-2xs text-muted">{formatRelative(file.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>

        <div className="space-y-3">
          <Card>
            <CardHeader monoLabel="Issues" title="Validation breakdown" />
            {data.issueBreakdown.length === 0 ? (
              <div className="px-4 py-5 text-2xs text-muted">No open validation issues.</div>
            ) : (
              <ul className="divide-y divide-line">
                {data.issueBreakdown.map((issue) => (
                  <li key={`${issue.severity}-${issue.rule_code}`} className="flex items-center gap-2 px-4 py-2.5">
                    <AlertTriangle
                      className={cn('h-3.5 w-3.5 shrink-0', issue.severity === 'critical' ? 'text-danger' : issue.severity === 'warning' ? 'text-warn' : 'text-info')}
                    />
                    <span className="min-w-0 flex-1 truncate font-mono text-2xs text-ink-soft">{issue.rule_code}</span>
                    <span className="font-mono text-2xs text-ink">{issue.n}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card>
            <CardHeader monoLabel="Projects" title="Catalogue projects" />
            {data.projects.length === 0 ? (
              <div className="px-4 py-5 text-2xs text-muted">No projects yet.</div>
            ) : (
              <ul className="divide-y divide-line">
                {data.projects.map((project) => (
                  <li key={project.id} className="px-4 py-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[13px] text-ink">{project.name}</span>
                      <Badge tone={project.status === 'active' ? 'success' : 'neutral'}>{project.status}</Badge>
                    </div>
                    <div className="mt-0.5 font-mono text-[10px] text-muted">
                      {project.productCount} products · {project.fileCount} files · updated {formatRelative(project.updatedAt)}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card>
            <CardHeader monoLabel="People" title="Customer team" />
            <ul className="divide-y divide-line">
              {data.members.map((member) => (
                <li key={member.id} className="flex items-center justify-between gap-2 px-4 py-2.5">
                  <div className="min-w-0">
                    <div className="truncate text-[13px] text-ink">{member.fullName}</div>
                    <div className="truncate text-2xs text-muted">{member.email}</div>
                  </div>
                  <Badge tone={member.role === 'owner' ? 'accent' : 'neutral'}>{member.role}</Badge>
                </li>
              ))}
            </ul>
          </Card>

          <Card>
            <CardHeader monoLabel="Subscription" title="Plan and seats" />
            <div className="grid grid-cols-2 gap-3 px-4 py-4">
              <div>
                <div className="label-mono">Plan</div>
                <div className="mt-0.5 text-[13px] capitalize">{data.subscription?.plan ?? data.organization.plan}</div>
              </div>
              <div>
                <div className="label-mono">Status</div>
                <div className="mt-0.5 text-[13px] capitalize">{data.subscription?.status ?? '—'}</div>
              </div>
              <div>
                <div className="label-mono">Seats used</div>
                <div className="mt-0.5 font-mono text-[13px]">
                  {data.members.length}/{data.subscription?.seats ?? '—'}
                </div>
              </div>
              <div>
                <div className="label-mono">Product limit</div>
                <div className="mt-0.5 font-mono text-[13px]">
                  {data.productStats.total}/{data.subscription?.productLimit ?? '—'}
                </div>
              </div>
            </div>
          </Card>
        </div>
      </div>

      <div className="mt-3">
        <Link to="/internal" className="inline-flex items-center gap-1.5 text-2xs text-muted hover:text-accent">
          <ArrowLeft className="h-3.5 w-3.5" /> Back to onboarding desk
        </Link>
      </div>

      <Modal
        open={Boolean(notesTask)}
        onClose={() => setNotesTask(null)}
        title="Specialist notes"
        description={notesTask?.title}
        footer={
          <>
            <Button variant="ghost" onClick={() => setNotesTask(null)}>
              Cancel
            </Button>
            <Button
              variant="dark"
              loading={updateTask.isPending}
              onClick={() => notesTask && updateTask.mutate({ id: notesTask.id, body: { notes: notesDraft.trim() || null } })}
            >
              Save notes
            </Button>
          </>
        }
      >
        <Textarea
          value={notesDraft}
          onChange={(event) => setNotesDraft(event.target.value)}
          placeholder="What was agreed with the customer, blockers, data decisions…"
          className="min-h-[140px]"
          autoFocus
        />
      </Modal>

      <Modal
        open={newTaskOpen}
        onClose={() => setNewTaskOpen(false)}
        title="New onboarding task"
        description="Tasks are visible to the customer team on their Managed onboarding page."
        footer={
          <>
            <Button variant="ghost" onClick={() => setNewTaskOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="dark"
              disabled={newTask.title.trim().length < 3}
              loading={createTask.isPending}
              onClick={() => createTask.mutate()}
            >
              Create task
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label="Title" required htmlFor="task-title">
            <Input
              id="task-title"
              value={newTask.title}
              onChange={(event) => setNewTask({ ...newTask, title: event.target.value })}
              placeholder="Clean the 2026 price list columns"
              autoFocus
            />
          </Field>
          <Field label="Description" htmlFor="task-description">
            <Textarea
              id="task-description"
              value={newTask.description}
              onChange={(event) => setNewTask({ ...newTask, description: event.target.value })}
              placeholder="What needs to happen, and what does the customer need to provide?"
            />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Project" htmlFor="task-project">
              <Select id="task-project" value={newTask.projectId} onChange={(event) => setNewTask({ ...newTask, projectId: event.target.value })}>
                <option value="">Whole workspace</option>
                {data.projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Assignee" htmlFor="task-assignee">
              <Select id="task-assignee" value={newTask.assigneeId} onChange={(event) => setNewTask({ ...newTask, assigneeId: event.target.value })}>
                <option value="">Me</option>
                {specialists.map((specialist) => (
                  <option key={specialist.id} value={specialist.id}>
                    {specialist.fullName}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <Callout tone="info" title="Approval gate">
            The task cannot be marked complete until the customer approves the technical data. This keeps human sign-off in the loop.
          </Callout>
        </div>
      </Modal>
    </div>
  );
}
