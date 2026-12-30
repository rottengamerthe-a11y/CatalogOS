import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@catalogos/shared';
import { ApiError } from '@/lib/api';
import {
  GENERIC_INVITE_ERROR,
  NULL_PASSWORD_ERROR,
  WRONG_ACCOUNT_ERROR,
} from '@/lib/invite-links';
import { makeSession } from '@/test/fixtures';

const authMock = vi.hoisted(() => ({
  session: null as Session | null,
  loading: false,
  acceptInvite: vi.fn(),
  acceptInviteAuthenticated: vi.fn(),
  logout: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({ useAuth: () => authMock }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

import { toast } from '@/lib/toast';
import AcceptInvitePage from './AcceptInvitePage';

function setInviteUrl(token = 'raw-invite-token') {
  window.history.replaceState(null, '', `/accept-invite#token=${encodeURIComponent(token)}`);
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/accept-invite']}>
      <Routes>
        <Route path="/accept-invite" element={<AcceptInvitePage />} />
        <Route path="/" element={<div>Home page</div>} />
        <Route path="/login" element={<div>Login page</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

async function fillCredentialForm(
  user: ReturnType<typeof userEvent.setup>,
  {
    email = 'invitee@example.com',
    password = 'password123',
    confirm = password,
  }: { email?: string; password?: string; confirm?: string } = {},
) {
  await user.clear(screen.getByLabelText(/Email/));
  await user.type(screen.getByLabelText(/Email/), email);
  await user.clear(screen.getByLabelText(/^Password/));
  await user.type(screen.getByLabelText(/^Password/), password);
  await user.clear(screen.getByLabelText(/Confirm password/));
  await user.type(screen.getByLabelText(/Confirm password/), confirm);
}

describe('AcceptInvitePage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.session = null;
    authMock.loading = false;
    authMock.acceptInvite.mockResolvedValue(makeSession());
    authMock.acceptInviteAuthenticated.mockResolvedValue(makeSession());
  });

  it('captures the fragment token and removes it from the visible URL', () => {
    setInviteUrl('raw-invite-token');
    renderPage();

    expect(window.location.hash).toBe('');
    expect(window.location.pathname).toBe('/accept-invite');
    expect(screen.getByRole('button', { name: /Accept invitation/ })).toBeInTheDocument();
  });

  it('shows a clear message when the link is missing and never calls the API', () => {
    window.history.replaceState(null, '', '/accept-invite');
    renderPage();

    expect(screen.getByText('Invitation link missing')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Accept invitation/ })).not.toBeInTheDocument();
    expect(authMock.acceptInvite).not.toHaveBeenCalled();
    expect(authMock.acceptInviteAuthenticated).not.toHaveBeenCalled();
  });

  it('accepts an invitation for a new account and redirects home', async () => {
    setInviteUrl('raw-invite-token');
    const user = userEvent.setup();
    renderPage();

    expect(
      screen.getByText(/If you don't have a CatalogOS account yet/),
    ).toBeInTheDocument();
    expect(screen.getByText(/existing password will not be changed/)).toBeInTheDocument();

    await fillCredentialForm(user);
    await user.click(screen.getByRole('button', { name: /Accept invitation/ }));

    await waitFor(() => {
      expect(authMock.acceptInvite).toHaveBeenCalledWith({
        token: 'raw-invite-token',
        email: 'invitee@example.com',
        password: 'password123',
      });
    });
    expect(await screen.findByText('Home page')).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith('Invitation accepted', expect.any(String));
  });

  it('accepts an existing account using its current password', async () => {
    setInviteUrl('existing-user-token');
    const user = userEvent.setup();
    renderPage();

    await fillCredentialForm(user, { email: 'existing@example.com', password: 'current-password' });
    await user.click(screen.getByRole('button', { name: /Accept invitation/ }));

    await waitFor(() => {
      expect(authMock.acceptInvite).toHaveBeenCalledWith({
        token: 'existing-user-token',
        email: 'existing@example.com',
        password: 'current-password',
      });
    });
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });

  it('blocks submission when the confirmation does not match', async () => {
    setInviteUrl();
    const user = userEvent.setup();
    renderPage();

    await fillCredentialForm(user, { confirm: 'different-password' });
    await user.click(screen.getByRole('button', { name: /Accept invitation/ }));

    expect(await screen.findByText('Passwords do not match.')).toBeInTheDocument();
    expect(authMock.acceptInvite).not.toHaveBeenCalled();
  });

  it('enforces password and email bounds before submitting', async () => {
    setInviteUrl();
    const user = userEvent.setup();
    renderPage();

    await fillCredentialForm(user, { password: 'short', confirm: 'short' });
    await user.click(screen.getByRole('button', { name: /Accept invitation/ }));
    expect(await screen.findByText('Password must be at least 8 characters.')).toBeInTheDocument();
    expect(authMock.acceptInvite).not.toHaveBeenCalled();

    await user.clear(screen.getByLabelText(/^Password/));
    const longPassword = 'a'.repeat(257);
    fireEvent.change(screen.getByLabelText(/^Password/), { target: { value: longPassword } });
    fireEvent.change(screen.getByLabelText(/Confirm password/), { target: { value: longPassword } });
    await user.click(screen.getByRole('button', { name: /Accept invitation/ }));
    expect(await screen.findByText('Password must be 256 characters or fewer.')).toBeInTheDocument();
    expect(authMock.acceptInvite).not.toHaveBeenCalled();
  });

  it('rejects an over-long email address', async () => {
    setInviteUrl();
    const user = userEvent.setup();
    renderPage();

    const longEmail = `${'a'.repeat(250)}@example.com`;
    fireEvent.change(screen.getByLabelText(/Email/), { target: { value: longEmail } });
    await user.type(screen.getByLabelText(/^Password/), 'password123');
    await user.type(screen.getByLabelText(/Confirm password/), 'password123');
    await user.click(screen.getByRole('button', { name: /Accept invitation/ }));

    expect(await screen.findByText('Email must be 254 characters or fewer.')).toBeInTheDocument();
    expect(authMock.acceptInvite).not.toHaveBeenCalled();
  });

  it('joins the workspace for a matching signed-in account', async () => {
    setInviteUrl('join-token');
    authMock.session = makeSession({ user: { ...makeSession().user, email: 'member@example.com' } });
    const user = userEvent.setup();
    renderPage();

    expect(screen.getByText(/Signed in as/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Join workspace/ }));

    await waitFor(() => {
      expect(authMock.acceptInviteAuthenticated).toHaveBeenCalledWith('join-token');
    });
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });

  it('explains a signed-in account mismatch, allows sign-out, and preserves the token', async () => {
    setInviteUrl('mismatch-token');
    authMock.session = makeSession({ user: { ...makeSession().user, email: 'someone-else@example.com' } });
    authMock.acceptInviteAuthenticated.mockRejectedValueOnce(
      new ApiError(400, WRONG_ACCOUNT_ERROR),
    );
    const user = userEvent.setup();
    renderPage();

    await user.click(screen.getByRole('button', { name: /Join workspace/ }));

    expect(
      await screen.findByText(/This invitation belongs to a different account/),
    ).toBeInTheDocument();
    expect(screen.getByText('someone-else@example.com')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Sign out and continue/ }));
    expect(authMock.logout).toHaveBeenCalled();

    await fillCredentialForm(user);
    await user.click(screen.getByRole('button', { name: /Accept invitation/ }));

    await waitFor(() => {
      expect(authMock.acceptInvite).toHaveBeenCalledWith({
        token: 'mismatch-token',
        email: 'invitee@example.com',
        password: 'password123',
      });
    });
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });

  it('falls back to the credential form when a password must be set', async () => {
    setInviteUrl('null-password-token');
    authMock.session = makeSession({ user: { ...makeSession().user, email: 'member@example.com' } });
    authMock.acceptInviteAuthenticated.mockRejectedValueOnce(
      new ApiError(400, NULL_PASSWORD_ERROR),
    );
    const user = userEvent.setup();
    renderPage();

    await user.click(screen.getByRole('button', { name: /Join workspace/ }));

    expect(await screen.findByText(NULL_PASSWORD_ERROR)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Accept invitation/ })).toBeInTheDocument();

    await fillCredentialForm(user);
    await user.click(screen.getByRole('button', { name: /Accept invitation/ }));

    await waitFor(() => {
      expect(authMock.acceptInvite).toHaveBeenCalledWith({
        token: 'null-password-token',
        email: 'invitee@example.com',
        password: 'password123',
      });
    });
  });

  it('shows a generic message for invalid, expired, revoked or consumed links', async () => {
    setInviteUrl();
    authMock.acceptInvite.mockRejectedValueOnce(
      new ApiError(400, 'This invitation link is invalid or has expired'),
    );
    const user = userEvent.setup();
    renderPage();

    await fillCredentialForm(user);
    await user.click(screen.getByRole('button', { name: /Accept invitation/ }));

    expect(await screen.findByText(GENERIC_INVITE_ERROR)).toBeInTheDocument();
    expect(authMock.acceptInvite).toHaveBeenCalledTimes(1);
  });

  it('keeps the form and token usable after a wrong password and allows a retry', async () => {
    setInviteUrl('retry-token');
    authMock.acceptInvite
      .mockRejectedValueOnce(new ApiError(400, 'This invitation link is invalid or has expired'))
      .mockResolvedValueOnce(makeSession());
    const user = userEvent.setup();
    renderPage();

    await fillCredentialForm(user, { password: 'wrong-password' });
    await user.click(screen.getByRole('button', { name: /Accept invitation/ }));
    expect(await screen.findByText(GENERIC_INVITE_ERROR)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Accept invitation/ })).toBeEnabled();

    await user.clear(screen.getByLabelText(/^Password/));
    await user.type(screen.getByLabelText(/^Password/), 'correct-password');
    await user.clear(screen.getByLabelText(/Confirm password/));
    await user.type(screen.getByLabelText(/Confirm password/), 'correct-password');
    await user.click(screen.getByRole('button', { name: /Accept invitation/ }));

    await waitFor(() => {
      expect(authMock.acceptInvite).toHaveBeenCalledTimes(2);
    });
    expect(authMock.acceptInvite).toHaveBeenLastCalledWith({
      token: 'retry-token',
      email: 'invitee@example.com',
      password: 'correct-password',
    });
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });

  it('displays seat-limit conflict messages from the backend', async () => {
    setInviteUrl();
    authMock.acceptInvite.mockRejectedValueOnce(
      new ApiError(409, 'Your plan has reached its member limit'),
    );
    const user = userEvent.setup();
    renderPage();

    await fillCredentialForm(user);
    await user.click(screen.getByRole('button', { name: /Accept invitation/ }));

    expect(await screen.findByText('Your plan has reached its member limit')).toBeInTheDocument();
  });

  it('shows rate-limit guidance with the Retry-After delay', async () => {
    setInviteUrl();
    authMock.acceptInvite.mockRejectedValueOnce(
      new ApiError(429, 'Too many invitation attempts', undefined, 30),
    );
    const user = userEvent.setup();
    renderPage();

    await fillCredentialForm(user);
    await user.click(screen.getByRole('button', { name: /Accept invitation/ }));

    expect(await screen.findByText(/Too many invitation attempts/)).toBeInTheDocument();
    expect(screen.getByText(/Try again in 30 seconds/)).toBeInTheDocument();
  });

  it('explains retryable server conflicts', async () => {
    setInviteUrl();
    authMock.acceptInvite.mockRejectedValueOnce(
      new ApiError(503, 'Invitation update in progress'),
    );
    const user = userEvent.setup();
    renderPage();

    await fillCredentialForm(user);
    await user.click(screen.getByRole('button', { name: /Accept invitation/ }));

    expect(
      await screen.findByText(/conflicted with another operation/),
    ).toBeInTheDocument();
  });

  it('disables submission while the request is in progress', async () => {
    setInviteUrl();
    let resolveAccept: (session: Session) => void = () => undefined;
    authMock.acceptInvite.mockReturnValueOnce(
      new Promise<Session>((resolve) => {
        resolveAccept = resolve;
      }),
    );
    const user = userEvent.setup();
    renderPage();

    await fillCredentialForm(user);
    const submit = screen.getByRole('button', { name: /Accept invitation/ });
    await user.click(submit);

    await waitFor(() => expect(submit).toBeDisabled());

    resolveAccept(makeSession());
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });
});
