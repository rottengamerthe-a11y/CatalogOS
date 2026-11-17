import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, CircleDashed, FileCheck2, Handshake, LifeBuoy, ShieldCheck } from 'lucide-react';
import type { CatalogueProject, OnboardingTask } from '@catalogos/shared';
import { api } from '@/lib/api';
import { cn, formatRelative } from '@/lib/format';
import { useAuth } from '@/lib/auth';
import { toast } from '@/lib/toast';
import {
  Badge,
  Button,
  Callout,
  Card,
  CardHeader,
  EmptyState,
  Field,
  PageHeader,
  Select,
  Skeleton,
  Textarea,
} from '@/components/ui';

const STATUS_TONE: Record<OnboardingTask['status'], 'neutral' | 'accent' | 'warning' | 'success'> = {
  pending: 'warning',
  in_progress: 'accent',
  blocked: 'neutral',
  complete: 'success',
};

export default function OnboardingPage() {
  const queryClient = useQueryClient();
  const { hasRole } = useAuth();
  const isAdmin = hasRole('owner', 'admin');
  const [projectId, setProjectId] = useState('');
  const [message, setMessage] = useState('');

  const { data: tasks, isLoading } = useQuery({
    queryKey: ['onboarding'],
    queryFn: () => api<OnboardingTask[]>('/api/onboarding'),
  });

  const { data: projects = [] } = useQuery({
    queryKey: ['projects'],
    queryFn: () => api<CatalogueProject[]>('/api/projects'),
  });

  const openTask = (tasks ?? []).find((task) => task.status !== 'complete');

  const request = useMutation({
    mutationFn: () =>
      api<{ ok: boolean; taskId?: string; existing?: boolean; message: string }>('/api/onboarding/request', {
        method: 'POST',
        body: { projectId: projectId || null, message: message.trim() || null },
      }),
    onSuccess: (result) => {
      if (result.existing) toast.info('Request already open', result.message);
      else toast.success('Onboarding requested', 'A CatalogOS onboarding specialist will pick this up.');
      setMessage('');
      queryClient.invalidateQueries({ queryKey: ['onboarding'] });
    },
    onError: (error: Error) => toast.error('Could not send request', error.message),
  });

  const approve = useMutation({
    mutationFn: (id: string) => api(`/api/onboarding/${id}/approve`, { method: 'POST' }),
    onSuccess: () => {
      toast.success('Technical data approved', 'The onboarding specialist can now complete the task.');
      queryClient.invalidateQueries({ queryKey: ['onboarding'] });
    },
    onError: (error: Error) => toast.error('Could not approve data', error.message),
  });

  return (
    <div>
      <PageHeader
        eyebrow="Managed service"
        title="Managed onboarding"
        description="CatalogOS specialists can prepare your first catalogue with you: source cleanup, extraction tuning, validation and distributor-ready exports. You always approve the technical data."
        actions={
          <a href="mailto:onboarding@catalogos.io">
            <Button variant="secondary" icon={<LifeBuoy className="h-4 w-4" />}>
              Contact onboarding
            </Button>
          </a>
        }
        meta={
          <>
            <Badge tone="neutral">{tasks?.length ?? 0} onboarding task{tasks?.length === 1 ? '' : 's'}</Badge>
            {openTask && (
              <Badge tone={STATUS_TONE[openTask.status]} dot>
                {openTask.status === 'blocked' ? 'Blocked' : 'In progress'}
              </Badge>
            )}
          </>
        }
      />

      <div className="grid gap-3 lg:grid-cols-[1.4fr_1fr]">
        <Card>
          <CardHeader
            monoLabel="Scope"
            title="What managed onboarding covers"
            description="A fixed-scope engagement for the first catalogue, typically 5–10 working days depending on source quality."
          />
          <div className="grid gap-3 p-4 sm:grid-cols-2">
            {[
              { icon: FileCheck2, title: 'Source audit', detail: 'We review spreadsheets and datasheets, flag inconsistent columns and agree the target attribute set.' },
              { icon: ShieldCheck, title: 'Validation policy', detail: 'Rules for your product family are configured with your team, including units and required fields.' },
              { icon: Handshake, title: 'Joint review', detail: 'Your engineers approve technical values and ETIM mappings before the first export.' },
              { icon: CheckCircle2, title: 'First export', detail: 'A distributor-ready Excel or CSV export, plus a documented correction list for the source data.' },
            ].map((item) => (
              <div key={item.title} className="rounded-md border border-line bg-paper/50 p-3">
                <item.icon className="h-4 w-4 text-accent" />
                <div className="mt-2 text-[13px] font-medium text-ink">{item.title}</div>
                <p className="mt-1 text-2xs leading-4 text-muted">{item.detail}</p>
              </div>
            ))}
          </div>
        </Card>

        <Card>
          <CardHeader monoLabel="Request" title={openTask ? 'A request is already open' : 'Request managed onboarding'} />
          <div className="space-y-3 p-4">
            {openTask ? (
              <>
                <Callout tone="info" title="Your onboarding specialist is on it">
                  Track progress below. You will be asked to approve the technical data before the task is completed.
                </Callout>
                <div className="rounded-sm border border-line bg-paper/60 px-3 py-2 text-2xs leading-5 text-muted">
                  <div className="label-mono mb-1">Assigned specialist</div>
                  {openTask.assigneeEmail ?? 'To be assigned'}
                </div>
              </>
            ) : (
              <>
                <Field label="Catalogue project" htmlFor="onboarding-project" hint="Optional. Leave empty to start with a general onboarding call.">
                  <Select id="onboarding-project" value={projectId} onChange={(event) => setProjectId(event.target.value)}>
                    <option value="">Whole workspace</option>
                    {projects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.name}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="What should we focus on?" htmlFor="onboarding-message">
                  <Textarea
                    id="onboarding-message"
                    value={message}
                    onChange={(event) => setMessage(event.target.value)}
                    placeholder="We have 8,000 SKUs across 14 supplier spreadsheets and want a distributor-ready export for Benelux."
                    className="min-h-[92px]"
                  />
                </Field>
                <Button
                  variant="dark"
                  className="w-full"
                  onClick={() => request.mutate()}
                  loading={request.isPending}
                  disabled={!isAdmin}
                >
                  Request onboarding
                </Button>
                {!isAdmin && <p className="text-2xs text-muted">Only workspace owners and admins can request managed onboarding.</p>}
              </>
            )}
          </div>
        </Card>
      </div>

      <Card className="mt-3">
        <CardHeader
          monoLabel="Workspace tasks"
          title="Onboarding progress"
          description="Notes from the CatalogOS team appear here. Completed tasks require your approval of the technical data."
        />
        {isLoading ? (
          <div className="space-y-2 p-4">
            <Skeleton className="h-16" />
            <Skeleton className="h-16" />
          </div>
        ) : (tasks ?? []).length === 0 ? (
          <EmptyState
            icon={<CircleDashed className="h-5 w-5" />}
            title="No onboarding tasks yet"
            description="Request managed onboarding and the CatalogOS team will create the first tasks with you."
          />
        ) : (
          <ul className="divide-y divide-line">
            {tasks!.map((task) => (
              <li key={task.id} className="px-4 py-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={STATUS_TONE[task.status]} dot>
                        {task.status.replace('_', ' ')}
                      </Badge>
                      {task.projectName && <Badge tone="neutral">{task.projectName}</Badge>}
                      {task.customerApproved && (
                        <Badge tone="success" dot>
                          data approved
                        </Badge>
                      )}
                    </div>
                    <h3 className="mt-2 text-[15px] font-semibold text-ink">{task.title}</h3>
                    {task.description && <p className="mt-1 max-w-3xl text-[13px] leading-5 text-muted">{task.description}</p>}
                    {task.notes && (
                      <div className="mt-2 rounded-sm border border-line bg-paper/70 px-3 py-2">
                        <div className="label-mono">Specialist notes</div>
                        <p className="mt-1 whitespace-pre-wrap text-2xs leading-5 text-ink-soft">{task.notes}</p>
                      </div>
                    )}
                    <div className="mt-2 flex flex-wrap items-center gap-3 text-2xs text-muted">
                      <span>{task.assigneeEmail ?? 'Unassigned'}</span>
                      <span>·</span>
                      <span>updated {formatRelative(task.updatedAt)}</span>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-2">
                    {!task.customerApproved && task.status !== 'complete' && isAdmin && (
                      <Button
                        size="sm"
                        variant="dark"
                        icon={<CheckCircle2 className="h-3.5 w-3.5" />}
                        loading={approve.isPending && approve.variables === task.id}
                        onClick={() => approve.mutate(task.id)}
                      >
                        Approve technical data
                      </Button>
                    )}
                    {task.status === 'complete' && (
                      <span className="flex items-center gap-1.5 text-2xs text-signal">
                        <CheckCircle2 className="h-3.5 w-3.5" /> Complete
                      </span>
                    )}
                  </div>
                </div>
                <div className="mt-3 flex items-center gap-1">
                  {['pending', 'in_progress', 'complete'].map((step, index) => {
                    const order = ['pending', 'in_progress', 'blocked', 'complete'];
                    const currentIndex = order.indexOf(step);
                    const taskIndex = order.indexOf(task.status);
                    const done = task.status === 'complete' ? index <= 2 : taskIndex >= currentIndex;
                    return (
                      <div key={step} className="flex flex-1 items-center gap-1">
                        <div className={cn('h-1 flex-1 rounded-full', done ? 'bg-signal' : 'bg-ink/[0.07]')} />
                      </div>
                    );
                  })}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
