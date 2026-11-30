import { useCallback, useEffect, useRef, useState } from 'react';
import { Navigate, useLocation, useParams } from 'react-router-dom';
import { Helmet } from 'react-helmet-async';
import { FiBookOpen, FiLock } from 'react-icons/fi';
import { api, errorMessage } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { money } from '../../lib/format';
import { Alert, Button, Card, Container, Skeleton } from '../../ui/primitives';

/**
 * Read a book online. Pages arrive one by one as pictures, stamped with the reader's email,
 * and are drawn onto canvases: there is no PDF and no image file to save.
 *
 * A website cannot stop screenshots. What it can do, and does here: no right-click, no
 * selecting, no Ctrl/⌘+P or +S, nothing when printed, and pages blur when the window
 * loses focus (which also catches most screen-snipping tools).
 */

const A4 = 1.414;

function useReaderGuards() {
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    const onKey = (e) => {
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && ['p', 's', 'c', 'a'].includes(k)) {
        e.preventDefault();
        e.stopPropagation();
      }
      if (k === 'printscreen') {
        setHidden(true);
        window.setTimeout(() => setHidden(false), 1500);
      }
    };
    const hide = () => setHidden(true);
    const show = () => setHidden(false);
    const onVisibility = () => setHidden(document.hidden);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', hide);
    window.addEventListener('focus', show);
    window.addEventListener('beforeprint', hide);
    window.addEventListener('afterprint', show);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', hide);
      window.removeEventListener('focus', show);
      window.removeEventListener('beforeprint', hide);
      window.removeEventListener('afterprint', show);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);
  return hidden;
}

/** One page: fetched when it comes near the screen, drawn on a canvas. */
function Page({ bookId, n, ratio, onRatio, onSeen }) {
  const holder = useRef(null);
  const canvas = useRef(null);
  const [state, setState] = useState('idle');

  const load = useCallback(async () => {
    setState('loading');
    try {
      const res = await api.get(`/api/books/${bookId}/pages/${n}`, { responseType: 'blob' });
      const bitmap = await createImageBitmap(res.data);
      const c = canvas.current;
      if (!c) return;
      c.width = bitmap.width;
      c.height = bitmap.height;
      c.getContext('2d').drawImage(bitmap, 0, 0);
      bitmap.close?.();
      onRatio(bitmap.height / bitmap.width);
      setState('done');
    } catch {
      setState('error');
    }
  }, [bookId, n, onRatio]);

  useEffect(() => {
    const el = holder.current;
    if (!el) return undefined;
    const near = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting && state === 'idle') load();
      },
      { rootMargin: '1200px 0px' }
    );
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) onSeen(n);
      },
      { threshold: 0.35 }
    );
    near.observe(el);
    seen.observe(el);
    return () => {
      near.disconnect();
      seen.disconnect();
    };
  }, [load, state, n, onSeen]);

  return (
    <div
      ref={holder}
      className="relative w-full overflow-hidden rounded-lg bg-white shadow-card"
      style={{ aspectRatio: `1 / ${ratio}` }}
      aria-label={`Page ${n}`}
    >
      <canvas ref={canvas} className={state === 'done' ? 'block h-full w-full' : 'hidden'} />
      {state !== 'done' ? (
        <div className="absolute inset-0 flex items-center justify-center text-sm text-slate-500">
          {state === 'error' ? (
            <button type="button" onClick={load} className="font-semibold text-brand-600 underline">
              Could not load page {n}. Tap to try again.
            </button>
          ) : (
            <span>Page {n}</span>
          )}
        </div>
      ) : null}
    </div>
  );
}

function BuyCard({ info, bookId }) {
  const preview = info?.access === 'preview';
  return (
    <Card className="p-6 text-center">
      <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-brand-500/15 text-brand-300">
        <FiLock className="h-5 w-5" />
      </div>
      <h2 className="mt-4 text-xl font-bold text-fg">
        {preview ? `You've read the free ${info.allowedPages} pages` : 'Buy this book to read it'}
      </h2>
      {preview ? (
        <p className="mt-2 text-sm text-fg-muted">
          There are {info.pageCount - info.allowedPages} more pages. Buy the book to keep reading
          {info.price ? ` for ${money(info.price)}` : ''}.
        </p>
      ) : null}
      <Button to={`/store/${bookId}`} size="lg" className="mt-5 w-full sm:w-auto">
        Buy the book
      </Button>
    </Card>
  );
}

export default function BookReader() {
  const { bookId } = useParams();
  const location = useLocation();
  const { isSignedIn, user } = useAuth();
  const [info, setInfo] = useState(null);
  const [problem, setProblem] = useState(null);
  const [ratio, setRatio] = useState(A4);
  const [current, setCurrent] = useState(1);
  const hidden = useReaderGuards();

  useEffect(() => {
    if (!isSignedIn) return;
    let live = true;
    api
      .get(`/api/books/${bookId}/reader`)
      .then(({ data }) => live && setInfo(data))
      .catch((err) => live && setProblem({ code: err.response?.data?.code, message: errorMessage(err, 'Could not open this book.') }));
    return () => {
      live = false;
    };
  }, [bookId, isSignedIn]);

  const onRatio = useCallback((r) => setRatio((prev) => (Math.abs(prev - r) > 0.01 ? r : prev)), []);
  const onSeen = useCallback((n) => setCurrent(n), []);

  // Free reading needs an account: that is the point of it.
  if (!isSignedIn) return <Navigate to="/register" state={{ from: location }} replace />;

  const pages = info ? Array.from({ length: info.allowedPages }, (_, i) => i + 1) : [];
  const moreToBuy = info && info.allowedPages < info.pageCount;

  return (
    <>
      <Helmet>
        <title>{info?.title ? `${info.title} | QuickX` : 'Reading | QuickX'}</title>
        <meta name="robots" content="noindex" />
      </Helmet>
      {/* Nothing comes out of the printer. */}
      <style>{'@media print { body * { visibility: hidden !important; } }'}</style>

      <Container className="pt-4">
        <div className="mx-auto flex max-w-3xl items-center gap-3">
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-lg font-bold text-fg">{info?.title || 'Loading…'}</h1>
            {info?.author ? <p className="truncate text-sm text-fg-muted">{info.author}</p> : null}
          </div>
          {info?.access === 'preview' ? (
            <Button to={`/store/${bookId}`} size="sm">
              Buy
            </Button>
          ) : null}
        </div>
      </Container>

      {info ? (
        <div className="tabular pointer-events-none fixed bottom-5 left-1/2 z-30 -translate-x-1/2 rounded-full border border-line bg-ink-900/90 px-4 py-1.5 text-xs font-semibold text-fg shadow-card backdrop-blur">
          Page {Math.min(current, info.pageCount)} of {info.pageCount}
          {info.access === 'preview' ? ` · ${info.allowedPages} free` : ''}
        </div>
      ) : null}

      <Container className="pb-24 pt-6">
        <div className="mx-auto max-w-3xl">
          {problem ? (
            problem.code === 'BUY_TO_READ' ? (
              <BuyCard info={null} bookId={bookId} />
            ) : (
              <Alert>{problem.message}</Alert>
            )
          ) : null}

          {!info && !problem ? (
            <div className="space-y-4">
              <Skeleton className="aspect-[1/1.414] w-full" />
            </div>
          ) : null}

          {info ? (
            <div
              className="select-none space-y-4 [-webkit-touch-callout:none]"
              onContextMenu={(e) => e.preventDefault()}
              onDragStart={(e) => e.preventDefault()}
              onCopy={(e) => e.preventDefault()}
              style={{ filter: hidden ? 'blur(24px)' : 'none', transition: 'filter 120ms' }}
            >
              {info.access !== 'owned' ? (
                <p className="flex items-center gap-2 text-sm text-fg-muted">
                  <FiBookOpen className="h-4 w-4 shrink-0" />
                  {info.access === 'full' ? 'Free to read online.' : `The first ${info.allowedPages} pages are free.`} Pages are marked with{' '}
                  {user?.email || 'your account'}.
                </p>
              ) : null}
              {pages.map((n) => (
                <Page key={n} bookId={bookId} n={n} ratio={ratio} onRatio={onRatio} onSeen={onSeen} />
              ))}
              {moreToBuy ? <BuyCard info={info} bookId={bookId} /> : null}
            </div>
          ) : null}
        </div>
      </Container>
    </>
  );
}
