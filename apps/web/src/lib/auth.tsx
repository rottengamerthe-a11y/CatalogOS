import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Session } from '@catalogos/shared';
import { api, ApiError, getToken, setToken } from './api';

interface AuthContextValue {
  session: Session | null;
  loading: boolean;
  login: (email: string, password: string) => Promise<Session>;
  register: (input: {
    email: string;
    password: string;
    fullName: string;
    organizationName: string;
    industry?: string;
    country?: string;
  }) => Promise<Session>;
  acceptInvite: (input: { token: string; email: string; password: string }) => Promise<Session>;
  acceptInviteAuthenticated: (token: string) => Promise<Session>;
  logout: () => void;
  hasRole: (...roles: Session['role'][]) => boolean;
  isInternal: boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const queryClient = useQueryClient();

  useEffect(() => {
    let active = true;
    const token = getToken();
    if (!token) {
      setLoading(false);
      return;
    }
    api<Session>('/api/auth/me')
      .then((next) => {
        if (active) {
          setSession(next);
          setToken(next.token);
        }
      })
      .catch(() => {
        setToken(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const onUnauthorized = () => {
      setToken(null);
      setSession(null);
      queryClient.clear();
    };
    window.addEventListener('catalogos:unauthorized', onUnauthorized);
    return () => window.removeEventListener('catalogos:unauthorized', onUnauthorized);
  }, [queryClient]);

  const login = useCallback(
    async (email: string, password: string) => {
      const next = await api<Session>('/api/auth/login', { method: 'POST', body: { email, password } });
      setToken(next.token);
      setSession(next);
      queryClient.clear();
      return next;
    },
    [queryClient],
  );

  const register = useCallback(
    async (input: Parameters<AuthContextValue['register']>[0]) => {
      try {
        const next = await api<Session>('/api/auth/register', { method: 'POST', body: input });
        setToken(next.token);
        setSession(next);
        queryClient.clear();
        return next;
      } catch (err) {
        if (err instanceof ApiError) throw err;
        throw new Error('Could not create the workspace');
      }
    },
    [queryClient],
  );

  const acceptInvite = useCallback(
    async (input: { token: string; email: string; password: string }) => {
      const next = await api<Session>('/api/auth/accept-invite', { method: 'POST', body: input });
      setToken(next.token);
      setSession(next);
      queryClient.clear();
      return next;
    },
    [queryClient],
  );

  const acceptInviteAuthenticated = useCallback(
    async (token: string) => {
      const next = await api<Session>('/api/auth/accept-invite/authenticated', {
        method: 'POST',
        body: { token },
      });
      setToken(next.token);
      setSession(next);
      queryClient.clear();
      return next;
    },
    [queryClient],
  );

  const logout = useCallback(() => {
    const token = getToken();
    setToken(null);
    setSession(null);
    queryClient.clear();
    // Revoke the session server-side. Best effort: the local session is cleared even if
    // the network call fails, and the token is already removed from storage.
    if (token) {
      void fetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => undefined);
    }
  }, [queryClient]);

  const value = useMemo<AuthContextValue>(
    () => ({
      session,
      loading,
      login,
      register,
      acceptInvite,
      acceptInviteAuthenticated,
      logout,
      hasRole: (...roles) => Boolean(session && roles.includes(session.role)),
      isInternal: Boolean(session?.user.isInternal),
    }),
    [session, loading, login, register, acceptInvite, acceptInviteAuthenticated, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used inside AuthProvider');
  return context;
}
