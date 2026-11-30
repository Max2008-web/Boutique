// Cycle de vie des appels : création (entrant/sortant), rappels de statut Twilio, finalisation idempotente.
import { all, audit, get, run } from './db.js';
import { config } from './config.js';
import { canPlaceCall, estimateCallCost, isStopped, recordSpend } from './compliance.js';
import { getContact, upsertContact } from './crm.js';
import { getProfile } from './profile.js';
import { enqueue, emitEvent } from './scheduler.js';
import { hangupCall, placeCall } from './twilio.js';
import { log, nowIso, normalizePhone, parseJson } from './util.js';

export const sessions = new Map(); // callId -> CallSession (appels actifs sur ce serveur)

const hooks = [];
/** Les modules (campagnes…) s'abonnent à la fin des appels sans créer de dépendance circulaire. */
export const onCallFinalized = (fn) => hooks.push(fn);

export const getCall = (id) => {
  const c = get('SELECT * FROM calls WHERE id=?', id);
  return c ? { ...c, transcript: parseJson(c.transcript, []), report: parseJson(c.report, null), tool_log: parseJson(c.tool_log, []) } : null;
};
export const activeCalls = () => all("SELECT * FROM calls WHERE status IN ('queued','ringing','in-progress')");

const ANON = new Set(['anonymous', 'unknown', 'restricted', 'unavailable', '+266696687', '+86282452253', '']);

export function createInboundCall({ callSid, from, to }) {
  let contact = null;
  const phone = ANON.has(String(from || '').toLowerCase()) ? null : normalizePhone(from, config.defaultCountry);
  if (phone) contact = upsertContact({ phone }, { source: 'inbound_call' }).contact;
  const r = run('INSERT INTO calls(call_sid,direction,contact_id,purpose,from_number,to_number,status,started_at,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    callSid, 'inbound', contact?.id ?? null, 'inbound', from, to, 'in-progress', nowIso(), nowIso());
  return getCall(Number(r.lastInsertRowid));
}

/** Lance un appel sortant après TOUS les contrôles de conformité. */
export async function startOutboundCall({ contactId, campaignId = null, purpose = 'prospecting', instructions = '' }) {
  const contact = getContact(contactId);
  const chk = canPlaceCall(contact, { purpose });
  if (!chk.ok) return { ok: false, reason: chk.reason, blocked: chk.blocked };
  const profile = getProfile();
  if (activeCalls().length >= profile.calling.maxConcurrent) return { ok: false, reason: 'capacité simultanée atteinte', blocked: 'busy' };
  const r = run('INSERT INTO calls(direction,contact_id,campaign_id,purpose,instructions,from_number,to_number,status,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    'outbound', contact.id, campaignId, purpose, instructions, config.twilio.phoneNumber, contact.phone, 'queued', nowIso());
  const callId = Number(r.lastInsertRowid);
  try {
    const t = await placeCall({ to: contact.phone, callId });
    run('UPDATE calls SET call_sid=? WHERE id=?', t.sid, callId);
    audit('agent', 'call.place', { callId, contactId, purpose });
    return { ok: true, callId, sid: t.sid };
  } catch (e) {
    const geo = e.code === 21215 ? ' (activez les permissions géographiques Twilio pour ce pays)' : '';
    run("UPDATE calls SET status='failed', outcome='failed', ended_at=?, finalized=1, summary=? WHERE id=?", nowIso(), `Échec Twilio : ${e.message}${geo}`, callId);
    log.error('placeCall', e.message);
    return { ok: false, reason: `Twilio : ${e.message}${geo}`, blocked: 'twilio', callId };
  }
}

export function inboundAllowed() {
  return !isStopped() && getProfile().calling.inbound;
}

export function markAnswered(callId, answeredBy) {
  run("UPDATE calls SET status='in-progress', answered_at=COALESCE(answered_at, ?), answered_by=COALESCE(?, answered_by), started_at=COALESCE(started_at, ?) WHERE id=?", nowIso(), answeredBy || null, nowIso(), callId);
}

export async function hangup(callId, reason = '') {
  const c = getCall(callId);
  if (c?.call_sid) { try { await hangupCall(c.call_sid); } catch (e) { log.warn('hangup', e.message); } }
  audit('system', 'call.hangup', { callId, reason });
}

const FINAL = new Set(['completed', 'busy', 'no-answer', 'failed', 'canceled']);

/** Rappel de statut Twilio. */
export function onTwilioStatus({ callId, callSid, status, duration }) {
  const row = callId ? get('SELECT * FROM calls WHERE id=?', callId) : get('SELECT * FROM calls WHERE call_sid=?', callSid);
  if (!row) return;
  if (callSid && !row.call_sid) run('UPDATE calls SET call_sid=? WHERE id=?', callSid, row.id);
  if (status === 'ringing') run("UPDATE calls SET status='ringing' WHERE id=? AND status='queued'", row.id);
  else if (status === 'in-progress') markAnswered(row.id);
  else if (FINAL.has(status)) finalizeCall(row.id, { status, durationS: duration != null ? +duration : undefined });
}

export function finalizeCall(callId, { status = 'completed', durationS, outcome } = {}) {
  const row = get('SELECT * FROM calls WHERE id=?', callId);
  if (!row || row.finalized) return;
  const ended = new Date();
  const start = row.answered_at ? new Date(row.answered_at) : null;
  const dur = durationS ?? (start ? Math.max(0, Math.round((ended - start) / 1000)) : 0);
  let out = outcome || row.outcome;
  if (!out) {
    if (['busy', 'no-answer', 'failed', 'canceled'].includes(status)) out = status;
    else if (/machine|fax/.test(row.answered_by || '')) out = 'voicemail';
    else out = dur < 5 ? 'no_answer' : 'completed';
  }
  if (/machine|fax/.test(row.answered_by || '') && !['dnc'].includes(out)) out = 'voicemail';
  const cost = dur > 0 ? Math.ceil(dur / 60) * (row.direction === 'inbound' ? config.costs.voiceInPerMin : config.costs.voiceOutPerMin) + (dur / 60) * config.costs.aiPerMin : 0;
  run("UPDATE calls SET status=?, outcome=?, ended_at=?, duration_s=?, cost=?, finalized=1 WHERE id=? AND finalized=0",
    status === 'completed' || FINAL.has(status) ? status : 'completed', out, ended.toISOString(), dur, cost, callId);
  if (cost > 0) recordSpend('call', cost, row.call_sid || callId);
  if (row.contact_id) {
    run("UPDATE contacts SET last_contacted_at=?, status=CASE WHEN status='new' THEN 'contacted' ELSE status END, updated_at=? WHERE id=?", nowIso(), nowIso(), row.contact_id);
  }
  const call = getCall(callId);
  for (const h of hooks) { try { h(call); } catch (e) { log.error('hook finalize', e); } }
  if (dur >= 3 || (call.transcript || []).length) enqueue({ type: 'postcall', payload: { callId }, dedupeKey: `postcall:${callId}` });
  emitEvent('call.completed', { contactId: row.contact_id, callId, refId: callId });
  sessions.delete(callId);
}

/** Résultat de la détection de répondeur (AMD asynchrone Twilio). */
export function onAnsweredBy({ callId, callSid, answeredBy }) {
  const row = callId ? get('SELECT * FROM calls WHERE id=?', callId) : get('SELECT * FROM calls WHERE call_sid=?', callSid);
  if (!row) return;
  run('UPDATE calls SET answered_by=? WHERE id=?', answeredBy, row.id);
  sessions.get(row.id)?.onAnsweredBy(answeredBy);
}

/** Filet de sécurité au redémarrage : appels restés « en cours » alors que le serveur était arrêté. */
export function recoverCalls(ageMinutes = 20) {
  const stale = all("SELECT id FROM calls WHERE finalized=0 AND status IN ('queued','ringing','in-progress') AND created_at<?", new Date(Date.now() - ageMinutes * 60000).toISOString())
    .filter((c) => !sessions.has(c.id));
  for (const s of stale) finalizeCall(s.id, { status: 'failed', outcome: 'interrupted' });
  return stale.length;
}
export { estimateCallCost };
