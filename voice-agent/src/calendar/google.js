// Google Calendar + Google Sheets (REST). Authentification : compte de service (recommandé) ou OAuth refresh token.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { config } from '../config.js';

let sa = undefined;
function loadServiceAccount() {
  if (sa !== undefined) return sa;
  sa = null;
  let raw = config.google.serviceAccount;
  if (!raw) return sa;
  try {
    if (!raw.trim().startsWith('{')) {
      raw = fs.existsSync(raw) ? fs.readFileSync(raw, 'utf8') : Buffer.from(raw, 'base64').toString('utf8');
    }
    const j = JSON.parse(raw);
    if (j.client_email && j.private_key) sa = j;
  } catch { sa = null; }
  return sa;
}

export const googleConfigured = () =>
  !!(loadServiceAccount() || (config.google.oauthClientId && config.google.oauthClientSecret && config.google.oauthRefreshToken));
export const googleServiceEmail = () => loadServiceAccount()?.client_email || '';

const cache = new Map();
const b64u = (b) => Buffer.from(b).toString('base64url');

async function accessToken(scope) {
  const hit = cache.get(scope);
  if (hit && hit.exp > Date.now() + 60000) return hit.token;
  let res;
  const acct = loadServiceAccount();
  if (acct) {
    const now = Math.floor(Date.now() / 1000);
    const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claim = b64u(JSON.stringify({ iss: acct.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
    const sig = crypto.createSign('RSA-SHA256').update(`${head}.${claim}`).sign(acct.private_key, 'base64url');
    res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${sig}` }),
    });
  } else if (config.google.oauthRefreshToken) {
    res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token', client_id: config.google.oauthClientId,
        client_secret: config.google.oauthClientSecret, refresh_token: config.google.oauthRefreshToken,
      }),
    });
  } else throw new Error('Google non configuré');
  if (!res.ok) throw new Error(`Google auth ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  cache.set(scope, { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 });
  return j.access_token;
}

const CAL = 'https://www.googleapis.com/auth/calendar';
const SHEETS = 'https://www.googleapis.com/auth/spreadsheets.readonly';

async function api(url, { method = 'GET', body, scope = CAL } = {}) {
  const res = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${await accessToken(scope)}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 204) return {};
  const text = await res.text();
  if (!res.ok) throw new Error(`Google API ${res.status}: ${text.slice(0, 250)}`);
  return text ? JSON.parse(text) : {};
}

const enc = encodeURIComponent;

export const googleCalendar = {
  name: 'google',
  configured: googleConfigured,
  async busy({ calendarId, from, to }) {
    const id = calendarId || config.google.calendarId;
    const r = await api('https://www.googleapis.com/calendar/v3/freeBusy', {
      method: 'POST', body: { timeMin: from.toISOString(), timeMax: to.toISOString(), items: [{ id }] },
    });
    const cal = r.calendars?.[id];
    if (cal?.errors?.length) throw new Error(`Agenda inaccessible (${cal.errors[0].reason}) : partagez-le avec ${googleServiceEmail() || 'le compte configuré'}`);
    return (cal?.busy || []).map((b) => ({ start: new Date(b.start), end: new Date(b.end) }));
  },
  async createEvent({ calendarId, title, description, start, end, location, timeZone }) {
    const id = calendarId || config.google.calendarId;
    const ev = await api(`https://www.googleapis.com/calendar/v3/calendars/${enc(id)}/events`, {
      method: 'POST',
      body: {
        summary: title, description, location,
        start: { dateTime: start.toISOString(), timeZone }, end: { dateTime: end.toISOString(), timeZone },
        reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 30 }] },
      },
    });
    return { id: ev.id, link: ev.htmlLink };
  },
  async updateEvent({ calendarId, id, title, description, start, end, location, timeZone }) {
    const body = {};
    if (title) body.summary = title;
    if (description) body.description = description;
    if (location) body.location = location;
    if (start) body.start = { dateTime: start.toISOString(), timeZone };
    if (end) body.end = { dateTime: end.toISOString(), timeZone };
    await api(`https://www.googleapis.com/calendar/v3/calendars/${enc(calendarId || config.google.calendarId)}/events/${enc(id)}`, { method: 'PATCH', body });
  },
  async deleteEvent({ calendarId, id }) {
    await api(`https://www.googleapis.com/calendar/v3/calendars/${enc(calendarId || config.google.calendarId)}/events/${enc(id)}`, { method: 'DELETE' });
  },
};

/** Lecture d'une feuille Google Sheets (tableau de lignes). */
export async function readSheet(spreadsheetId, range) {
  let r = range;
  if (!r) {
    const meta = await api(`https://sheets.googleapis.com/v4/spreadsheets/${enc(spreadsheetId)}?fields=sheets.properties.title`, { scope: SHEETS });
    r = meta.sheets?.[0]?.properties?.title;
    if (!r) throw new Error('Feuille introuvable');
  }
  const v = await api(`https://sheets.googleapis.com/v4/spreadsheets/${enc(spreadsheetId)}/values/${enc(r)}`, { scope: SHEETS });
  return v.values || [];
}
