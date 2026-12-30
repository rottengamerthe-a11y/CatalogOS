import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Building2, Check, Clock, Copy, History, RefreshCw, ScrollText, ShieldCheck, Trash2, UserPlus, Users } from 'lucide-react';
import type { Organization, Role, UsageSummary } from '@catalogos/shared';
import { api, ApiError } from '@/lib/api';
import { buildInviteLink } from '@/lib/invite-links';
import { cn, formatDate, formatDateTime, formatRelative, titleCase } from '@/lib/format';
import { useAuth } from '@/lib/auth';
import { toast } from '@/lib/toast';
import type {
  AuditLogEntry,
  InviteMemberResponse,
  MemberRecord,
  PendingInvitation,
  ValidationRuleRecord,
} from '@/lib/types';
import {
  Badge,
  Button,
  Callout,
  Card,
  CardHeader,
  ConfirmDialog,
  EmptyState,
  Field,
  Input,
  Modal,
  PageHeader,
  Progress,
  Select,
  Skeleton,
  Tabs,
} from '@/components/ui';

type TabKey = 'organization' | 'team' | 'rules' | 'audit';

const ROLE_HINT: Record<Role, string> = {
  owner: 'Full control, billing and workspace deletion.',
  admin: 'Manage team, settings and validation rules.',
  editor: 'Upload files, edit products and run extraction.',
  reviewer: 'Approve products, issues and classifications; no deletion.',
};

function expiryLabel(value: string): string {
  const ms = new Date(value).getTime() - Date.now();
  if (Number.isNaN(ms)) return '';
  const days = Math.ceil(ms / 86_400_000);
  if (days <= 0) return 'expired';
  return days === 1 ? 'in 1 day' : `in ${days} days`;
}

function ShareInviteLink({ result, replaced }: { result: InviteMemberResponse; replaced: boolean }) {
  const [copied, setCopied] = useState(false);
  const link = buildInviteLink(window.location.origin, result.inviteToken);

  const copy = async () => {
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(link);
      setCopied(true);
      toast.success('Invitation link copied');
    } catch {
      toast.error('Could not copy the link', 'Select the link and copy it manually.');
    }
  };

  return (
    <div className="space-y-3">
      <Callout tone="warning" title="No email is sent automatically">
        Copy this link and share it with <span className="font-medium">{result.email}</span> yourself.
        Anyone with the link can accept the invitation, so do not post it publicly.
      </Callout>
      <div>
        <label className="label-mono" htmlFor="invite-link">
          Invitation link
        </label>
        <div className="mt-1 flex flex-col gap-2 sm:flex-row">
          <Input
            id="invite-link"
            readOnly
            value={link}
            onFocus={(event) => event.currentTarget.select()}
            className="font-mono text-2xs"
          />
          <Button
            type="button"
            variant="secondary"
            icon={copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            onClick={copy}
          >
            {copied ? 'Copied' : 'Copy link'}
          </Button>
        </div>
      </div>
      <div className="rounded-sm border border-line bg-paper/60 p-3 text-2xs leading-5 text-muted">
        <p>
          {result.requiresPassword
            ? 'The invitee must set a password when they open this link.'
            : 'The invitee already has a CatalogOS account. They must sign in with their existing password to accept. Their password will not be changed.'}
        </p>
        {replaced && <p className="mt-1 text-warn">The previous invitation link is no longer valid.</p>}
        <p className="mt-1">
          The link is single-use and expires automatically. If it expires, resend the invitation to create a
          new link.
        </p>
      </div>
    </div>
  );
}

export default function SettingsPage() {
  const queryClient = useQueryClient();
  const { session, hasRole, isInternal } = useAuth();
  // Internal specialists are blocked from member management server-side by capability,
  // so do not offer those controls or fetch member-management data for them.
  const isAdmin = hasRole('owner', 'admin') && !isInternal;
  const [tab, setTab] = useState<TabKey>('organization');
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<Exclude<Role, 'owner'>>('editor');
  const [removeMember, setRemoveMember] = useState<MemberRecord | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<PendingInvitation | null>(null);
  const [share, setShare] = useState<{ result: InviteMemberResponse; replaced: boolean } | null>(null);
  const [org, setOrg] = useState({ name: '', industry: '', productCategory: '', country: '', unitSystem: 'metric' as 'metric' | 'imperial' });

  const { data: organization, isLoading: orgLoading } = useQuery({
    queryKey: ['organization'],
    queryFn: () => api<Organization>('/api/organization'),
  });

  useEffect(() => {
    if (!organization) return;
    setOrg({
      name: organization.name,
      industry: organization.industry ?? '',
      productCategory: organization.productCategory ?? '',
      country: organization.country ?? '',
      unitSystem: organization.unitSystem,
    });
  }, [organization]);

  const { data: members = [] } = useQuery({
    queryKey: ['members'],
    queryFn: () => api<MemberRecord[]>('/api/members'),
  });

  const { data: usage } = useQuery({
    queryKey: ['usage'],
    queryFn: () => api<UsageSummary>('/api/usage'),
  });

  const { data: rules = [] } = useQuery({
    queryKey: ['validation-rules'],
    queryFn: () => api<ValidationRuleRecord[]>('/api/validation-rules'),
  });

  const { data: audit = [] } = useQuery({
    queryKey: ['audit'],
    queryFn: () => api<AuditLogEntry[]>('/api/audit?limit=150'),
    enabled: isAdmin,
  });

  const {
    data: invitations = [],
    isLoading: invitationsLoading,
    isError: invitationsError,
    refetch: refetchInvitations,
  } = useQuery({
    queryKey: ['invitations'],
    queryFn: () => api<PendingInvitation[]>('/api/invitations'),
    enabled: isAdmin,
  });

  const saveOrg = useMutation({
    mutationFn: () =>
      api<Organization>('/api/organization', {
        method: 'PATCH',
        body: {
          name: org.name.trim(),
          industry: org.industry.trim() || null,
          productCategory: org.productCategory.trim() || null,
          country: org.country.trim() || null,
          unitSystem: org.unitSystem,
        },
      }),
    onSuccess: () => {
      toast.success('Workspace updated', 'Organization details are used on exports and in the team header.');
      queryClient.invalidateQueries({ queryKey: ['organization'] });
      queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
    onError: (error: Error) => toast.error('Could not save settings', error.message),
  });

  const invite = useMutation({
    mutationFn: () =>
      api<InviteMemberResponse>('/api/members/invite', {
        method: 'POST',
        body: { email: inviteEmail.trim(), role: inviteRole },
      }),
    onSuccess: (result) => {
      setInviteOpen(false);
      setInviteEmail('');
      setShare({ result, replaced: false });
      queryClient.invalidateQueries({ queryKey: ['invitations'] });
      queryClient.invalidateQueries({ queryKey: ['usage'] });
      toast.success('Invitation created', 'Copy the link and share it with the invitee.');
    },
    onError: (error: Error) => toast.error('Could not create invitation', error.message),
  });

  const resend = useMutation({
    mutationFn: (invitation: PendingInvitation) =>
      api<InviteMemberResponse>('/api/members/invite', {
        method: 'POST',
        body: { email: invitation.email, role: invitation.role },
      }),
    onSuccess: (result) => {
      setShare({ result, replaced: true });
      queryClient.invalidateQueries({ queryKey: ['invitations'] });
      queryClient.invalidateQueries({ queryKey: ['usage'] });
      toast.success('New invitation link created', 'The previous link is no longer valid.');
    },
    onError: (error: Error) => toast.error('Could not resend invitation', error.message),
  });

  const revoke = useMutation({
    mutationFn: (invitation: PendingInvitation) =>
      api<{ ok: boolean }>(`/api/invitations/${invitation.id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setRevokeTarget(null);
      queryClient.invalidateQueries({ queryKey: ['invitations'] });
      queryClient.invalidateQueries({ queryKey: ['usage'] });
      toast.success('Invitation revoked', 'The link can no longer be used.');
    },
    onError: (error: Error) => {
      if (error instanceof ApiError && error.status === 404) {
        setRevokeTarget(null);
        queryClient.invalidateQueries({ queryKey: ['invitations'] });
        queryClient.invalidateQueries({ queryKey: ['usage'] });
        void refetchInvitations();
        toast.info('Invitation already gone', 'It may have been accepted or revoked already.');
        return;
      }
      toast.error('Could not revoke invitation', error.message);
    },
  });

  const closeInvite = () => {
    setInviteOpen(false);
    setInviteEmail('');
    invite.reset();
  };

  const closeShare = () => setShare(null);

  const changeRole = useMutation({
    mutationFn: (input: { id: string; role: Role }) => api(`/api/members/${input.id}`, { method: 'PATCH', body: { role: input.role } }),
    onSuccess: () => {
      toast.success('Role updated');
      queryClient.invalidateQueries({ queryKey: ['members'] });
    },
    onError: (error: Error) => toast.error('Could not change role', error.message),
  });

  const remove = useMutation({
    mutationFn: (id: string) => api(`/api/members/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('Member removed', 'Their account remains, but they no longer see this workspace.');
      setRemoveMember(null);
      queryClient.invalidateQueries({ queryKey: ['members'] });
      queryClient.invalidateQueries({ queryKey: ['usage'] });
    },
    onError: (error: Error) => toast.error('Could not remove member', error.message),
  });

  const toggleRule = useMutation({
    mutationFn: (input: { id: string; active: boolean }) => api(`/api/validation-rules/${input.id}`, { method: 'PATCH', body: { active: input.active } }),
    onSuccess: () => {
      toast.success('Validation rule updated', 'The rule applies to the next validation run.');
      queryClient.invalidateQueries({ queryKey: ['validation-rules'] });
    },
    onError: (error: Error) => toast.error('Could not update rule', error.message),
  });

  const tabs: { value: TabKey; label: string; count?: number }[] = [
    { value: 'organization', label: 'Organization' },
    { value: 'team', label: 'Team', count: members.length },
    { value: 'rules', label: 'Validation rules', count: rules.length },
    ...(isAdmin ? [{ value: 'audit' as const, label: 'Audit log' }] : []),
  ];

  const usagePercent = usage ? Math.round((usage.subscription.productsUsed / Math.max(1, usage.subscription.productLimit)) * 100) : 0;

  return (
    <div>
      <PageHeader
        eyebrow="Workspace"
        title="Settings & team"
        description="Organization profile, roles, validation policy and the audit trail. Tenant data is isolated at the database level, not just in the interface."
        meta={
          <>
            {session && <Badge tone="neutral">{session.organization.name}</Badge>}
            <Badge tone="neutral" className="uppercase">
              {session?.role}
            </Badge>
            {usage && <span className="font-mono text-2xs text-muted">{usage.subscription.plan} plan</span>}
          </>
        }
      />

      <div className="mb-3">
        <Tabs tabs={tabs} value={tab} onChange={setTab} />
      </div>

      {tab === 'organization' && (
        <div className="grid gap-3 lg:grid-cols-[1.5fr_1fr]">
          <Card>
            <CardHeader
              monoLabel="Profile"
              title="Organization details"
              description={isAdmin ? 'These values appear on exports and in the workspace header.' : 'Only owners and admins can edit organization details.'}
              actions={
                isAdmin && (
                  <Button variant="dark" size="sm" onClick={() => saveOrg.mutate()} loading={saveOrg.isPending}>
                    Save changes
                  </Button>
                )
              }
            />
            {orgLoading ? (
              <div className="space-y-3 p-4">
                <Skeleton className="h-9" />
                <Skeleton className="h-9" />
              </div>
            ) : (
              <div className="grid gap-3 p-4 sm:grid-cols-2">
                <Field label="Organization name" required htmlFor="org-name">
                  <Input id="org-name" value={org.name} onChange={(event) => setOrg({ ...org, name: event.target.value })} disabled={!isAdmin} />
                </Field>
                <Field label="Industry" htmlFor="org-industry">
                  <Input id="org-industry" value={org.industry} onChange={(event) => setOrg({ ...org, industry: event.target.value })} disabled={!isAdmin} placeholder="Electrical components" />
                </Field>
                <Field label="Primary product category" htmlFor="org-category">
                  <Input
                    id="org-category"
                    value={org.productCategory}
                    onChange={(event) => setOrg({ ...org, productCategory: event.target.value })}
                    disabled={!isAdmin}
                    placeholder="Low-voltage switchgear"
                  />
                </Field>
                <Field label="Country" htmlFor="org-country">
                  <Input id="org-country" value={org.country} onChange={(event) => setOrg({ ...org, country: event.target.value })} disabled={!isAdmin} placeholder="Germany" />
                </Field>
                <Field label="Unit system" htmlFor="org-units" hint="Extraction normalises values to this system where a conversion is unambiguous.">
                  <Select
                    id="org-units"
                    value={org.unitSystem}
                    onChange={(event) => setOrg({ ...org, unitSystem: event.target.value as 'metric' | 'imperial' })}
                    disabled={!isAdmin}
                  >
                    <option value="metric">Metric</option>
                    <option value="imperial">Imperial</option>
                  </Select>
                </Field>
                <div className="rounded-sm border border-line bg-paper/60 px-3 py-2">
                  <div className="label-mono">Workspace created</div>
                  <div className="mt-1 text-[13px] text-ink">{formatDate(organization?.createdAt)}</div>
                  <div className="mt-1 font-mono text-[10px] text-muted">{organization?.slug}</div>
                </div>
              </div>
            )}
          </Card>

          <div className="space-y-3">
            <Card>
              <CardHeader monoLabel="Plan" title="Usage and limits" />
              <div className="px-4 py-4">
                <div className="flex items-end justify-between">
                  <div>
                    <div className="text-2xl font-semibold leading-none">{usage?.subscription.productsUsed ?? 0}</div>
                    <div className="mt-1 text-2xs text-muted">of {usage?.subscription.productLimit ?? 0} products</div>
                  </div>
                  <Badge tone={usagePercent > 85 ? 'warning' : 'success'}>{usagePercent}% used</Badge>
                </div>
                <Progress value={usagePercent} tone={usagePercent > 85 ? 'danger' : 'accent'} className="mt-3" />
                <div className="mt-4 grid grid-cols-2 gap-3 border-t border-line pt-3">
                  <div>
                    <div className="label-mono">Seats</div>
                    <div className="mt-0.5 font-mono text-sm">{usage?.members ?? 0}/{usage?.subscription.seats ?? 0}</div>
                  </div>
                  <div>
                    <div className="label-mono">Projects</div>
                    <div className="mt-0.5 font-mono text-sm">{usage?.projects ?? 0}</div>
                  </div>
                  <div>
                    <div className="label-mono">Plan</div>
                    <div className="mt-0.5 text-[13px] capitalize">{usage?.subscription.plan ?? '—'}</div>
                  </div>
                  <div>
                    <div className="label-mono">Renews</div>
                    <div className="mt-0.5 text-[13px]">{formatDate(usage?.subscription.currentPeriodEnd)}</div>
                  </div>
                </div>
              </div>
            </Card>

            <Card>
              <CardHeader monoLabel="Data protection" title="Isolation model" />
              <div className="space-y-2 px-4 py-4 text-2xs leading-5 text-muted">
                <p>
                  Every query is scoped by organization. PostgreSQL row-level security backs the API layer, so a bug in one query cannot expose another tenant's
                  products.
                </p>
                <p>Signed download links expire, and source files are stored unchanged with their checksum for traceability.</p>
              </div>
            </Card>
          </div>
        </div>
      )}

      {tab === 'team' && (
        <div className="space-y-3">
          <Card>
            <CardHeader
              monoLabel="Access"
              title="Team members"
              description="Roles control who can upload, edit, review and approve. The owner role cannot be removed here."
              actions={
                isAdmin && (
                  <Button variant="dark" size="sm" icon={<UserPlus className="h-3.5 w-3.5" />} onClick={() => setInviteOpen(true)}>
                    Invite member
                  </Button>
                )
              }
            />
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] border-collapse text-left">
                <thead>
                  <tr className="border-b border-line bg-paper/60">
                    {['Member', 'Role', 'Joined', ''].map((heading) => (
                      <th key={heading} className="px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-muted">
                        {heading}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {members.map((member) => (
                    <tr key={member.id} className="hover:bg-paper/50">
                      <td className="px-4 py-3">
                        <div className="text-[13px] font-medium text-ink">{member.fullName}</div>
                        <div className="text-2xs text-muted">{member.email}</div>
                      </td>
                      <td className="px-4 py-3">
                        {member.role === 'owner' || !isAdmin ? (
                          <Badge tone={member.role === 'owner' ? 'accent' : 'neutral'}>{member.role}</Badge>
                        ) : (
                          <Select
                            value={member.role}
                            onChange={(event) => changeRole.mutate({ id: member.id, role: event.target.value as Role })}
                            className="h-7 w-auto text-2xs"
                            aria-label={`Role for ${member.email}`}
                          >
                            {(['admin', 'editor', 'reviewer'] as Role[]).map((role) => (
                              <option key={role} value={role}>
                                {role}
                              </option>
                            ))}
                          </Select>
                        )}
                        <div className="mt-1 max-w-[260px] text-[10px] leading-4 text-muted">{ROLE_HINT[member.role]}</div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3 text-2xs text-muted">{formatDate(member.createdAt)}</td>
                      <td className="px-4 py-3 text-right">
                        {isAdmin && member.role !== 'owner' && member.userId !== session?.user.id && (
                          <Button variant="ghost" size="icon" aria-label={`Remove ${member.email}`} onClick={() => setRemoveMember(member)}>
                            <Trash2 className="h-3.5 w-3.5 text-danger/70" />
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          {isAdmin && (
            <Card>
              <CardHeader
                monoLabel="Pending"
                title="Pending invitations"
                description="Invitations that have not been accepted yet. Resending replaces the previous link."
                actions={<Badge tone="neutral">{invitations.length}</Badge>}
              />
              {invitationsLoading ? (
                <div className="space-y-2 p-4" data-testid="invitations-loading">
                  <Skeleton className="h-12" />
                  <Skeleton className="h-12" />
                </div>
              ) : invitationsError ? (
                <div className="p-4">
                  <Callout tone="danger" title="Could not load pending invitations">
                    <div className="mt-2">
                      <Button size="sm" variant="secondary" onClick={() => void refetchInvitations()}>
                        Retry
                      </Button>
                    </div>
                  </Callout>
                </div>
              ) : invitations.length === 0 ? (
                <EmptyState
                  icon={<Clock className="h-5 w-5" />}
                  title="No pending invitations"
                  description="Invite a teammate and share the one-time link with them."
                />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[760px] border-collapse text-left">
                    <thead>
                      <tr className="border-b border-line bg-paper/60">
                        {['Email', 'Role', 'Expires', 'Created', ''].map((heading) => (
                          <th key={heading} className="px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-muted">
                            {heading}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {invitations.map((invitation) => (
                        <tr key={invitation.id} className="hover:bg-paper/50">
                          <td className="px-4 py-3 text-[13px] text-ink">{invitation.email}</td>
                          <td className="px-4 py-3">
                            <Badge tone="neutral">{invitation.role}</Badge>
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-2xs text-muted">
                            <div>{formatDate(invitation.expiresAt)}</div>
                            <div className="text-[10px]">{expiryLabel(invitation.expiresAt)}</div>
                          </td>
                          <td className="whitespace-nowrap px-4 py-3 text-2xs text-muted">{formatDate(invitation.createdAt)}</td>
                          <td className="px-4 py-3">
                            <div className="flex justify-end gap-1">
                              <Button
                                size="sm"
                                variant="ghost"
                                icon={<RefreshCw className="h-3.5 w-3.5" />}
                                loading={resend.isPending && resend.variables?.id === invitation.id}
                                onClick={() => resend.mutate(invitation)}
                                aria-label={`Resend invitation for ${invitation.email}`}
                              >
                                Resend
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                icon={<Trash2 className="h-3.5 w-3.5 text-danger/70" />}
                                onClick={() => setRevokeTarget(invitation)}
                                aria-label={`Revoke invitation for ${invitation.email}`}
                              >
                                Revoke
                              </Button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          )}
        </div>
      )}

      {tab === 'rules' && (
        <div className="space-y-3">
          <Callout tone="info" title="Validation is deterministic">
            Rules run against extracted values and their units. Global rules are maintained by CatalogOS; workspace rules can be disabled or tightened by an admin.
          </Callout>
          <Card>
            <CardHeader monoLabel="Policy" title="Validation rules" description={`${rules.filter((rule) => rule.active).length} active rules across ${new Set(rules.map((rule) => rule.category ?? 'general')).size} categories.`} />
            {rules.length === 0 ? (
              <EmptyState icon={<ShieldCheck className="h-5 w-5" />} title="No validation rules loaded" description="Seed the database to load the global rule set." />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[820px] border-collapse text-left">
                  <thead>
                    <tr className="border-b border-line bg-paper/60">
                      {['Code', 'Category', 'Type', 'Severity', 'Message', 'Scope', ''].map((heading) => (
                        <th key={heading} className="px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-muted">
                          {heading}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {rules.map((rule) => (
                      <tr key={rule.id} className={cn('hover:bg-paper/50', !rule.active && 'opacity-60')}>
                        <td className="whitespace-nowrap px-4 py-2.5 font-mono text-2xs text-ink">{rule.code}</td>
                        <td className="px-4 py-2.5 text-2xs text-muted">{rule.category ? titleCase(rule.category) : '—'}</td>
                        <td className="px-4 py-2.5 font-mono text-[10px] text-muted">{rule.ruleType}</td>
                        <td className="px-4 py-2.5">
                          <Badge tone={rule.severity === 'critical' ? 'danger' : rule.severity === 'warning' ? 'warning' : 'info'}>{rule.severity}</Badge>
                        </td>
                        <td className="max-w-[300px] px-4 py-2.5 text-2xs text-ink-soft">{rule.message}</td>
                        <td className="px-4 py-2.5">
                          <Badge tone={rule.isGlobal ? 'neutral' : 'accent'}>{rule.isGlobal ? 'global' : 'workspace'}</Badge>
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <label className="inline-flex cursor-pointer items-center gap-1.5 text-2xs text-muted">
                            <input
                              type="checkbox"
                              checked={rule.active}
                              disabled={rule.isGlobal || !isAdmin}
                              onChange={() => toggleRule.mutate({ id: rule.id, active: !rule.active })}
                              className="h-3.5 w-3.5"
                            />
                            active
                          </label>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </div>
      )}

      {tab === 'audit' && isAdmin && (
        <Card>
          <CardHeader
            monoLabel="Traceability"
            title="Workspace audit log"
            description="Every upload, edit, approval and export is attributed to a user. Records are append-only."
            actions={<Badge tone="neutral">{audit.length} events</Badge>}
          />
          {audit.length === 0 ? (
            <EmptyState icon={<History className="h-5 w-5" />} title="No audit events yet" description="Upload files or edit a product to start the trail." />
          ) : (
            <ul className="divide-y divide-line">
              {audit.map((entry) => (
                <li key={entry.id} className="flex items-start gap-3 px-4 py-2.5">
                  <ScrollText className="mt-0.5 h-3.5 w-3.5 shrink-0 text-muted" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-2xs text-ink">{entry.action}</span>
                      <span className="text-[10px] text-muted">{entry.entityType}</span>
                    </div>
                    <div className="mt-0.5 text-2xs text-muted">
                      {entry.actorEmail ?? 'system'}
                      {Object.keys(entry.metadata ?? {}).length > 0 && (
                        <span className="ml-2 font-mono text-[10px] text-muted/80">{JSON.stringify(entry.metadata).slice(0, 140)}</span>
                      )}
                    </div>
                  </div>
                  <span className="shrink-0 font-mono text-[10px] text-muted" title={formatDateTime(entry.createdAt)}>
                    {formatRelative(entry.createdAt)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      <Modal
        open={inviteOpen}
        onClose={closeInvite}
        title="Invite a team member"
        description="No email is sent automatically. After creating the invitation you will get a one-time link to share with your teammate."
        footer={
          <>
            <Button variant="ghost" onClick={closeInvite}>
              Cancel
            </Button>
            <Button
              variant="dark"
              icon={<UserPlus className="h-3.5 w-3.5" />}
              disabled={!inviteEmail.includes('@')}
              loading={invite.isPending}
              onClick={() => invite.mutate()}
            >
              Create invitation
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field
            label="Work email"
            required
            htmlFor="invite-email"
            hint="The invitation is bound to this address."
          >
            <Input id="invite-email" type="email" value={inviteEmail} onChange={(event) => setInviteEmail(event.target.value)} placeholder="name@company.com" autoFocus />
          </Field>
          <Field label="Role" htmlFor="invite-role">
            <Select id="invite-role" value={inviteRole} onChange={(event) => setInviteRole(event.target.value as Exclude<Role, 'owner'>)}>
              {(['admin', 'editor', 'reviewer'] as Exclude<Role, 'owner'>[]).map((role) => (
                <option key={role} value={role}>
                  {titleCase(role)}
                </option>
              ))}
            </Select>
          </Field>
          <p className="text-2xs leading-5 text-muted">{ROLE_HINT[inviteRole]}</p>
        </div>
      </Modal>

      <Modal
        open={Boolean(share)}
        onClose={closeShare}
        title="Invitation link"
        description="Share this one-time link with the invitee."
        width="lg"
        footer={
          <Button variant="dark" onClick={closeShare}>
            Done
          </Button>
        }
      >
        {share && <ShareInviteLink result={share.result} replaced={share.replaced} />}
      </Modal>

      <ConfirmDialog
        open={Boolean(removeMember)}
        onClose={() => setRemoveMember(null)}
        onConfirm={() => removeMember && remove.mutate(removeMember.id)}
        title="Remove this member?"
        description={`${removeMember?.fullName ?? ''} will immediately lose access to this workspace. Their audit history is preserved.`}
        confirmLabel="Remove member"
        loading={remove.isPending}
      />

      <ConfirmDialog
        open={Boolean(revokeTarget)}
        onClose={() => setRevokeTarget(null)}
        onConfirm={() => revokeTarget && revoke.mutate(revokeTarget)}
        title="Revoke this invitation?"
        description={`${revokeTarget?.email ?? ''} will no longer be able to use their invitation link. You can create a new invitation afterwards.`}
        confirmLabel="Revoke invitation"
        loading={revoke.isPending}
      />
    </div>
  );
}
