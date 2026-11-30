import { useEffect, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { api, errorMessage, session } from '../../lib/api';
import { savePendingCheckout } from '../../utils/pendingCheckout';
import { Alert, Button } from '../../ui/primitives';
import AuthShell, { afterAuth } from './AuthShell';
import CodeInput, { CODE_LENGTH, sentTo, useCountdown } from './CodeInput';

const RESEND_SECONDS = 60;

/**
 * Enter the code sent after sign-up, or after signing in to an account that was never confirmed.
 * Nobody is signed in until this succeeds.
 */
export default function VerifyAccount() {
  const navigate = useNavigate();
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const email = params.get('email') || '';
  const hint = params.get('hint') || '';
  const state = location.state || {};

  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [resending, setResending] = useState(false);
  const [error, setError] = useState(state.codeSent === false ? state.notice || 'We could not send your code. Tap "Send a new code".' : '');
  const [notice, setNotice] = useState(state.codeSent === false ? '' : state.notice || '');
  const [seconds, setSeconds] = useCountdown(state.codeSent === false ? 0 : RESEND_SECONDS);
  const askedOnOpen = useRef(false);

  useEffect(() => {
    if (state.checkout?.item) savePendingCheckout(state.checkout);
  }, [state.checkout]);

  const resend = async () => {
    setResending(true);
    setError('');
    setNotice('');
    try {
      const { data } = await api.post('/api/users/resend-otp', { email });
      setNotice(data.channels?.length ? `We sent a new code to ${sentTo(data)}.` : data.message);
      setSeconds(data.retryAfter || RESEND_SECONDS);
      setCode('');
    } catch (err) {
      const data = err.response?.data;
      if (data?.retryAfter) setSeconds(data.retryAfter);
      setError(errorMessage(err, 'Could not send a new code.'));
    } finally {
      setResending(false);
    }
  };

  // Sent here because an old session was refused: send a code straight away.
  useEffect(() => {
    if (params.get('resend') === '1' && email && !askedOnOpen.current) {
      askedOnOpen.current = true;
      resend();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!email) return <Navigate to="/register" replace />;

  const verify = async (value) => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const { data } = await api.post('/api/users/verify-account', { email, code: value });
      session.set(data.token, data.user);
      afterAuth(navigate, state);
    } catch (err) {
      setError(errorMessage(err, 'That code did not work. Check it and try again.'));
      setCode('');
      setBusy(false);
    }
  };

  return (
    <AuthShell
      title="Enter your code"
      subtitle={`We sent a 6-digit code to ${hint ? `your phone (${hint})` : 'your phone'}. Enter it to open your account.`}
      pageTitle="Confirm account"
      footer={
        <>
          Wrong details?{' '}
          <Link to="/register" className="font-semibold text-brand-400 hover:underline">
            Start again
          </Link>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (code.length === CODE_LENGTH) verify(code);
          else setError('Enter all 6 digits.');
        }}
        className="space-y-5"
      >
        <CodeInput value={code} onChange={setCode} onComplete={verify} disabled={busy} />
        {state.devCode ? <p className="text-center text-xs text-fg-subtle">Test code: {state.devCode}</p> : null}
        {error ? <Alert>{error}</Alert> : null}
        {notice ? <Alert tone="up">{notice}</Alert> : null}
        <Button type="submit" size="lg" className="w-full" loading={busy}>
          Confirm
        </Button>
        <p className="text-center text-sm text-fg-muted">
          Didn&rsquo;t get it?{' '}
          {seconds > 0 ? (
            <span className="tabular">Send again in {seconds}s</span>
          ) : (
            <button type="button" onClick={resend} disabled={resending} className="font-semibold text-brand-400 hover:underline disabled:opacity-60">
              {resending ? 'Sending…' : 'Send a new code'}
            </button>
          )}
        </p>
      </form>
    </AuthShell>
  );
}
