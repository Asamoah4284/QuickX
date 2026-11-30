import { useState } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { api, errorMessage, session } from '../../lib/api';
import { Alert, Button, Field, Input } from '../../ui/primitives';
import AuthShell, { PASSWORD_HINT, PasswordInput, passwordProblem } from './AuthShell';
import CodeInput, { CODE_LENGTH, sentTo, useCountdown } from './CodeInput';

const RESEND_SECONDS = 60;

const backToLogin = (
  <Link to="/login" className="font-semibold text-brand-400 hover:underline">
    Back to log in
  </Link>
);

/**
 * Forgot password in two steps:
 *   1. Phone number or email → we text (and email) a 6-digit code.
 *   2. Code + new password → password changed and signed in.
 */
export function ForgotPassword() {
  const navigate = useNavigate();
  const [step, setStep] = useState('ask');
  const [identifier, setIdentifier] = useState('');
  const [sent, setSent] = useState(null);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [seconds, setSeconds] = useCountdown(0);

  const ask = async (e) => {
    e?.preventDefault();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { data } = await api.post('/api/users/forgot-password', { identifier: identifier.trim() });
      setSent(data);
      setStep('code');
      setCode('');
      setSeconds(data.retryAfter || RESEND_SECONDS);
      if (e === undefined) setNotice('We sent a new code.');
    } catch (err) {
      const data = err.response?.data;
      if (data?.retryAfter) setSeconds(data.retryAfter);
      setError(errorMessage(err, 'Could not send the code. Please try again.'));
    } finally {
      setBusy(false);
    }
  };

  const reset = async (e) => {
    e.preventDefault();
    if (code.length !== CODE_LENGTH) return setError('Enter the 6-digit code.');
    const problem = passwordProblem(password);
    if (problem) return setError(problem);
    if (password !== confirm) return setError('The two passwords do not match.');
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { data } = await api.post('/api/users/reset-password', { identifier: identifier.trim(), code, password });
      if (data.token) {
        session.set(data.token, data.user);
        navigate('/account', { replace: true });
      } else {
        navigate('/login', { replace: true });
      }
    } catch (err) {
      setError(errorMessage(err, 'That code did not work. Check it or ask for a new one.'));
      setBusy(false);
    }
    return undefined;
  };

  if (step === 'code') {
    const where = sent?.channels?.length ? sentTo(sent) : null;
    return (
      <AuthShell
        title="Enter the code"
        subtitle={
          where
            ? `We sent a 6-digit code to ${where}. Enter it with your new password.`
            : `If an account matches ${identifier.trim()}, we sent it a 6-digit code. Enter it with your new password.`
        }
        pageTitle="Reset password"
        footer={backToLogin}
      >
        <form onSubmit={reset} className="space-y-4">
          <CodeInput value={code} onChange={setCode} disabled={busy} />
          {sent?.devCode ? <p className="text-center text-xs text-fg-subtle">Test code: {sent.devCode}</p> : null}
          <Field label="New password" htmlFor="reset-password" hint={PASSWORD_HINT}>
            <PasswordInput id="reset-password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          </Field>
          <Field label="Repeat new password" htmlFor="reset-confirm">
            <PasswordInput id="reset-confirm" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
          </Field>
          {error ? <Alert>{error}</Alert> : null}
          {notice ? <Alert tone="up">{notice}</Alert> : null}
          <Button type="submit" size="lg" className="w-full" loading={busy}>
            Change password
          </Button>
          <p className="text-center text-sm text-fg-muted">
            Didn&rsquo;t get it?{' '}
            {seconds > 0 ? (
              <span className="tabular">Send again in {seconds}s</span>
            ) : (
              <button type="button" onClick={() => ask()} disabled={busy} className="font-semibold text-brand-400 hover:underline disabled:opacity-60">
                Send a new code
              </button>
            )}
            {' · '}
            <button
              type="button"
              onClick={() => {
                setStep('ask');
                setError('');
                setNotice('');
              }}
              className="font-semibold text-brand-400 hover:underline"
            >
              Change number or email
            </button>
          </p>
        </form>
      </AuthShell>
    );
  }

  return (
    <AuthShell
      title="Reset your password"
      subtitle="Enter the phone number or email on your account. We will send you a 6-digit code."
      pageTitle="Reset password"
      footer={backToLogin}
    >
      <form onSubmit={ask} className="space-y-4">
        <Field label="Phone number or email" htmlFor="forgot-id">
          <Input
            id="forgot-id"
            autoComplete="username"
            placeholder="0241234567 or you@email.com"
            value={identifier}
            onChange={(e) => setIdentifier(e.target.value)}
            required
          />
        </Field>
        {error ? <Alert>{error}</Alert> : null}
        <Button type="submit" size="lg" className="w-full" loading={busy}>
          Send code
        </Button>
      </form>
    </AuthShell>
  );
}

/** Reset links emailed before codes existed: /reset-password/<token>. */
export function ResetPassword() {
  const { token } = useParams();
  const navigate = useNavigate();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  if (!token) return <Navigate to="/forgot-password" replace />;

  const submit = async (e) => {
    e.preventDefault();
    const problem = passwordProblem(password);
    if (problem) return setError(problem);
    if (password !== confirm) return setError('The two passwords do not match.');
    setBusy(true);
    setError('');
    try {
      const { data } = await api.post('/api/users/reset-password', { token, password });
      if (data.token) {
        session.set(data.token, data.user);
        navigate('/account', { replace: true });
      } else {
        navigate('/login', { replace: true });
      }
    } catch (err) {
      setError(errorMessage(err, 'This reset link is invalid or has expired. Ask for a new code.'));
      setBusy(false);
    }
    return undefined;
  };

  return (
    <AuthShell title="Choose a new password" pageTitle="Reset password" footer={backToLogin}>
      <form onSubmit={submit} className="space-y-4">
        <Field label="New password" htmlFor="reset-password" hint={PASSWORD_HINT}>
          <PasswordInput id="reset-password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </Field>
        <Field label="Repeat new password" htmlFor="reset-confirm">
          <PasswordInput id="reset-confirm" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
        </Field>
        {error ? <Alert>{error}</Alert> : null}
        <Button type="submit" size="lg" className="w-full" loading={busy}>
          Update password
        </Button>
        <p className="text-center text-sm text-fg-muted">
          Link expired?{' '}
          <Link to="/forgot-password" className="font-semibold text-brand-400 hover:underline">
            Get a code instead
          </Link>
        </p>
      </form>
    </AuthShell>
  );
}
