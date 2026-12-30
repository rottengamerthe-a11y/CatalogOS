import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowRight } from 'lucide-react';
import { AuthShell } from '@/components/AuthShell';
import { Button, Callout, Field, Input, Spinner } from '@/components/ui';
import { ApiError } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import {
  GENERIC_INVITE_ERROR,
  NULL_PASSWORD_ERROR,
  WRONG_ACCOUNT_ERROR,
  readInviteToken,
  stripInviteHash,
} from '@/lib/invite-links';
import { toast } from '@/lib/toast';

type View = 'missing' | 'join' | 'credential' | 'mismatch';

interface FieldErrors {
  email?: string;
  password?: string;
  confirm?: string;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validateCredentialForm(email: string, password: string, confirm: string): FieldErrors {
  const errors: FieldErrors = {};
  const trimmed = email.trim();
  if (!trimmed) errors.email = 'Enter the email address the invitation was sent to.';
  else if (trimmed.length > 254) errors.email = 'Email must be 254 characters or fewer.';
  else if (!EMAIL_PATTERN.test(trimmed)) errors.email = 'Enter a valid email address.';

  if (password.length < 8) errors.password = 'Password must be at least 8 characters.';
  else if (password.length > 256) errors.password = 'Password must be 256 characters or fewer.';

  if (confirm !== password) errors.confirm = 'Passwords do not match.';
  return errors;
}

function retrySuffix(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return '';
  return seconds === 1 ? ' Try again in 1 second.' : ` Try again in ${seconds} seconds.`;
}

export default function AcceptInvitePage() {
  const navigate = useNavigate();
  const { session, loading: authLoading, acceptInvite, acceptInviteAuthenticated, logout } = useAuth();

  // Capture the token once, before the fragment is removed from the visible URL.
  const [token] = useState<string | null>(() =>
    typeof window === 'undefined' ? null : readInviteToken(window.location.hash),
  );

  useEffect(() => {
    stripInviteHash();
  }, []);

  const [forcedView, setForcedView] = useState<'credential' | 'mismatch' | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [joining, setJoining] = useState(false);

  const view: View = !token ? 'missing' : (forcedView ?? (session ? 'join' : 'credential'));

  const switchToCredential = (prefillEmail?: string) => {
    setForcedView('credential');
    setFormError(null);
    setFieldErrors({});
    if (prefillEmail) setEmail(prefillEmail);
  };

  const handleCredentialError = (error: unknown) => {
    if (!(error instanceof ApiError)) {
      setFormError('Something went wrong while accepting the invitation. Please try again.');
      return;
    }
    if (error.status === 400) {
      if (error.message === NULL_PASSWORD_ERROR) {
        switchToCredential(email);
        setNotice(error.message);
        return;
      }
      if (error.message === WRONG_ACCOUNT_ERROR) {
        setForcedView('mismatch');
        return;
      }
      setFormError(GENERIC_INVITE_ERROR);
      return;
    }
    if (error.status === 401) {
      switchToCredential(email);
      setNotice('Your session expired. Enter the invitation email and password to continue.');
      return;
    }
    if (error.status === 409) {
      setFormError(error.message);
      return;
    }
    if (error.status === 429) {
      setFormError(`${error.message}${retrySuffix(error.retryAfter)}`);
      return;
    }
    if (error.status === 503) {
      setFormError(`The request conflicted with another operation. Please try again.${retrySuffix(error.retryAfter)}`);
      return;
    }
    setFormError(error.message || 'Something went wrong while accepting the invitation. Please try again.');
  };

  const submitCredential = async (event: FormEvent) => {
    event.preventDefault();
    setFormError(null);
    setNotice(null);
    const errors = validateCredentialForm(email, password, confirm);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    setSubmitting(true);
    try {
      await acceptInvite({ token: token!, email: email.trim(), password });
      toast.success('Invitation accepted', 'You now have access to the workspace.');
      navigate('/', { replace: true });
    } catch (error) {
      handleCredentialError(error);
    } finally {
      setSubmitting(false);
    }
  };

  const joinWorkspace = async () => {
    setFormError(null);
    setNotice(null);
    setJoining(true);
    try {
      await acceptInviteAuthenticated(token!);
      toast.success('Workspace joined', 'You now have access to the invited workspace.');
      navigate('/', { replace: true });
    } catch (error) {
      if (!(error instanceof ApiError)) {
        setFormError('Something went wrong while joining the workspace. Please try again.');
        return;
      }
      if (error.status === 400 && error.message === NULL_PASSWORD_ERROR) {
        switchToCredential(session?.user.email ?? '');
        setNotice(error.message);
        return;
      }
      if (error.status === 400 && error.message === WRONG_ACCOUNT_ERROR) {
        setForcedView('mismatch');
        return;
      }
      if (error.status === 401) {
        switchToCredential('');
        setNotice('Your session expired. Enter the invitation email and password to continue.');
        return;
      }
      if (error.status === 409) {
        setFormError(error.message);
        return;
      }
      if (error.status === 429) {
        setFormError(`${error.message}${retrySuffix(error.retryAfter)}`);
        return;
      }
      if (error.status === 503) {
        setFormError(`The request conflicted with another operation. Please try again.${retrySuffix(error.retryAfter)}`);
        return;
      }
      setFormError(GENERIC_INVITE_ERROR);
    } finally {
      setJoining(false);
    }
  };

  const signOutAndContinue = () => {
    logout();
    switchToCredential('');
    setNotice('You have been signed out. Enter the invitation email and the account password to continue.');
  };

  if (!token) {
    return (
      <AuthShell
        title="Accept your invitation"
        subtitle="Join a CatalogOS workspace and start working with your team."
      >
        <Callout tone="warning" title="Invitation link missing">
          This page needs the full invitation link. Reopen the link from your invitation message. If you
          reloaded after the token was read, the link must be opened again.
        </Callout>
        <Button
          variant="dark"
          className="mt-4 w-full"
          onClick={() => navigate('/login', { replace: true })}
        >
          Go to sign in
        </Button>
      </AuthShell>
    );
  }

  if (authLoading) {
    return (
      <AuthShell title="Accept your invitation" subtitle="Checking your current session…">
        <div className="flex items-center gap-2 text-sm text-muted">
          <Spinner /> Loading…
        </div>
      </AuthShell>
    );
  }

  const credentialForm = (
    <form onSubmit={submitCredential} className="mt-4 space-y-4" noValidate>
      <Field label="Email" required htmlFor="accept-email" error={fieldErrors.email}>
        <Input
          id="accept-email"
          type="email"
          autoComplete="email"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
          disabled={submitting}
          aria-invalid={Boolean(fieldErrors.email)}
        />
      </Field>
      <Field
        label="Password"
        required
        htmlFor="accept-password"
        error={fieldErrors.password}
        hint="At least 8 characters."
      >
        <Input
          id="accept-password"
          type="password"
          autoComplete={session ? 'current-password' : 'new-password'}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          disabled={submitting}
          aria-invalid={Boolean(fieldErrors.password)}
        />
      </Field>
      <Field label="Confirm password" required htmlFor="accept-confirm" error={fieldErrors.confirm}>
        <Input
          id="accept-confirm"
          type="password"
          autoComplete="new-password"
          value={confirm}
          onChange={(event) => setConfirm(event.target.value)}
          disabled={submitting}
          aria-invalid={Boolean(fieldErrors.confirm)}
        />
      </Field>
      {formError && (
        <Callout tone="danger" title="Could not accept invitation">
          {formError}
        </Callout>
      )}
      <Button type="submit" variant="dark" className="w-full" loading={submitting}>
        Accept invitation <ArrowRight className="h-4 w-4" />
      </Button>
    </form>
  );

  return (
    <AuthShell
      title="Accept your invitation"
      subtitle="Join a CatalogOS workspace and start working with your team. Your existing password is never changed."
      footer="This invitation link is single-use and expires automatically."
    >
      {view === 'mismatch' && (
        <>
          <Callout tone="warning" title="This invitation belongs to a different account">
            You are signed in as <span className="font-medium">{session?.user.email}</span>, but this
            invitation was sent to a different email address. Sign out and continue with the invited
            account, or use the form below with the invitation email and its existing password. The
            invitation has not been accepted.
          </Callout>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button variant="dark" onClick={signOutAndContinue}>
              Sign out and continue
            </Button>
            <Button variant="ghost" onClick={() => switchToCredential('')}>
              Use another account
            </Button>
          </div>
          {credentialForm}
        </>
      )}

      {view === 'join' && (
        <>
          <Callout tone="info" title="You are signed in">
            Signed in as <span className="font-medium">{session?.user.email}</span>. If this invitation
            was sent to that address, you can join the workspace now. If it was sent to a different
            address, use another account.
          </Callout>
          {notice && (
            <Callout tone="info" title="Continue with your password" className="mt-3">
              {notice}
            </Callout>
          )}
          {formError && (
            <Callout tone="danger" title="Could not join workspace" className="mt-3">
              {formError}
            </Callout>
          )}
          <Button variant="dark" className="mt-4 w-full" loading={joining} onClick={joinWorkspace}>
            Join workspace <ArrowRight className="h-4 w-4" />
          </Button>
          <Button variant="ghost" className="mt-2 w-full" onClick={() => switchToCredential('')}>
            Use a different account
          </Button>
        </>
      )}

      {view === 'credential' && (
        <>
          <Callout tone="info" title="A note on passwords">
            If you don't have a CatalogOS account yet, you can set your password here. If you already
            have an account, enter your existing password. Your existing password will not be changed.
          </Callout>
          {notice && (
            <Callout tone="info" title="Continue" className="mt-3">
              {notice}
            </Callout>
          )}
          {session && (
            <div className="mt-3 rounded-sm border border-line bg-paper/60 px-3 py-2 text-2xs text-muted">
              Currently signed in as <span className="text-ink">{session.user.email}</span>.{' '}
              <button
                type="button"
                className="underline decoration-line-strong underline-offset-2 hover:text-ink"
                onClick={() => {
                  logout();
                  setNotice('You have been signed out.');
                }}
              >
                Sign out
              </button>
            </div>
          )}
          {credentialForm}
        </>
      )}
    </AuthShell>
  );
}
