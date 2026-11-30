// Gestionnaires de tâches autonomes : post-appel, rappels, rendez-vous téléphoniques, relances, déclencheurs, maintenance.
import { all, audit, get, run } from './db.js';
import { config } from './config.js';
import { attachSummary, getAppointment } from './calendar/index.js';
import { getCall, sessions, startOutboundCall } from './calls.js';
import { isStopped, nextWindowStart } from './compliance.js';
import { addMemory, getContact, updateContact } from './crm.js';
import { generateJson, generateText } from './llm.js';
import { notifyOwner, sendContactSms } from './messaging.js';
import { paymentInstructions } from './payments.js';
import { describeHours, getProfile, inWindows } from './profile.js';
import { getQuote, quotesForContact } from './quotes.js';
import { enqueue, listTriggers, registerHandler } from './scheduler.js';
import { addMinutes, formatLocal, log, nowIso, parseJson, truncate, uid } from './util.js';
import { getApproval } from './approvals.js';

const tz = () => getProfile().appointments.hours.tz;
const firstName = (c) => (c?.name || '').split(/\s+/)[0] || '';

// ---------- Post-appel ----------
const OUTCOMES = ['interested', 'not_interested', 'callback', 'appointment_booked', 'sale', 'wrong_number', 'voicemail', 'no_decision', 'dnc', 'transferred', 'other'];

async function analyzeCall(call, contact) {
  const transcript = (call.transcript || []).map((t) => `${t.role === 'agent' ? 'Agent' : 'Interlocuteur'} : ${t.text}`).join('\n');
  if (!transcript.trim()) return null;
  const tools = (call.tool_log || []).filter((t) => ['book_appointment', 'create_quote', 'request_owner_approval', 'schedule_callback', 'mark_do_not_call', 'reschedule_appointment', 'cancel_appointment'].includes(t.name))
    .map((t) => `${t.name}(${JSON.stringify(t.args)}) → ${JSON.stringify(t.result)}`).join('\n');
  const prompt = `Tu analyses un appel téléphonique commercial pour le CRM. Réponds UNIQUEMENT en JSON, en français, avec UNIQUEMENT des faits présents dans la transcription ou le journal des actions (null si inconnu — n'invente rien).
Schéma : {"summary": "résumé en 2-4 phrases", "outcome": "${OUTCOMES.join('|')}", "needs": "besoins exprimés ou null", "budget": "budget cité ou null", "sentiment": "positif|neutre|négatif", "important": true|false, "next_steps": "prochaine étape concrète ou null", "followup_at": "date locale ISO YYYY-MM-DDTHH:MM si un rappel a été demandé, sinon null", "contact": {"name": null, "company": null, "email": null, "sector": null, "website": null}, "facts": ["faits durables à retenir"], "objections": ["objections soulevées"]}
Date actuelle : ${formatLocal(new Date(), tz())} (${tz()}). Sens de l'appel : ${call.direction}. Issue indiquée par l'agent : ${call.outcome || 'non précisée'}.
Journal des actions :
${tools || '(aucune)'}
Transcription :
${truncate(transcript, 24000)}`;
  return generateJson(prompt, { temperature: 0.1 });
}

function fallbackReport(call) {
  const lines = (call.transcript || []).filter((t) => t.role === 'client').map((t) => t.text).join(' ');
  return { summary: call.summary || (lines ? `Échange de ${call.duration_s}s. Propos du client : ${truncate(lines, 300)}` : `Appel de ${call.duration_s}s sans échange exploitable.`), outcome: null, needs: null, budget: null, important: false, next_steps: null, followup_at: null, contact: {}, facts: [], objections: [] };
}

export function buildClientSms({ profile, contact, report, quote, appt }) {
  const b = profile.business; const inc = new Set(profile.sms.include);
  const parts = [];
  if (inc.has('merci')) parts.push(`${firstName(contact) ? `Bonjour ${firstName(contact)}, m` : 'M'}erci pour notre échange avec ${b.name}.`);
  if (inc.has('besoins') && (report?.needs || contact?.needs)) parts.push(`Votre besoin : ${truncate(report?.needs || contact.needs, 140)}.`);
  if (quote) {
    if (inc.has('offre')) parts.push(`Prestation : ${truncate(quote.items.map((i) => i.description).join(', '), 120)}.`);
    if (inc.has('tarif')) parts.push(`Tarif : ${quote.total} ${quote.currency}${quote.discount_pct ? ` (remise ${quote.discount_pct} %)` : ''}.`);
  }
  if (appt && inc.has('rdv')) parts.push(`Rendez-vous téléphonique : ${formatLocal(appt.start_at, tz())}.`);
  if (report?.next_steps) parts.push(`Prochaine étape : ${truncate(report.next_steps, 140)}.`);
  if (quote && inc.has('devis')) parts.push(`Devis : ${quote.link}`);
  const mock = quote?.mockup_url || profile.sales.mockupUrl;
  if (mock && inc.has('maquette')) parts.push(`Maquette : ${mock}`);
  if (quote && quote.status !== 'paid' && inc.has('paiement')) parts.push(paymentInstructions(quote).replace(/\n+/g, ' '));
  if (inc.has('coordonnées')) parts.push([b.name, b.phone, b.email].filter(Boolean).join(' · '));
  parts.push('(Assistant IA) Répondez STOP pour ne plus recevoir de SMS.');
  return parts.join('\n');
}

registerHandler('postcall', async ({ callId }) => {
  let call = getCall(callId);
  if (!call || call.postcall_done) return;
  if (sessions.has(callId)) return { reschedule: addMinutes(new Date(), 0.1) };
  const contact = call.contact_id ? getContact(call.contact_id) : null;
  const profile = getProfile();
  let report = null;
  try { report = await analyzeCall(call, contact); } catch (e) { log.warn('analyse post-appel', e.message); }
  const hadConversation = (call.transcript || []).some((t) => t.role === 'client');
  if (!report) report = fallbackReport(call);

  const agentOutcome = call.outcome;
  let outcome = agentOutcome;
  if (report.outcome && OUTCOMES.includes(report.outcome) && (!agentOutcome || ['completed', 'other', 'no_decision'].includes(agentOutcome))) outcome = report.outcome;
  if (call.answered_by && /machine|fax/.test(call.answered_by)) outcome = 'voicemail';
  run('UPDATE calls SET summary=?, report=?, outcome=?, postcall_done=1 WHERE id=?', report.summary, JSON.stringify(report), outcome, callId);

  if (contact) {
    const upd = {};
    for (const k of ['name', 'company', 'email', 'sector', 'website']) if (report.contact?.[k] && !contact[k]) upd[k] = report.contact[k];
    if (report.needs && !contact.needs) upd.needs = report.needs;
    if (report.budget && !contact.budget) upd.budget = report.budget;
    const st = { interested: 'interested', callback: 'interested', not_interested: 'not_interested', appointment_booked: 'appointment', wrong_number: 'lost' }[outcome];
    if (st && !['won', 'dnc', 'quote_sent', 'appointment'].includes(contact.status)) upd.status = st;
    if (outcome === 'not_interested' && contact.status !== 'won') upd.status = 'not_interested';
    if (Object.keys(upd).length) updateContact(contact.id, upd);
    if (hadConversation) addMemory(contact.id, 'call', `Appel ${call.direction} du ${call.started_at?.slice(0, 10) || ''} : ${report.summary}${report.next_steps ? ' Suite : ' + report.next_steps : ''}${report.objections?.length ? ' Objections : ' + report.objections.join(' ; ') : ''}`);
    for (const f of report.facts || []) addMemory(contact.id, 'fact', f);
    for (const a of all("SELECT id, details FROM appointments WHERE contact_id=? AND status='confirmed'", contact.id)) {
      if (parseJson(a.details, {}).callId === callId) await attachSummary(a.id, report.summary, getContact(contact.id));
    }
    if (outcome === 'dnc') run("UPDATE contacts SET dnc=1,status='dnc',consent_sms=0,consent_call='opted_out' WHERE id=?", contact.id);
  }

  // Relances intelligentes
  const fresh = contact ? getContact(contact.id) : null;
  if (fresh && !fresh.dnc && profile.followups.enabled) {
    if (report.followup_at && ['callback', 'interested', 'no_decision'].includes(outcome)) {
      const { parseWhen } = await import('./util.js');
      const at = parseWhen(report.followup_at, tz());
      if (at && at > new Date()) enqueue({ type: 'callback', payload: { contactId: fresh.id, instructions: `Rappel demandé. Contexte : ${report.summary}`, purpose: 'callback' }, runAt: at, dedupeKey: `cb:${fresh.id}:${at.toISOString()}` });
    } else if (outcome === 'interested' && !all("SELECT id FROM appointments WHERE contact_id=? AND status='confirmed' AND start_at>?", fresh.id, nowIso()).length) {
      scheduleSmartFollowup(fresh, report.summary);
    }
  }

  // SMS récapitulatif au client (uniquement avec son accord)
  call = getCall(callId);
  if (fresh && hadConversation && profile.sms.summaryAfterCall && fresh.consent_sms && !fresh.dnc && call.duration_s >= 15 && !['voicemail', 'wrong_number', 'dnc'].includes(outcome)) {
    const quote = quotesForContact(fresh.id)[0];
    const appt = all("SELECT * FROM appointments WHERE contact_id=? AND status='confirmed' AND start_at>? ORDER BY start_at LIMIT 1", fresh.id, nowIso())[0];
    const sms = buildClientSms({ profile, contact: fresh, report, quote: quote && Date.now() - new Date(quote.created_at) < 6 * 3600e3 ? quote : null, appt });
    const r = await sendContactSms(fresh, sms, { kind: 'summary', callId });
    if (!r.sent) audit('system', 'sms.summary_skipped', { callId, reason: r.reason });
  }

  // Compte rendu écrit au propriétaire
  const mode = profile.sms.ownerSummary;
  const important = report.important || ['interested', 'appointment_booked', 'sale', 'callback', 'transferred', 'dnc'].includes(outcome);
  if (hadConversation && (mode === 'all' || (mode === 'important' && important))) {
    await notifyOwner(`📞 Appel #${callId} ${call.direction === 'inbound' ? 'entrant' : 'sortant'} — ${fresh?.name || fresh?.phone || 'inconnu'}${fresh?.company ? ' (' + fresh.company + ')' : ''} — ${outcome}.\n${truncate(report.summary, 330)}${report.next_steps ? '\nSuite : ' + truncate(report.next_steps, 120) : ''}`);
  }
});

function scheduleSmartFollowup(contact, context) {
  const f = getProfile().followups;
  const done = get("SELECT COUNT(*) AS n FROM calls WHERE contact_id=? AND purpose IN ('followup','callback') AND direction='outbound'", contact.id).n;
  if (done >= f.maxFollowups) return;
  let at = addMinutes(new Date(), f.spacingHours * 60);
  if (!inWindows(getProfile().calling.hours, at)) at = nextWindowStart(at);
  enqueue({ type: 'callback', payload: { contactId: contact.id, instructions: `Relance (contact intéressé, pas encore de rendez-vous ni de devis). Contexte : ${context}`, purpose: 'followup' }, runAt: at, dedupeKey: `fu:${contact.id}:${done + 1}` });
}

// ---------- Rappels / relances / rendez-vous téléphoniques ----------
async function placeOrDefer(payload, fallbackMinutes = 15) {
  if (isStopped()) return { reschedule: addMinutes(new Date(), 30) };
  const r = await startOutboundCall({ contactId: payload.contactId, campaignId: payload.campaignId || null, purpose: payload.purpose || 'callback', instructions: payload.instructions || '' });
  if (r.ok) return null;
  switch (r.blocked) {
    case 'busy': case 'hours': return { reschedule: addMinutes(r.blocked === 'hours' ? nextWindowStart() : new Date(), r.blocked === 'hours' ? 0 : 2) };
    case 'cap': return { reschedule: addMinutes(new Date(), 60) };
    case 'dup': return { reschedule: addMinutes(new Date(), fallbackMinutes) };
    case 'twilio': throw new Error(r.reason);
    default: audit('system', 'task.call_dropped', { ...payload, reason: r.reason }); return null;
  }
}

registerHandler('callback', async (p) => placeOrDefer(p));

registerHandler('appointment_call', async (p, task) => {
  const a = getAppointment(p.appointmentId);
  if (!a || a.status !== 'confirmed') return;
  const c = getContact(a.contact_id);
  if (!c || c.dnc) return;
  const tries = p.tries || 0;
  const instructions = `RENDEZ-VOUS TÉLÉPHONIQUE prévu ${formatLocal(a.start_at, tz())}. Client : ${c.name || ''} ${c.company ? '(' + c.company + ')' : ''}. Besoins : ${a.details.needs || c.needs || 'à préciser'}. Budget : ${a.details.budget || c.budget || 'à préciser'}. Mène l'entretien prévu : reformule le besoin, présente l'offre adaptée, propose un devis, puis les prochaines étapes.`;
  const r = await startOutboundCall({ contactId: c.id, purpose: 'appointment', instructions });
  if (r.ok) return;
  if (r.blocked === 'busy' || r.blocked === 'stop') return { reschedule: addMinutes(new Date(), 3) };
  if (r.blocked === 'twilio') throw new Error(r.reason);
  if (r.blocked === 'cap') return { reschedule: addMinutes(new Date(), 60) };
  audit('system', 'appointment_call.blocked', { id: a.id, reason: r.reason });
  void task; void tries;
});

registerHandler('appointment_reminder', async ({ appointmentId, minutes }) => {
  const a = getAppointment(appointmentId);
  if (!a || a.status !== 'confirmed') return;
  const c = getContact(a.contact_id);
  const b = getProfile().business;
  const when = formatLocal(a.start_at, tz());
  const body = `Rappel : votre rendez-vous téléphonique avec ${b.name} ${minutes >= 1440 ? 'est prévu' : 'a lieu bientôt'} ${when}. ${getProfile().appointments.mode === 'agent_call' ? 'Notre assistante virtuelle vous appellera à l’heure prévue.' : ''} Pour déplacer ou annuler, répondez à ce SMS.`;
  await sendContactSms(c, body, { kind: 'reminder' });
});

registerHandler('approval_followup', async ({ approvalId }) => {
  const a = getApproval(approvalId);
  if (!a || !a.contact_id) return;
  const c = getContact(a.contact_id);
  if (!c || c.dnc) return;
  const quote = a.payload?.result?.quoteId ? getQuote(a.payload.result.quoteId) : null;
  const b = getProfile().business;
  let text;
  if (a.status === 'approved') {
    text = `Bonjour ${firstName(c)}, ${b.name} : bonne nouvelle, votre demande est acceptée.${a.answer ? ' ' + a.answer : ''}${quote ? ` Votre devis n°${quote.id} (${quote.total} ${quote.currency}) : ${quote.link}` : ''}`;
  } else {
    text = `Bonjour ${firstName(c)}, ${b.name} : nous avons étudié votre demande. ${a.answer || 'Nous ne pouvons malheureusement pas y donner suite dans ces conditions.'} Nous restons à votre disposition.`;
  }
  const instructions = `Tu rappelles pour transmettre la réponse écrite du responsable à la demande du client (« ${a.summary} »). Décision : ${a.status === 'approved' ? 'ACCORDÉE' : 'REFUSÉE'}. ${a.answer ? 'Message du responsable : ' + a.answer : ''}${quote ? ` Un devis n°${quote.id} de ${quote.total} ${quote.currency} a été créé (lien envoyé par SMS si accord).` : ''} Sois fidèle à cette décision, sans rien ajouter ni promettre d'autre.`;
  const s = await sendContactSms(c, text + '\n(Assistant IA)', { kind: 'approval_answer' });
  if (!s.sent) { // pas de SMS possible → rappel téléphonique fidèle à la décision
    const r = await startOutboundCall({ contactId: c.id, purpose: 'approval', instructions });
    if (!r.ok && r.blocked === 'busy') return { reschedule: addMinutes(new Date(), 2) };
  }
});

// ---------- Déclencheurs ----------
registerHandler('trigger_action', async (p) => {
  const tr = listTriggers().find((t) => t.id === p.triggerId);
  if (!tr || !tr.enabled) return;
  const c = p.contactId ? getContact(p.contactId) : null;
  const cond = tr.condition;
  if (cond === 'quote_unpaid') { const q = p.refId ? getQuote(p.refId) : quotesForContact(c?.id)[0]; if (!q || q.status === 'paid') return; }
  if (cond === 'no_appointment' && c && all("SELECT id FROM appointments WHERE contact_id=? AND status='confirmed' AND start_at>?", c.id, nowIso()).length) return;
  if (cond === 'not_replied' && c && get("SELECT id FROM messages WHERE contact_id=? AND direction='in' AND created_at>?", c.id, p.at || new Date(Date.now() - tr.delay_minutes * 60000 - 60000).toISOString())) return;
  const act = tr.action || {};
  const sent = get("SELECT COUNT(*) AS n FROM messages WHERE contact_id=? AND kind='followup'", c?.id ?? -1).n;
  if (act.type === 'notify') { await notifyOwner(fill(act.body || tr.name, c, p)); return; }
  if (!c) return;
  if (act.type === 'sms') {
    if (sent >= getProfile().followups.maxFollowups) return;
    let body = fill(act.body, c, p);
    if (!body && act.instructions) body = await generateText(`Rédige un SMS de relance très court (≤ 300 caractères), poli, en français, pour ${c.name || 'le client'} (${c.company || ''}). Consigne : ${act.instructions}. Contexte CRM : statut ${c.status}, besoins ${c.needs || 'inconnus'}. N'invente aucun prix ni fait. Termine par « (Assistant IA) ».`).catch(() => '');
    if (!body) return;
    await sendContactSms(c, body, { kind: 'followup' });
  } else if (act.type === 'call') {
    return placeOrDefer({ contactId: c.id, purpose: 'followup', instructions: fill(act.instructions || act.body || 'Relance commerciale', c, p) });
  }
});

function fill(t, c, p) {
  return String(t || '').replace(/\{(name|company|quote_link|quote_total)\}/g, (_, k) => {
    if (k === 'name') return firstName(c); if (k === 'company') return c?.company || '';
    const q = p.refId ? getQuote(p.refId) : null; return k === 'quote_link' ? q?.link || '' : q?.total ?? '';
  });
}

// ---------- Maintenance (RGPD : conservation limitée) ----------
registerHandler('maintenance', async () => {
  const cutoff = new Date(Date.now() - config.dataRetentionDays * 86400e3).toISOString();
  const n = run("UPDATE calls SET transcript=NULL, tool_log=NULL WHERE created_at<? AND transcript IS NOT NULL", cutoff).changes;
  run('DELETE FROM audit WHERE ts<?', new Date(Date.now() - 2 * config.dataRetentionDays * 86400e3).toISOString());
  if (n) audit('system', 'retention.purge', { transcripts: n });
  enqueue({ type: 'maintenance', runAt: addMinutes(new Date(), 1440), dedupeKey: `maint:${uid(6)}` });
});

export function ensureMaintenance() {
  if (!get("SELECT id FROM tasks WHERE type='maintenance' AND status IN ('pending','running')")) enqueue({ type: 'maintenance', runAt: addMinutes(new Date(), 60), dedupeKey: `maint:${uid(6)}` });
}
void describeHours;
