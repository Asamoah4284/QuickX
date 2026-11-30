import { useState } from 'react';
import { Link } from 'react-router-dom';
import { FiExternalLink, FiMessageSquare, FiPhone } from 'react-icons/fi';
import { FaWhatsapp } from 'react-icons/fa';
import { adminApi, errorMessage } from '../../lib/api';
import { useApi } from '../../lib/useApi';
import { formatWhatsapp, setSupport, whatsappLink } from '../../lib/support';
import { Alert, Badge, Button, Card, Field, Input, PageHeader, Skeleton } from '../../ui/primitives';

/** 233559037872 → 0559037872, easier to read and type. */
function localNumber(digits) {
  const d = String(digits || '').replace(/\D/g, '');
  return d.length === 12 && d.startsWith('233') ? `0${d.slice(3)}` : d;
}

function Section({ icon: Icon, title, description, children }) {
  return (
    <Card className="p-5 sm:p-6">
      <div className="flex items-start gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand-500/15 text-brand-300">
          <Icon className="h-5 w-5" />
        </span>
        <div className="min-w-0">
          <h2 className="text-lg font-bold text-fg">{title}</h2>
          {description ? <p className="mt-1 text-sm text-fg-muted">{description}</p> : null}
        </div>
      </div>
      <div className="mt-5">{children}</div>
    </Card>
  );
}

function SupportContact({ settings, onSaved }) {
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const value = form || { whatsapp: localNumber(settings.support?.whatsapp), email: settings.support?.email || '' };
  const typedDigits = value.whatsapp.replace(/\D/g, '');
  const previewDigits = typedDigits.length === 10 && typedDigits.startsWith('0') ? `233${typedDigits.slice(1)}` : typedDigits;

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const { data } = await adminApi.put('/api/admin/settings', { supportWhatsapp: value.whatsapp, supportEmail: value.email });
      setSupport(data.support);
      setMessage({ tone: 'up', text: `Saved. The site and app now show ${formatWhatsapp(data.support.whatsapp)}.` });
      setForm(null);
      onSaved();
    } catch (err) {
      setMessage({ tone: 'down', text: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={save} className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="WhatsApp number" htmlFor="support-whatsapp" hint="A Ghana number, like 055 903 7872.">
          <Input
            id="support-whatsapp"
            type="tel"
            inputMode="tel"
            value={value.whatsapp}
            onChange={(e) => setForm({ ...value, whatsapp: e.target.value })}
            required
          />
        </Field>
        <Field label="Support email" htmlFor="support-email">
          <Input id="support-email" type="email" value={value.email} onChange={(e) => setForm({ ...value, email: e.target.value })} required />
        </Field>
      </div>
      <p className="text-sm text-fg-muted">
        Used for &ldquo;Chat on WhatsApp&rdquo;, mentorship, hardcopy book orders and the privacy page, on the website and in the app.
      </p>
      {message ? <Alert tone={message.tone}>{message.text}</Alert> : null}
      <div className="flex flex-wrap items-center justify-end gap-3">
        {previewDigits.length >= 10 ? (
          <a
            href={whatsappLink('Test from the QuickX admin', previewDigits)}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 text-sm font-semibold text-up hover:underline"
          >
            <FaWhatsapp className="h-4 w-4" />
            Try this number
            <FiExternalLink className="h-3.5 w-3.5" />
          </a>
        ) : null}
        <Button type="submit" loading={busy} disabled={!form}>
          Save
        </Button>
      </div>
    </form>
  );
}

function TestSms({ messaging }) {
  const [phone, setPhone] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);

  const send = async (e) => {
    e.preventDefault();
    setBusy(true);
    setResult(null);
    try {
      const { data } = await adminApi.post('/api/admin/sms/test', { phone });
      setResult(data);
    } catch (err) {
      setResult({ ok: false, message: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        <Badge tone={messaging?.sms ? 'up' : 'down'}>Text messages: {messaging?.sms ? 'set up' : 'not set up'}</Badge>
        <Badge tone={messaging?.email ? 'up' : 'neutral'}>Email codes: {messaging?.email ? 'set up' : 'off'}</Badge>
        {messaging?.senderId ? <Badge>Sender ID: {messaging.senderId}</Badge> : null}
      </div>
      <form onSubmit={send} className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <Field label="Send a test text to" htmlFor="sms-test" className="flex-1">
          <Input id="sms-test" type="tel" inputMode="tel" placeholder="0241234567" value={phone} onChange={(e) => setPhone(e.target.value)} required />
        </Field>
        <Button type="submit" loading={busy} className="sm:mb-0.5">
          Send test
        </Button>
      </form>
      {result ? (
        <Alert tone={result.ok ? 'up' : 'down'}>
          <span className="font-semibold">{result.ok ? 'Sent. ' : 'Not sent. '}</span>
          {result.message}
          {result.code && !result.ok ? <span className="ml-1 text-xs opacity-80">(Moolre code {result.code})</span> : null}
        </Alert>
      ) : null}
      <p className="text-xs text-fg-subtle">
        Sign-up, sign-in and password reset codes go out the same way. If the test fails, the message says why: usually the SMS
        credit is finished or the sender ID is not approved yet on app.moolre.com.
      </p>
    </div>
  );
}

export default function AdminSettings() {
  const { data, loading, error, reload } = useApi('/api/admin/settings', { client: adminApi });

  return (
    <div className="space-y-6">
      <PageHeader title="Settings" description="How members reach you, and checking that text messages work." />
      {loading && !data ? <Skeleton className="h-64 w-full" /> : null}
      {error ? <Alert>{error.message}</Alert> : null}
      {data ? (
        <>
          <Section icon={FiPhone} title="Support contact" description="The WhatsApp number and email members use to reach you.">
            <SupportContact settings={data} onSaved={reload} />
          </Section>
          <Section icon={FiMessageSquare} title="Text messages" description="Codes are sent by SMS through Moolre.">
            <TestSms messaging={data.messaging} />
          </Section>
          <p className="text-sm text-fg-muted">
            Display currency is under{' '}
            <Link to="/admin/pricing" className="font-semibold text-brand-400 hover:underline">
              Pricing
            </Link>
            .
          </p>
        </>
      ) : null}
    </div>
  );
}
