import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { AlertTriangle, ArrowRight } from 'lucide-react';
import { AuthShell } from '@/components/AuthShell';
import { Button, Field, Input, Select } from '@/components/ui';
import { useAuth } from '@/lib/auth';
import { toast } from '@/lib/toast';

const INDUSTRIES = [
  'Electrical components',
  'Circuit protection',
  'Wiring accessories',
  'Cables and wires',
  'Connectors and terminals',
  'Industrial control',
  'Other manufacturing',
];

const COUNTRIES = ['Germany', 'Netherlands', 'France', 'Italy', 'Spain', 'United Kingdom', 'Poland', 'Sweden', 'United States', 'Other'];

export default function RegisterPage() {
  const { register } = useAuth();
  const navigate = useNavigate();
  const [form, setForm] = useState({
    fullName: '',
    email: '',
    password: '',
    organizationName: '',
    industry: INDUSTRIES[0]!,
    country: 'Germany',
  });
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const update = (key: keyof typeof form) => (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm((prev) => ({ ...prev, [key]: event.target.value }));

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    if (form.password.length < 8) {
      setError('Use at least 8 characters for the password.');
      return;
    }
    setLoading(true);
    try {
      await register(form);
      toast.success('Workspace created', 'Upload your first catalogue file to begin extraction.');
      navigate('/', { replace: true });
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell
      title="Create your organization"
      subtitle="One isolated workspace per manufacturer. Your catalogue data is never shared across organizations."
      footer={
        <>
          Already have a workspace?{' '}
          <Link to="/login" className="font-medium text-ink underline decoration-line-strong underline-offset-2 hover:text-accent">
            Sign in
          </Link>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Your name" htmlFor="fullName" required>
            <Input id="fullName" required value={form.fullName} onChange={update('fullName')} placeholder="Lena Fischer" />
          </Field>
          <Field label="Work email" htmlFor="email" required>
            <Input id="email" type="email" required value={form.email} onChange={update('email')} placeholder="you@company.com" />
          </Field>
        </div>
        <Field label="Password" htmlFor="password" required hint="Minimum 8 characters.">
          <Input id="password" type="password" required value={form.password} onChange={update('password')} placeholder="••••••••" />
        </Field>
        <Field label="Organization name" htmlFor="organizationName" required>
          <Input id="organizationName" required value={form.organizationName} onChange={update('organizationName')} placeholder="Nordkraft Elektro GmbH" />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Industry" htmlFor="industry">
            <Select id="industry" value={form.industry} onChange={update('industry')}>
              {INDUSTRIES.map((industry) => (
                <option key={industry}>{industry}</option>
              ))}
            </Select>
          </Field>
          <Field label="Country" htmlFor="country">
            <Select id="country" value={form.country} onChange={update('country')}>
              {COUNTRIES.map((country) => (
                <option key={country}>{country}</option>
              ))}
            </Select>
          </Field>
        </div>

        {error && (
          <div className="flex items-start gap-2 rounded-sm border border-danger/20 bg-danger-soft px-3 py-2 text-xs text-danger">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            {error}
          </div>
        )}

        <Button type="submit" variant="dark" size="lg" className="w-full" loading={loading}>
          Create workspace <ArrowRight className="h-4 w-4" />
        </Button>
        <p className="text-[11px] leading-5 text-muted">
          You start on the Starter plan with 500 products and 3 seats. No payment details are required for the pilot.
        </p>
      </form>
    </AuthShell>
  );
}
