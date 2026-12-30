import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageSummary } from '@catalogos/shared';
import type { Session } from '@catalogos/shared';
import type { InviteMemberResponse, MemberRecord, PendingInvitation } from '@/lib/types';
import { makeOrganization, makeSession } from '@/test/fixtures';

const authMock = vi.hoisted(() => ({
  session: null as Session | null,
  loading: false,
  hasRole: vi.fn(),
  logout: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({ useAuth: () => authMock }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return { ...actual, api: vi.fn() };
});

import { api, ApiError } from '@/lib/api';
import { toast } from '@/lib/toast';
import { buildInviteLink } from '@/lib/invite-links';
import SettingsPage from './SettingsPage';

const apiMock = vi.mocked(api);

const organization = makeOrganization();
const usage: UsageSummary = {
  subscription: {
    plan: 'team',
    status: 'active',
    productsUsed: 120,
    productLimit: 5000,
    seats: 5,
    currentPeriodEnd: '2026-12-01T00:00:00.000Z',
  },
  members: 3,
  projects: 2,
};

const DAY_MS = 86_400_000;

// Relative to the current time so the expiry label never depends on the calendar day
// the suite happens to run.
const pendingInvitation: PendingInvitation = {
  id: 'inv_1',
  email: 'newteammate@example.com',
  role: 'editor',
  expiresAt: new Date(Date.now() + 10 * DAY_MS).toISOString(),
  createdAt: new Date(Date.now() - 2 * DAY_MS).toISOString(),
};

const inviteResponse: InviteMemberResponse = {
  email: 'newteammate@example.com',
  role: 'editor',
  requiresPassword: true,
  inviteToken: 'fresh/token+value',
};

type Handler = () => Promise<unknown>;

const handlers: Record<
  'organization' | 'members' | 'usage' | 'rules' | 'audit' | 'invitations' | 'invite' | 'revoke',
  Handler
> = {
  organization: () => Promise.resolve(organization),
  members: () => Promise.resolve([] as MemberRecord[]),
  usage: () => Promise.resolve(usage),
  rules: () => Promise.resolve([]),
  audit: () => Promise.resolve([]),
  invitations: () => Promise.resolve([] as PendingInvitation[]),
  invite: () => Promise.resolve(inviteResponse),
  revoke: () => Promise.resolve({ ok: true }),
};

function installApi() {
  apiMock.mockImplementation((async (path: string) => {
    if (path === '/api/organization') return handlers.organization();
    if (path === '/api/members') return handlers.members();
    if (path === '/api/usage') return handlers.usage();
    if (path === '/api/validation-rules') return handlers.rules();
    if (path === '/api/audit?limit=150') return handlers.audit();
    if (path === '/api/invitations') return handlers.invitations();
    if (path === '/api/members/invite') return handlers.invite();
    if (path.startsWith('/api/invitations/')) return handlers.revoke();
    throw new Error(`Unhandled API call: ${path}`);
  }) as unknown as typeof api);
}

function renderSettings(client: QueryClient) {
  return render(
    <QueryClientProvider client={client}>
      <SettingsPage />
    </QueryClientProvider>,
  );
}

function makeClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

async function openTeamTab() {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: /^Team/ }));
  return user;
}

describe('SettingsPage invitation management', () => {
  let client: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    authMock.session = makeSession({ role: 'admin' });
    authMock.hasRole.mockReturnValue(true);
    handlers.organization = () => Promise.resolve(organization);
    handlers.members = () => Promise.resolve([] as MemberRecord[]);
    handlers.usage = () => Promise.resolve(usage);
    handlers.rules = () => Promise.resolve([]);
    handlers.audit = () => Promise.resolve([]);
    handlers.invitations = () => Promise.resolve([] as PendingInvitation[]);
    handlers.invite = () => Promise.resolve(inviteResponse);
    handlers.revoke = () => Promise.resolve({ ok: true });
    installApi();
    client = makeClient();
  });

  it('shows a loading state while pending invitations are fetched', async () => {
    handlers.invitations = () => new Promise(() => undefined);
    renderSettings(client);

    await openTeamTab();

    expect(await screen.findByTestId('invitations-loading')).toBeInTheDocument();
    expect(apiMock).toHaveBeenCalledWith('/api/invitations');
  });

  it('shows an empty state when there are no pending invitations', async () => {
    renderSettings(client);
    await openTeamTab();

    expect(await screen.findByText('No pending invitations')).toBeInTheDocument();
  });

  it('lists pending invitations with email, role, expiry and creation date', async () => {
    handlers.invitations = () => Promise.resolve([pendingInvitation]);
    renderSettings(client);
    await openTeamTab();

    expect(await screen.findByText('newteammate@example.com')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Resend invitation for newteammate@example.com/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Revoke invitation for newteammate@example.com/ })).toBeInTheDocument();
    expect(screen.getByText('editor')).toBeInTheDocument();
    expect(screen.getByText(/in \d+ days?|expired/)).toBeInTheDocument();
  });

  it('shows an error state with retry when invitations cannot be loaded', async () => {
    handlers.invitations = () => Promise.reject(new Error('Network unavailable'));
    renderSettings(client);
    await openTeamTab();

    expect(await screen.findByText('Could not load pending invitations')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('creates an invitation, shows the copyable link and states no email is sent', async () => {
    renderSettings(client);
    const user = await openTeamTab();

    await user.click(screen.getByRole('button', { name: /Invite member/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite a team member' });
    const emailInput = within(dialog).getByLabelText(/Work email/) as HTMLInputElement;
    fireEvent.change(emailInput, { target: { value: 'newteammate@example.com' } });
    const createButton = within(dialog).getByRole('button', { name: /Create invitation/ });
    expect(createButton).toBeEnabled();
    await user.click(createButton);
    await waitFor(() =>
      expect(apiMock).toHaveBeenCalledWith('/api/members/invite', expect.anything()),
    );

    const linkDialog = await screen.findByRole('dialog', { name: 'Invitation link' });
    const link = buildInviteLink(window.location.origin, inviteResponse.inviteToken);
    expect(within(linkDialog).getByLabelText('Invitation link')).toHaveValue(link);
    expect(within(linkDialog).getByText('No email is sent automatically')).toBeInTheDocument();
    expect(within(linkDialog).getByText(/must set a password/)).toBeInTheDocument();
    expect(apiMock).toHaveBeenCalledWith('/api/members/invite', {
      method: 'POST',
      body: { email: 'newteammate@example.com', role: 'editor' },
    });
    expect(toast.success).toHaveBeenCalledWith(
      'Invitation created',
      'Copy the link and share it with the invitee.',
    );
  });

  it('explains that existing-password invitees must authenticate with their current password', async () => {
    handlers.invite = () => Promise.resolve({ ...inviteResponse, requiresPassword: false });
    renderSettings(client);
    const user = await openTeamTab();

    await user.click(screen.getByRole('button', { name: /Invite member/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite a team member' });
    fireEvent.change(within(dialog).getByLabelText(/Work email/), {
      target: { value: 'existing@example.com' },
    });
    await user.click(within(dialog).getByRole('button', { name: /Create invitation/ }));

    const linkDialog = await screen.findByRole('dialog', { name: 'Invitation link' });
    expect(within(linkDialog).getByText(/already has a CatalogOS account/)).toBeInTheDocument();
    expect(within(linkDialog).getByText(/existing password/)).toBeInTheDocument();
    expect(within(linkDialog).queryByText(/must set a password/)).not.toBeInTheDocument();
  });

  it('copies the invitation link through the clipboard API', async () => {
    renderSettings(client);
    const user = await openTeamTab();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    await user.click(screen.getByRole('button', { name: /Invite member/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite a team member' });
    fireEvent.change(within(dialog).getByLabelText(/Work email/), {
      target: { value: 'newteammate@example.com' },
    });
    await user.click(within(dialog).getByRole('button', { name: /Create invitation/ }));

    const linkDialog = await screen.findByRole('dialog', { name: 'Invitation link' });
    await user.click(within(linkDialog).getByRole('button', { name: /Copy link/ }));

    const link = buildInviteLink(window.location.origin, inviteResponse.inviteToken);
    expect(writeText).toHaveBeenCalledWith(link);
    expect(toast.success).toHaveBeenCalledWith('Invitation link copied');
  });

  it('reports clipboard failures without losing the link', async () => {
    renderSettings(client);
    const user = await openTeamTab();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    });

    await user.click(screen.getByRole('button', { name: /Invite member/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite a team member' });
    fireEvent.change(within(dialog).getByLabelText(/Work email/), {
      target: { value: 'newteammate@example.com' },
    });
    await user.click(within(dialog).getByRole('button', { name: /Create invitation/ }));

    const linkDialog = await screen.findByRole('dialog', { name: 'Invitation link' });
    await user.click(within(linkDialog).getByRole('button', { name: /Copy link/ }));

    expect(toast.error).toHaveBeenCalledWith(
      'Could not copy the link',
      'Select the link and copy it manually.',
    );
    expect(within(linkDialog).getByLabelText('Invitation link')).toHaveValue(
      buildInviteLink(window.location.origin, inviteResponse.inviteToken),
    );
  });

  it('resends an invitation with a new link and warns that the old link is invalid', async () => {
    handlers.invitations = () => Promise.resolve([pendingInvitation]);
    handlers.invite = () =>
      Promise.resolve({ ...inviteResponse, inviteToken: 'replacement-token' });
    renderSettings(client);
    const user = await openTeamTab();

    await user.click(
      await screen.findByRole('button', {
        name: /Resend invitation for newteammate@example.com/,
      }),
    );

    const linkDialog = await screen.findByRole('dialog', { name: 'Invitation link' });
    expect(within(linkDialog).getByLabelText('Invitation link')).toHaveValue(
      buildInviteLink(window.location.origin, 'replacement-token'),
    );
    expect(
      within(linkDialog).getByText('The previous invitation link is no longer valid.'),
    ).toBeInTheDocument();
    expect(apiMock).toHaveBeenCalledWith('/api/members/invite', {
      method: 'POST',
      body: { email: 'newteammate@example.com', role: 'editor' },
    });
    expect(toast.success).toHaveBeenCalledWith(
      'New invitation link created',
      'The previous link is no longer valid.',
    );
  });

  it('requires confirmation before revoking an invitation', async () => {
    handlers.invitations = () => Promise.resolve([pendingInvitation]);
    renderSettings(client);
    const user = await openTeamTab();

    await user.click(
      await screen.findByRole('button', {
        name: /Revoke invitation for newteammate@example.com/,
      }),
    );

    const dialog = await screen.findByRole('dialog', { name: 'Revoke this invitation?' });
    expect(apiMock).not.toHaveBeenCalledWith('/api/invitations/inv_1', { method: 'DELETE' });

    await user.click(within(dialog).getByRole('button', { name: 'Revoke invitation' }));

    await waitFor(() => {
      expect(apiMock).toHaveBeenCalledWith('/api/invitations/inv_1', { method: 'DELETE' });
    });
  });

  it('invalidates invitation and usage queries after a successful revoke', async () => {
    handlers.invitations = () => Promise.resolve([pendingInvitation]);
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    renderSettings(client);
    const user = await openTeamTab();

    await user.click(
      await screen.findByRole('button', {
        name: /Revoke invitation for newteammate@example.com/,
      }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Revoke this invitation?' });
    await user.click(within(dialog).getByRole('button', { name: 'Revoke invitation' }));

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith(
        'Invitation revoked',
        'The link can no longer be used.',
      );
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['invitations'] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['usage'] });
  });

  it('refreshes the list when a revoke returns 404', async () => {
    handlers.invitations = () => Promise.resolve([pendingInvitation]);
    handlers.revoke = () => Promise.reject(new ApiError(404, 'Invitation not found'));
    renderSettings(client);
    const user = await openTeamTab();

    await user.click(
      await screen.findByRole('button', {
        name: /Revoke invitation for newteammate@example.com/,
      }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Revoke this invitation?' });
    const loadsBefore = apiMock.mock.calls.filter(([path]) => path === '/api/invitations').length;
    await user.click(within(dialog).getByRole('button', { name: 'Revoke invitation' }));

    await waitFor(() => {
      expect(toast.info).toHaveBeenCalledWith(
        'Invitation already gone',
        'It may have been accepted or revoked already.',
      );
    });
    await waitFor(() => {
      const loadsAfter = apiMock.mock.calls.filter(([path]) => path === '/api/invitations').length;
      expect(loadsAfter).toBeGreaterThan(loadsBefore);
    });
    expect(screen.queryByRole('dialog', { name: 'Revoke this invitation?' })).not.toBeInTheDocument();
  });

  it('hides invitation management controls from non-admin users', async () => {
    authMock.session = makeSession({ role: 'editor' });
    authMock.hasRole.mockReturnValue(false);
    renderSettings(client);
    await openTeamTab();

    expect(await screen.findByText('Team members')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Invite member/ })).not.toBeInTheDocument();
    expect(screen.queryByText('Pending invitations')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Resend invitation/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Revoke invitation/ })).not.toBeInTheDocument();
    expect(apiMock).not.toHaveBeenCalledWith('/api/invitations');
  });
});
