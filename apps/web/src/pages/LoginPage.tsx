/// <reference types="vite/client" />
import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ArrowRight, AlertTriangle } from 'lucide-react';
import { AuthShell } from '@/components/AuthShell';
import { Button, Field, Input } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { toast } from '@/lib/toast';

const DEMO_ACCOUNTS = import.meta.env.DEV
  ? [
      { label: 'Manufacturer workspace', email: 'demo@nordkraft.de', password: 'demo1234', detail: 'Nordkraft Elektro · owner' },
      { label: 'Onboarding specialist', email: 'operator@catalogos.io', password: 'operator1234', detail: 'Internal operator · 2 customers' },
    ]
  : [];

export default function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setLoading(true);
    try {
      await login(email, password);
      const from = (location.state as { from?: string } | null)?.from;
      navigate(from && from !== '/login' ? from : '/', { replace: true });
      toast.success('Signed in', 'Your workspace is ready.');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell
      title="Sign in to your workspace"
      subtitle="Access your catalogue projects, extraction jobs and validation queue."
      footer={
        <>
          New to CatalogOS?{' '}
          <Link to="/register" className="font-medium text-ink underline decoration-line-strong underline-offset-2 hover:text-accent">
            Create an organization workspace
          </Link>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label="Work email" htmlFor="email">
          <Input
            id="email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="you@manufacturer.com"
          />
        </Field>
        <Field label="Password" htmlFor="password">
          <Input
            id="password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="••••••••"
          />
        </Field>

        {error && (
          <div className="flex items-start gap-2 rounded-sm border border-danger/20 bg-danger-soft px-3 py-2 text-xs text-danger">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {error}
          </div>
        )}

        <Button type="submit" variant="dark" size="lg" className="w-full" loading={loading}>
          Sign in <ArrowRight className="h-4 w-4" />
        </Button>
      </form>

      {import.meta.env.DEV && DEMO_ACCOUNTS.length > 0 && (
        <div className="mt-7">
          <div className="label-mono mb-2">Pilot demo accounts</div>
          <div className="space-y-1.5">
            {DEMO_ACCOUNTS.map((account) => (
              <button
                key={account.email}
                type="button"
                onClick={() => {
                  setEmail(account.email);
                  setPassword(account.password);
                  setError(null);
                }}
                className="flex w-full items-center justify-between gap-3 rounded-sm border border-line bg-surface px-3 py-2 text-left transition-colors hover:border-line-strong hover:bg-paper"
              >
                <div>
                  <div className="text-[12px] font-medium text-ink">{account.label}</div>
                  <div className="font-mono text-[10px] text-muted">{account.email}</div>
                </div>
                <span className="font-mono text-[10px] text-muted">{account.detail}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </AuthShell>
  );
}
