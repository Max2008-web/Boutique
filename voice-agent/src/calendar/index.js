// Gestion des rendez-vous : créneaux réels, réservation sans doublon, report/annulation, rappels, appel planifié.
import { all, audit, get, run } from '../db.js';
import { config } from '../config.js';
import { getProfile } from '../profile.js';
import { cancelTasks, emitEvent, enqueue } from '../scheduler.js';
import { addMinutes, formatLocal, nowIso, parseJson, parseWhen, tzParts, zonedToUtc } from '../util.js';
import { googleCalendar } from './google.js';
import { outlookCalendar } from './outlook.js';

const localCalendar = { name: 'local', configured: () => true, async busy() { return []; }, async createEvent() { return { id: `local-${Date.now()}` }; }, async updateEvent() {}, async deleteEvent() {} };
const providers = new Map([['google', googleCalendar], ['outlook', outlookCalendar], ['local', localCalendar]]);

/** Point d'extension : ajoutez un agenda professionnel (Calendly, CalDAV, Cal.com…) sans toucher au reste. */
export const registerCalendarProvider = (name, impl) => providers.set(name, impl);

export function resources() {
  const a = getProfile().appointments;
  return a.resources?.length ? a.resources : [{ id: 'default', name: getProfile().business.owner || getProfile().persona.agentName, provider: 'auto' }];
}

function providerFor(res) {
  const want = res.provider && res.provider !== 'auto' ? res.provider : getProfile().appointments.provider;
  if (want && want !== 'auto') {
    const p = providers.get(want);
    if (!p?.configured()) throw new Error(`Agenda « ${want} » non configuré`);
    return p;
  }
  for (const n of ['google', 'outlook']) if (providers.get(n).configured()) return providers.get(n);
  return localCalendar;
}

const calId = (res, prov) => res.calendarId || (prov.name === 'google' ? config.google.calendarId : prov.name === 'outlook' ? config.outlook.user : 'local');
export const calendarMode = () => providerFor(resources()[0]).name;

let lock = Promise.resolve();
const withLock = (fn) => { const r = lock.then(fn, fn); lock = r.catch(() => {}); return r; };

const overlaps = (aS, aE, bS, bE) => aS < bE && bS < aE;

async function busyFor(res, from, to) {
  const prov = providerFor(res);
  const ext = await prov.busy({ calendarId: calId(res, prov), from, to });
  const loc = all("SELECT start_at, end_at FROM appointments WHERE status='confirmed' AND resource=? AND end_at>? AND start_at<?", res.id, from.toISOString(), to.toISOString())
    .map((r) => ({ start: new Date(r.start_at), end: new Date(r.end_at) }));
  return [...ext, ...loc];
}

function dayWindows(hours, y, m, d, tz) {
  const wd = tzParts(zonedToUtc(y, m, d, 12, 0, tz), tz).weekday;
  return (hours.windows?.[String(wd)] || []).map(([a, b]) => {
    const [ah, am] = a.split(':').map(Number); const [bh, bm] = b.split(':').map(Number);
    return [zonedToUtc(y, m, d, ah, am, tz), zonedToUtc(y, m, d, bh, bm, tz)];
  });
}

function insideHours(res, start, end) {
  const a = getProfile().appointments;
  const hours = res.hours || a.hours;
  const tz = hours.tz || 'Europe/Paris';
  const p = tzParts(start, tz);
  return dayWindows(hours, p.y, p.m, p.d, tz).some(([ws, we]) => start >= ws && end <= we);
}

/** Créneaux libres réels. Lève une erreur si l'agenda est injoignable (on n'invente jamais). */
export async function getSlots({ from, to, durationMin, limit = 6, resourceId } = {}) {
  const a = getProfile().appointments;
  const dur = durationMin || a.durationMin;
  const now = new Date();
  const earliest = addMinutes(now, a.minNoticeMin);
  const start = from ? new Date(from) : earliest;
  const end = to ? new Date(to) : addMinutes(start, 14 * 1440);
  const out = [];
  const list = resources().filter((r) => !resourceId || r.id === resourceId || r.name === resourceId);
  if (!list.length) throw new Error('Ressource inconnue');
  for (const res of list) {
    const busy = await busyFor(res, addMinutes(start, -a.bufferMin), addMinutes(end, 1440));
    const hours = res.hours || a.hours;
    const tz = hours.tz || 'Europe/Paris';
    const p0 = tzParts(start, tz);
    for (let i = 0; i < 31; i++) {
      const day = new Date(Date.UTC(p0.y, p0.m - 1, p0.d + i));
      const y = day.getUTCFullYear(), m = day.getUTCMonth() + 1, d = day.getUTCDate();
      for (const [ws, we] of dayWindows(hours, y, m, d, tz)) {
        for (let t = ws.getTime(); t + dur * 60000 <= we.getTime(); t += a.slotStepMin * 60000) {
          const s = new Date(t), e = new Date(t + dur * 60000);
          if (s < earliest || s < start || s >= end) continue;
          if (busy.some((b) => overlaps(addMinutes(s, -a.bufferMin), addMinutes(e, a.bufferMin), b.start, b.end))) continue;
          out.push({ start: s.toISOString(), end: e.toISOString(), resource: res.id, resourceName: res.name, label: formatLocal(s, tz) });
        }
      }
    }
  }
  out.sort((x, y) => x.start.localeCompare(y.start));
  // Variété : au plus 3 créneaux par jour proposés.
  const perDay = {}; const picked = [];
  for (const s of out) {
    const k = s.start.slice(0, 10);
    perDay[k] = (perDay[k] || 0) + 1;
    if (perDay[k] <= 3) picked.push(s);
    if (picked.length >= limit) break;
  }
  return picked;
}

export function describeAppointment(a, contact, summary = '') {
  const d = typeof a.details === 'string' ? parseJson(a.details, {}) : a.details || {};
  const tz = getProfile().appointments.hours.tz;
  return [
    `Client : ${contact?.name || d.name || '—'}`,
    `Entreprise : ${contact?.company || d.company || '—'}`,
    `Téléphone : ${contact?.phone || '—'}`,
    `E-mail : ${contact?.email || d.email || '—'}`,
    `Besoins : ${d.needs || contact?.needs || '—'}`,
    `Budget : ${d.budget || contact?.budget || '—'}`,
    `Date et heure : ${formatLocal(a.start_at, tz)} (${a.mode === 'phone' ? 'rendez-vous téléphonique' : a.mode})`,
    `Résumé de la conversation : ${summary || d.summary || '—'}`,
    d.notes ? `Notes : ${d.notes}` : '',
  ].filter(Boolean).join('\n');
}

/** Planifie rappels SMS + appel de rendez-vous automatique. */
function scheduleFollowUps(appt) {
  const profile = getProfile();
  const start = new Date(appt.start_at);
  for (const m of profile.sms.reminders || []) {
    const at = addMinutes(start, -m);
    if (at > new Date()) enqueue({ type: 'appointment_reminder', payload: { appointmentId: appt.id, minutes: m }, runAt: at, dedupeKey: `appt:${appt.id}:rem:${m}` });
  }
  if (profile.appointments.mode === 'agent_call' && appt.mode === 'phone') {
    enqueue({ type: 'appointment_call', payload: { appointmentId: appt.id }, runAt: start, dedupeKey: `appt:${appt.id}:call` });
  }
}

export function getAppointment(id) {
  const a = get('SELECT * FROM appointments WHERE id=?', id);
  return a ? { ...a, details: parseJson(a.details, {}) } : null;
}

export function bookAppointment({ contact, start, durationMin, resourceId, mode = 'phone', details = {} }) {
  return withLock(async () => {
    const profile = getProfile();
    if (!profile.appointments.enabled) throw new Error('Prise de rendez-vous désactivée');
    const a = profile.appointments;
    const dur = durationMin || a.durationMin;
    const s = parseWhen(start, a.hours.tz);
    if (!s || isNaN(s)) throw new Error('Date de début invalide');
    const e = addMinutes(s, dur);
    if (s < addMinutes(new Date(), a.minNoticeMin)) throw new Error('Créneau trop proche ou passé');
    const list = resources();
    const cands = resourceId ? list.filter((r) => r.id === resourceId || r.name === resourceId) : list;
    let chosen = null;
    for (const res of cands) {
      if (!insideHours(res, s, e)) continue;
      const busy = await busyFor(res, addMinutes(s, -a.bufferMin - 1), addMinutes(e, a.bufferMin + 1));
      if (!busy.some((b) => overlaps(addMinutes(s, -a.bufferMin), addMinutes(e, a.bufferMin), b.start, b.end))) { chosen = res; break; }
    }
    if (!chosen) throw new Error('Ce créneau n’est pas disponible (déjà pris ou hors horaires). Proposez d’autres créneaux avec check_availability.');
    const prov = providerFor(chosen);
    const row = {
      contact_id: contact.id, provider: prov.name, resource: chosen.id, calendar_id: calId(chosen, prov),
      start_at: s.toISOString(), end_at: e.toISOString(), mode, details: JSON.stringify(details),
    };
    const tmp = { ...row, details };
    const ev = await prov.createEvent({
      calendarId: row.calendar_id, title: `RDV – ${contact.name || details.name || 'Client'}${contact.company ? ` (${contact.company})` : ''}`,
      description: describeAppointment(tmp, contact), start: s, end: e, location: mode === 'phone' ? 'Téléphone' : details.location || '', timeZone: a.hours.tz,
    });
    const r = run('INSERT INTO appointments(contact_id,provider,resource,calendar_id,external_id,start_at,end_at,status,mode,details,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      row.contact_id, row.provider, row.resource, row.calendar_id, ev.id, row.start_at, row.end_at, 'confirmed', mode, row.details, nowIso(), nowIso());
    const appt = getAppointment(Number(r.lastInsertRowid));
    scheduleFollowUps(appt);
    run("UPDATE contacts SET status=CASE WHEN status IN ('won','dnc') THEN status ELSE 'appointment' END, updated_at=? WHERE id=?", nowIso(), contact.id);
    audit('agent', 'appointment.book', { id: appt.id, contactId: contact.id, start: appt.start_at });
    emitEvent('appointment.booked', { contactId: contact.id, refId: appt.id });
    return { appointment: appt, label: formatLocal(s, a.hours.tz), provider: prov.name, resource: chosen.name, link: ev.link };
  });
}

export function rescheduleAppointment(id, newStart, durationMin) {
  return withLock(async () => {
    const appt = getAppointment(id);
    if (!appt || appt.status !== 'confirmed') throw new Error('Rendez-vous introuvable ou déjà annulé');
    const a = getProfile().appointments;
    const s = parseWhen(newStart, a.hours.tz);
    if (!s) throw new Error('Date invalide');
    const dur = durationMin || (new Date(appt.end_at) - new Date(appt.start_at)) / 60000;
    const e = addMinutes(s, dur);
    if (s < addMinutes(new Date(), a.minNoticeMin)) throw new Error('Créneau trop proche ou passé');
    const res = resources().find((r) => r.id === appt.resource) || resources()[0];
    if (!insideHours(res, s, e)) throw new Error('Hors des horaires de rendez-vous');
    const busy = (await busyFor(res, addMinutes(s, -a.bufferMin - 1), addMinutes(e, a.bufferMin + 1)))
      .filter((b) => !(Math.abs(b.start - new Date(appt.start_at)) < 1000 && Math.abs(b.end - new Date(appt.end_at)) < 1000));
    if (busy.some((b) => overlaps(addMinutes(s, -a.bufferMin), addMinutes(e, a.bufferMin), b.start, b.end))) throw new Error('Créneau indisponible');
    const prov = providers.get(appt.provider) || localCalendar;
    await prov.updateEvent({ calendarId: appt.calendar_id, id: appt.external_id, start: s, end: e, timeZone: a.hours.tz });
    run('UPDATE appointments SET start_at=?, end_at=?, reminders_sent=NULL, updated_at=? WHERE id=?', s.toISOString(), e.toISOString(), nowIso(), id);
    cancelTasks(`appt:${id}:`);
    const upd = getAppointment(id);
    scheduleFollowUps(upd);
    audit('agent', 'appointment.reschedule', { id, start: upd.start_at });
    return { appointment: upd, label: formatLocal(s, a.hours.tz) };
  });
}

export function cancelAppointment(id) {
  return withLock(async () => {
    const appt = getAppointment(id);
    if (!appt) throw new Error('Rendez-vous introuvable');
    if (appt.status === 'cancelled') return { appointment: appt };
    const prov = providers.get(appt.provider) || localCalendar;
    try { await prov.deleteEvent({ calendarId: appt.calendar_id, id: appt.external_id }); } catch (e) { if (!/404|410/.test(e.message)) throw e; }
    run("UPDATE appointments SET status='cancelled', updated_at=? WHERE id=?", nowIso(), id);
    cancelTasks(`appt:${id}:`);
    audit('agent', 'appointment.cancel', { id });
    return { appointment: getAppointment(id) };
  });
}

/** Met à jour la description de l'événement avec le résumé de la conversation (après l'appel). */
export async function attachSummary(id, summary, contact) {
  const appt = getAppointment(id);
  if (!appt) return;
  const details = { ...appt.details, summary };
  run('UPDATE appointments SET details=? WHERE id=?', JSON.stringify(details), id);
  const prov = providers.get(appt.provider) || localCalendar;
  try {
    await prov.updateEvent({ calendarId: appt.calendar_id, id: appt.external_id, description: describeAppointment({ ...appt, details }, contact, summary) });
  } catch (e) { audit('system', 'appointment.summary_failed', { id, error: e.message }); }
}

export const upcomingForContact = (contactId) =>
  all("SELECT * FROM appointments WHERE contact_id=? AND status='confirmed' AND start_at>? ORDER BY start_at", contactId, nowIso())
    .map((a) => ({ ...a, details: parseJson(a.details, {}) }));
