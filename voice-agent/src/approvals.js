// Validation écrite des décisions exceptionnelles : l'agent demande par SMS au propriétaire, attend sa réponse, puis reprend le dossier lui-même.
import { all, audit, get, run } from './db.js';
import { getContact } from './crm.js';
import { buildQuote } from './quotes.js';
import { addMemory } from './crm.js';
import { notifyOwner } from './messaging.js';
import { enqueue } from './scheduler.js';
import { nowIso, parseJson, truncate } from './util.js';

export async function requestApproval({ kind, contactId, callId, summary, payload = {} }) {
  const r = run('INSERT INTO approvals(kind,contact_id,call_id,summary,payload,created_at) VALUES(?,?,?,?,?,?)',
    kind, contactId ?? null, callId ?? null, truncate(summary, 600), JSON.stringify(payload), nowIso());
  const id = Number(r.lastInsertRowid);
  const c = contactId ? getContact(contactId) : null;
  await notifyOwner(`🔔 Validation #${id} — ${c ? `${c.name || c.phone}${c.company ? ' (' + c.company + ')' : ''} : ` : ''}${truncate(summary, 380)}\nRépondez « OUI ${id} » ou « NON ${id} »${kind === 'question' ? ' (ou répondez directement avec la réponse : « ' + id + ' votre réponse »)' : ''}.`);
  audit('agent', 'approval.request', { id, kind });
  return id;
}

export const getApproval = (id) => {
  const a = get('SELECT * FROM approvals WHERE id=?', id);
  return a ? { ...a, payload: parseJson(a.payload, {}) } : null;
};
export const pendingApprovals = () =>
  all("SELECT * FROM approvals WHERE status='pending' ORDER BY id").map((a) => ({ ...a, payload: parseJson(a.payload, {}) }));

const YES = /^(oui|ok|d['’]accord|valide[rz]?|accepte[rz]?|yes)\b[\s,.:;-]*/i;
const NO = /^(non|refuse[rz]?|no)\b[\s,.:;-]*/i;

/**
 * Formes reconnues (uniquement pour une validation RÉELLEMENT en attente — sinon le message part vers l'assistant) :
 *   « OUI 12 », « non #12 trop bas », « 12 oui », « 12 : réponse libre » (réponse à une question de l'agent).
 * Un message qui commence simplement par un nombre (« 2 devis à relancer ») n'est jamais interprété comme une décision.
 */
export function parseApprovalReply(text) {
  const t = String(text).trim();
  const pending = (id) => { const a = getApproval(id); return a && a.status === 'pending' ? a : null; };
  let m = t.match(/^(oui|ok|d['’]accord|valide[rz]?|accepte[rz]?|yes|non|refuse[rz]?|no)\s*#?(\d+)\b[\s,.:;-]*(.*)$/is);
  if (m && pending(+m[2])) return { id: +m[2], approve: YES.test(m[1]), note: m[3].trim() };
  m = t.match(/^#?(\d+)\s+(oui|ok|non|no|yes)\b[\s,.:;-]*(.*)$/is);
  if (m && pending(+m[1])) return { id: +m[1], approve: YES.test(m[2]), note: m[3].trim() };
  m = t.match(/^#?(\d+)\s*[:—-]\s*(.+)$/s);
  if (m) {
    const a = pending(+m[1]);
    if (!a) return null;
    const rest = m[2].trim();
    if (YES.test(rest)) return { id: a.id, approve: true, note: rest.replace(YES, '').trim() };
    if (NO.test(rest)) return { id: a.id, approve: false, note: rest.replace(NO, '').trim() };
    if (a.kind === 'question') return { id: a.id, approve: true, note: rest }; // réponse à une question de l'agent
  }
  return null;
}

/**
 * Applique la décision. `override` permet une contre-proposition ({discountPct, price}).
 * Planifie ensuite le suivi client : le propriétaire n'est jamais mis en relation avec le client.
 */
export function answerApproval(id, { approve, note = '', override = {}, actor = 'owner' }) {
  const a = getApproval(id);
  if (!a) throw new Error(`Validation #${id} introuvable`);
  if (a.status !== 'pending') throw new Error(`Validation #${id} déjà traitée (${a.status})`);
  let result = {};
  if (approve && a.kind === 'quote') {
    const contact = getContact(a.contact_id);
    const p = a.payload;
    let items = p.items;
    if (override.price != null && items?.length) items = items.map((i, k) => (k === 0 ? { ...i, offerId: null, unitPrice: +override.price, custom: true } : i));
    const b = buildQuote({ contact, items, discountPct: override.discountPct ?? p.discountPct, mockupUrl: p.mockupUrl, notes: p.notes, force: true });
    if (!b.ok) throw new Error(b.error || 'Devis impossible');
    result = { quoteId: b.quote.id };
  }
  run('UPDATE approvals SET status=?, answer=?, answered_at=?, payload=? WHERE id=?',
    approve ? 'approved' : 'rejected', note, nowIso(), JSON.stringify({ ...a.payload, result, override }), id);
  if (a.contact_id) addMemory(a.contact_id, 'decision', `Décision du responsable (#${id}, ${a.kind}) : ${approve ? 'ACCORD' : 'REFUS'}${note ? ' — ' + note : ''}. Contexte : ${a.summary}`);
  audit(actor, 'approval.answer', { id, approve });
  if (a.contact_id) enqueue({ type: 'approval_followup', payload: { approvalId: id }, runAt: new Date(), dedupeKey: `approval:${id}:followup` });
  return { id, approved: approve, ...result };
}
