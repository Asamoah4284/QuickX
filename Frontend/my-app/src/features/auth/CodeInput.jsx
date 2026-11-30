import { useEffect, useRef, useState } from 'react';

export const CODE_LENGTH = 6;

/** Six boxes for a one-time code. Paste or SMS auto-fill spreads across them. Calls onComplete(code). */
export default function CodeInput({ value, onChange, onComplete, disabled, autoFocus = true }) {
  const inputs = useRef([]);
  const digits = Array.from({ length: CODE_LENGTH }, (_, i) => value[i] || '');

  const set = (next) => {
    const code = next.join('');
    onChange(code);
    if (next.every(Boolean)) onComplete?.(code);
  };

  const onInput = (index, raw) => {
    const clean = raw.replace(/\D/g, '');
    if (!clean && raw) return;
    const next = [...digits];
    if (clean.length > 1) {
      clean.slice(0, CODE_LENGTH - index).split('').forEach((d, i) => {
        next[index + i] = d;
      });
      inputs.current[Math.min(index + clean.length, CODE_LENGTH - 1)]?.focus();
    } else {
      next[index] = clean;
      if (clean && index < CODE_LENGTH - 1) inputs.current[index + 1]?.focus();
    }
    set(next);
  };

  return (
    <div className="flex justify-between gap-2" role="group" aria-label="6-digit code">
      {digits.map((digit, i) => (
        <input
          key={i}
          ref={(el) => {
            inputs.current[i] = el;
          }}
          value={digit}
          onChange={(e) => onInput(i, e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Backspace' && !digits[i] && i > 0) inputs.current[i - 1]?.focus();
          }}
          onFocus={(e) => e.target.select()}
          inputMode="numeric"
          autoComplete={i === 0 ? 'one-time-code' : 'off'}
          autoFocus={autoFocus && i === 0}
          disabled={disabled}
          aria-label={`Digit ${i + 1}`}
          className="tabular h-14 w-full min-w-0 rounded-xl border border-line bg-ink-900 text-center text-2xl font-bold text-fg transition focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-500/30"
        />
      ))}
    </div>
  );
}

/** Seconds left before another code may be asked for. */
export function useCountdown(start = 0) {
  const [seconds, setSeconds] = useState(start);
  useEffect(() => {
    if (seconds <= 0) return undefined;
    const id = window.setTimeout(() => setSeconds((s) => s - 1), 1000);
    return () => window.clearTimeout(id);
  }, [seconds]);
  return [seconds, setSeconds];
}

/** Where the code went, for "We sent a code to …". */
export function sentTo(data, fallback = 'you') {
  const channels = data?.channels || [];
  if (channels.includes('sms') && channels.includes('email')) return `your phone (${data.phoneHint}) and email`;
  if (channels.includes('sms')) return `your phone (${data.phoneHint})`;
  if (channels.includes('email')) return 'your email';
  return data?.phoneHint ? `your phone (${data.phoneHint})` : fallback;
}
