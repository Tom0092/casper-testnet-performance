// Number and time formatting, shared by the page and scripts/check.mjs.

export const MIN = 60000;
export const HOUR = 3600000;

// The texts are English, so months and numbers are too, whatever the browser is set to.
export const LOCALE = 'en-GB';

const nf = new Intl.NumberFormat(LOCALE);
export const fmtInt = (n) => (Number.isFinite(n) ? nf.format(Math.round(n)) : '–');

export function fmtDur(ms) {
  ms = Math.max(0, ms);
  if (ms < 60000) return `${Math.round(ms / 1000)} s`;
  if (ms < HOUR) return `${Math.round(ms / MIN)} min`;
  const h = Math.floor(ms / HOUR);
  const m = Math.round((ms % HOUR) / MIN);
  if (h >= 48) return `${Math.round(h / 24)} days`;
  return m ? `${h} h ${m} min` : `${h} h`;
}

export function fmtAgo(ms) {
  if (ms < 1500) return 'just now';
  return `${fmtDur(ms)} ago`;
}

export const shortKey = (k) => (k && k.length > 20 ? `${k.slice(0, 10)}…${k.slice(-6)}` : k || '');

// Two decimals, because the line that matters is 98.00 %.
export function fmtRate(x) {
  if (x === null || x === undefined || !Number.isFinite(x)) return '–';
  // Rounded down, so a validator that missed even one block never shows 100 %.
  if (x >= 1) return '100\u00a0%';
  return `${(Math.floor(x * 10000 + 1e-9) / 100).toFixed(2)}\u00a0%`;
}

export function fmtHours(ms) {
  if (!Number.isFinite(ms)) return '–';
  const h = ms / HOUR;
  if (Math.abs(h) < 1) return `${Math.round(ms / MIN)} min`;
  return `${h.toFixed(1)} h`;
}
