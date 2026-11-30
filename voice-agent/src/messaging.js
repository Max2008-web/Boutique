// SMS sortants suivis (historique, plafonds, consentement) et notifications au propriétaire.
import { all, run } from './db.js';
import { config } from './config.js';
import { canSendSms, recordSpend } from './compliance.js';
import { log, nowIso, truncate } from './util.js';
import { sendSms, twilioConfigured } from './twilio.js';

const MAX_SMS = 1500;

/** Envoie un SMS à un contact en respectant consentement/DNC/plafonds. Renvoie {sent, reason}. */
export async function sendContactSms(contact, body, { kind = 'summary', callId } = {}) {
  const chk = canSendSms(contact, { kind });
  if (!chk.ok) { log.info(`SMS bloqué (${kind}) → ${contact?.phone}: ${chk.reason}`); return { sent: false, reason: chk.reason }; }
  return rawSend(contact.phone, contact.id, body, kind, callId);
}

async function rawSend(phone, contactId, body, kind) {
  const text = truncate(body, MAX_SMS);
  let sid = null; let status = 'queued';
  if (twilioConfigured()) {
    try { const r = await sendSms(phone, text); sid = r.sid; status = r.status; }
    catch (e) { log.error('Échec SMS', e.message); status = 'failed'; run('INSERT INTO messages(direction,phone,contact_id,body,kind,sid,status,created_at) VALUES(?,?,?,?,?,?,?,?)', 'out', phone, contactId, text, kind, null, status, nowIso()); return { sent: false, reason: e.message }; }
  } else { status = 'not_configured'; }
  run('INSERT INTO messages(direction,phone,contact_id,body,kind,sid,status,created_at) VALUES(?,?,?,?,?,?,?,?)', 'out', phone, contactId, text, kind, sid, status, nowIso());
  const segs = Math.ceil(text.length / (/[^\x00-\x7F]/.test(text) ? 67 : 153)) || 1;
  recordSpend('sms', config.costs.smsPerMessage * segs, sid || '');
  return { sent: status !== 'not_configured', sid, status };
}

/** Message écrit au propriétaire (SMS) — canal officiel pour toute information importante. */
export async function notifyOwner(text, { important = true } = {}) {
  const phone = config.ownerPhone;
  run('INSERT INTO messages(direction,phone,contact_id,body,kind,sid,status,created_at) VALUES(?,?,?,?,?,?,?,?)', 'out', phone || 'owner', null, text, 'owner', null, 'queued', nowIso());
  if (!phone || !twilioConfigured()) { log.info('[notif propriétaire]', text); return { sent: false }; }
  try { await sendSms(phone, truncate(text, MAX_SMS)); recordSpend('sms', config.costs.smsPerMessage, 'owner'); return { sent: true }; }
  catch (e) { log.error('Notification propriétaire échouée', e.message); return { sent: false, reason: e.message }; }
  void important;
}

export function recordInbound(phone, contactId, body, sid) {
  run('INSERT INTO messages(direction,phone,contact_id,body,kind,sid,status,created_at) VALUES(?,?,?,?,?,?,?,?)', 'in', phone, contactId, body, 'sms', sid || null, 'received', nowIso());
}

export const lastMessages = (contactId, n = 12) =>
  all('SELECT direction, body, created_at FROM messages WHERE contact_id=? ORDER BY id DESC LIMIT ?', contactId, n).reverse();

/** E-mail transactionnel (devis) via Resend, si configuré. */
export async function sendEmail({ to, subject, text }) {
  if (!config.email.resendApiKey || !config.email.from) return { sent: false, reason: 'e-mail non configuré' };
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST', headers: { authorization: `Bearer ${config.email.resendApiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: config.email.from, to: [to], subject, text }), signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return { sent: false, reason: `Resend ${res.status}` };
  return { sent: true };
}
