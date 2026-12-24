import type { ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@catalogos/shared';
import { makeSession } from '@/test/fixtures';

vi.mock('./api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api')>();
  return { ...actual, api: vi.fn() };
});

import { api } from './api';
import { AuthProvider, useAuth } from './auth';

const apiMock = vi.mocked(api);

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const clearSpy = vi.spyOn(queryClient, 'clear');
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>{children}</AuthProvider>
    </QueryClientProvider>
  );
  const view = renderHook(() => useAuth(), { wrapper });
  return { queryClient, clearSpy, ...view };
}

describe('AuthProvider invitation acceptance', () => {
  beforeEach(() => {
    apiMock.mockReset();
    localStorage.clear();
  });

  it('accepts an invitation with credentials and stores the returned session', async () => {
    const session = makeSession({ token: 'new-session-token' });
    apiMock.mockResolvedValueOnce(session);
    const { result, clearSpy } = setup();

    let returned: Session | undefined;
    await act(async () => {
      returned = await result.current.acceptInvite({
        token: 'invite-token',
        email: 'invitee@example.com',
        password: 'password123',
      });
    });

    expect(apiMock).toHaveBeenCalledTimes(1);
    expect(apiMock).toHaveBeenCalledWith('/api/auth/accept-invite', {
      method: 'POST',
      body: {
        token: 'invite-token',
        email: 'invitee@example.com',
        password: 'password123',
      },
    });
    expect(returned).toEqual(session);
    expect(result.current.session).toEqual(session);
    expect(localStorage.getItem('catalogos.token')).toBe('new-session-token');
    expect(clearSpy).toHaveBeenCalled();
  });

  it('accepts an invitation for an authenticated session', async () => {
    const session = makeSession({ token: 'joined-session-token' });
    apiMock.mockResolvedValueOnce(session);
    const { result, clearSpy } = setup();

    let returned: Session | undefined;
    await act(async () => {
      returned = await result.current.acceptInviteAuthenticated('invite-token');
    });

    expect(apiMock).toHaveBeenCalledTimes(1);
    expect(apiMock).toHaveBeenCalledWith('/api/auth/accept-invite/authenticated', {
      method: 'POST',
      body: { token: 'invite-token' },
    });
    expect(returned).toEqual(session);
    expect(result.current.session).toEqual(session);
    expect(localStorage.getItem('catalogos.token')).toBe('joined-session-token');
    expect(clearSpy).toHaveBeenCalled();
  });

  it('propagates failures without storing a session or token', async () => {
    const error = new Error('This invitation link is invalid or has expired');
    apiMock.mockRejectedValueOnce(error);
    const { result } = setup();

    await act(async () => {
      await expect(
        result.current.acceptInvite({
          token: 'invite-token',
          email: 'invitee@example.com',
          password: 'password123',
        }),
      ).rejects.toBe(error);
    });

    expect(result.current.session).toBeNull();
    expect(localStorage.getItem('catalogos.token')).toBeNull();
  });
});
