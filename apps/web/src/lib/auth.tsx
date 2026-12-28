import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Session } from '@catalogos/shared';
import { api, ApiError, getToken, isShowcaseMode, setToken } from './api';
import { toast } from './toast';

export const DEMO_SESSION: Session = {
  token: 'demo-showcase-token',
  user: {
    id: '00000000-0000-4000-8000-000000000001',
    email: 'alex.mercer@yorven.in',
    fullName: 'Alex Mercer',
    isInternal: false,
    createdAt: '2026-01-15T09:00:00.000Z',
  },
  organization: {
    id: '00000000-0000-4000-8000-000000000010',
    name: 'Yorven Demo Catalog',
    slug: 'yorven-demo-catalog',
    industry: 'Industrial Electrical & Switchgear',
    productCategory: 'Circuit Protection & Distribution',
    country: 'Global',
    unitSystem: 'metric',
    logoUrl: null,
    plan: 'Enterprise Showcase',
    productLimit: 5000,
    createdAt: '2026-01-15T09:00:00.000Z',
  },
  role: 'admin',
};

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
  const showcase = isShowcaseMode();
  const [session, setSession] = useState<Session | null>(() => (showcase ? DEMO_SESSION : null));
  const [loading, setLoading] = useState(() => !showcase);
  const queryClient = useQueryClient();

  useEffect(() => {
    if (showcase) return;
    let active = true;
    const token = getToken();
    if (!token) {
      setSession(DEMO_SESSION);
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
        if (active) {
          setToken(null);
          setSession(DEMO_SESSION);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [showcase]);

  useEffect(() => {
    const onUnauthorized = () => {
      if (showcase) return;
      setToken(null);
      setSession(DEMO_SESSION);
    };
    window.addEventListener('catalogos:unauthorized', onUnauthorized);
    return () => window.removeEventListener('catalogos:unauthorized', onUnauthorized);
  }, [showcase]);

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
    if (showcase) {
      setSession(DEMO_SESSION);
      toast.info('Demo mode — sign out disabled');
      return;
    }
    const token = getToken();
    setToken(null);
    setSession(DEMO_SESSION);
    toast.info('Demo mode — sign out disabled');
    if (token) {
      void fetch('/api/auth/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => undefined);
    }
  }, [showcase]);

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
