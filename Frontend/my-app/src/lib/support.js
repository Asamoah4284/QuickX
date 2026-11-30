import { useEffect, useState } from 'react';

/**
 * How people reach support. The admin changes these in Admin → Settings; the site loads them
 * with the platform settings (utils/currencyStore.js) and keeps the last ones seen.
 */
const KEY = 'quickx_support';
const DEFAULT = { whatsapp: '233559037872', email: 'support@quickxlearn.com' };

function read() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (saved?.whatsapp) return { ...DEFAULT, ...saved };
  } catch {
    // storage blocked: use the defaults
  }
  return DEFAULT;
}

let current = read();
const listeners = new Set();

export function setSupport(next) {
  if (!next?.whatsapp) return;
  current = { whatsapp: String(next.whatsapp).replace(/\D/g, ''), email: next.email || DEFAULT.email };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    // keep it in memory only
  }
  listeners.forEach((fn) => fn(current));
}

export function getSupport() {
  return current;
}

/** 233559037872 → "+233 55 903 7872". */
export function formatWhatsapp(digits) {
  const d = String(digits || '').replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('233')) return `+233 ${d.slice(3, 5)} ${d.slice(5, 8)} ${d.slice(8)}`;
  return d ? `+${d}` : '';
}

export function whatsappLink(text, digits = current.whatsapp) {
  return `https://wa.me/${digits}${text ? `?text=${encodeURIComponent(text)}` : ''}`;
}

/** { whatsapp, email, display, link(text) }, updating when the admin's settings arrive. */
export function useSupport() {
  const [value, setValue] = useState(current);
  useEffect(() => {
    setValue(current);
    listeners.add(setValue);
    return () => listeners.delete(setValue);
  }, []);
  return {
    ...value,
    display: formatWhatsapp(value.whatsapp),
    link: (text) => whatsappLink(text, value.whatsapp),
  };
}
