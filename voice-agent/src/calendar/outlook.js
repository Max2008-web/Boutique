// Microsoft Outlook Calendar via Microsoft Graph (application permissions : Calendars.ReadWrite).
import { config } from '../config.js';

let tok = null;
const o = () => config.outlook;
export const outlookConfigured = () => !!(o().tenantId && o().clientId && o().clientSecret && o().user);

async function token() {
  if (tok && tok.exp > Date.now() + 60000) return tok.token;
  const res = await fetch(`https://login.microsoftonline.com/${o().tenantId}/oauth2/v2.0/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: o().clientId, client_secret: o().clientSecret, scope: 'https://graph.microsoft.com/.default' }),
  });
  if (!res.ok) throw new Error(`Outlook auth ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j = await res.json();
  tok = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
  return tok.token;
}

async function graph(path, { method = 'GET', body } = {}) {
  const res = await fetch(`https://graph.microsoft.com/v1.0${path}`, {
    method, headers: { authorization: `Bearer ${await token()}`, 'content-type': 'application/json', prefer: 'outlook.timezone="UTC"' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000),
  });
  if (res.status === 204) return {};
  const t = await res.text();
  if (!res.ok) throw new Error(`Graph ${res.status}: ${t.slice(0, 250)}`);
  return t ? JSON.parse(t) : {};
}

const utc = (s) => new Date(s.endsWith('Z') ? s : s + 'Z');
const dt = (d) => ({ dateTime: d.toISOString().replace('Z', ''), timeZone: 'UTC' });

export const outlookCalendar = {
  name: 'outlook',
  configured: outlookConfigured,
  async busy({ calendarId, from, to }) {
    const user = calendarId || o().user;
    const r = await graph(`/users/${encodeURIComponent(user)}/calendar/getSchedule`, {
      method: 'POST', body: { schedules: [user], startTime: dt(from), endTime: dt(to), availabilityViewInterval: 15 },
    });
    const items = r.value?.[0]?.scheduleItems || [];
    return items.filter((i) => i.status !== 'free').map((i) => ({ start: utc(i.start.dateTime), end: utc(i.end.dateTime) }));
  },
  async createEvent({ calendarId, title, description, start, end, location }) {
    const user = calendarId || o().user;
    const ev = await graph(`/users/${encodeURIComponent(user)}/events`, {
      method: 'POST', body: { subject: title, body: { contentType: 'text', content: description || '' }, start: dt(start), end: dt(end), location: { displayName: location || '' } },
    });
    return { id: ev.id, link: ev.webLink };
  },
  async updateEvent({ calendarId, id, title, description, start, end }) {
    const body = {};
    if (title) body.subject = title;
    if (description) body.body = { contentType: 'text', content: description };
    if (start) body.start = dt(start);
    if (end) body.end = dt(end);
    await graph(`/users/${encodeURIComponent(calendarId || o().user)}/events/${encodeURIComponent(id)}`, { method: 'PATCH', body });
  },
  async deleteEvent({ calendarId, id }) {
    await graph(`/users/${encodeURIComponent(calendarId || o().user)}/events/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },
};
