// Utilitaires partagés : identifiants, dates/fuseaux, téléphones, fusion JSON, logs.
import crypto from 'node:crypto';

export const nowIso = () => new Date().toISOString();
export const addMinutes = (d, m) => new Date(new Date(d).getTime() + m * 60000);
export const uid = (n = 12) => crypto.randomBytes(n).toString('hex').slice(0, n);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

export function hmac(secret, data, enc = 'hex') {
  return crypto.createHmac('sha256', secret).update(data).digest(enc);
}

/** JSON merge-patch : null supprime, objets fusionnés, tableaux remplacés. */
export function deepMerge(target, patch) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const out = target && typeof target === 'object' && !Array.isArray(target) ? { ...target } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v === null) delete out[k];
    else out[k] = deepMerge(out[k], v);
  }
  return out;
}

export const parseJson = (s, fallback = null) => {
  if (s == null || s === '') return fallback;
  try { return JSON.parse(s); } catch { return fallback; }
};

// ---------- Téléphones ----------
const CC = ['1', '7', '20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44', '45', '46', '47', '48', '49',
  '351', '352', '353', '212', '213', '216', '221', '225', '237', '377', '590', '594', '596', '262'];
const CC_SORTED = [...new Set(CC)].sort((a, b) => b.length - a.length);

export function normalizePhone(raw, defaultCc = '33') {
  if (raw == null) return null;
  const s = String(raw).trim().replace(/\(0\)/g, '').replace(/[\s.\-()/]/g, '');
  if (!s) return null;
  let digits;
  if (s.startsWith('+')) digits = s.slice(1);
  else if (s.startsWith('00')) digits = s.slice(2);
  else if (s.startsWith('0')) digits = defaultCc + s.slice(1);
  else if (defaultCc === '33' && /^[1-9]\d{8}$/.test(s)) digits = '33' + s;
  else if (s.length <= 9) digits = defaultCc + s;
  else digits = s;
  if (!/^\d{8,15}$/.test(digits)) return null;
  if (digits.startsWith('330')) digits = '33' + digits.slice(3); // +33 0X… → +33X…
  return '+' + digits;
}

export function countryCodeOf(e164) {
  const d = String(e164 || '').replace(/^\+/, '');
  return CC_SORTED.find((c) => d.startsWith(c)) || null;
}

export const maskPhone = (p) => (p ? String(p).replace(/(\+\d{2,3})\d+(\d{2})$/, '$1••••$2') : p);

// ---------- Fuseaux horaires (sans dépendance) ----------
export function tzParts(date, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short',
  });
  const o = {};
  for (const p of f.formatToParts(date)) o[p.type] = p.value;
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday);
  return { y: +o.year, m: +o.month, d: +o.day, hh: +o.hour % 24, mm: +o.minute, ss: +o.second, weekday: wd };
}

/** Heure murale dans `tz` → Date UTC. */
export function zonedToUtc(y, m, d, hh, mm, tz) {
  const target = Date.UTC(y, m - 1, d, hh, mm);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const p = tzParts(new Date(guess), tz);
    const diff = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm) - target;
    if (diff === 0) break;
    guess -= diff;
  }
  return new Date(guess);
}

export function startOfDayUtc(date, tz) {
  const p = tzParts(date, tz);
  return zonedToUtc(p.y, p.m, p.d, 0, 0, tz);
}

export function formatLocal(date, tz = 'Europe/Paris', locale = 'fr-FR') {
  return new Intl.DateTimeFormat(locale, {
    timeZone: tz, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit',
  }).format(new Date(date));
}

/** "2026-12-03" + "14:30" dans tz → Date. */
export function parseLocalDateTime(dateStr, timeStr, tz) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = (timeStr || '00:00').split(':').map(Number);
  return zonedToUtc(y, m, d, hh, mm || 0, tz);
}

/** Accepte ISO complet (avec offset/Z) ou "YYYY-MM-DDTHH:MM" interprété dans tz. */
export function parseWhen(input, tz) {
  if (!input) return null;
  const s = String(input).trim();
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s) && s.includes('T')) {
    const d = new Date(s);
    return isNaN(d) ? null : d;
  }
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/);
  if (!m) return null;
  return zonedToUtc(+m[1], +m[2], +m[3], +(m[4] || 0), +(m[5] || 0), tz);
}

// ---------- Logs avec masquage des secrets ----------
const secrets = new Set();
export function registerSecrets(...vals) {
  for (const v of vals) if (v && String(v).length >= 8) secrets.add(String(v));
}
export function redact(str) {
  let s = typeof str === 'string' ? str : JSON.stringify(str);
  for (const sec of secrets) s = s.split(sec).join('••••');
  return s;
}
const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const fmt = (args) => args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.stack || a.message : JSON.stringify(a))).join(' ');
export const log = {
  info: (...a) => console.log(`${stamp()} INFO `, redact(fmt(a))),
  warn: (...a) => console.warn(`${stamp()} WARN `, redact(fmt(a))),
  error: (...a) => console.error(`${stamp()} ERROR`, redact(fmt(a))),
  debug: (...a) => { if (process.env.DEBUG) console.log(`${stamp()} DEBUG`, redact(fmt(a))); },
};

export const truncate = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');
