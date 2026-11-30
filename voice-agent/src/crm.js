// CRM : contacts, mémoire à long terme, base de connaissances, historique.
import { all, audit, get, run, tx } from './db.js';
import { config } from './config.js';
import { nowIso, normalizePhone, parseJson } from './util.js';

const FIELDS = ['name', 'company', 'email', 'sector', 'city', 'website', 'type', 'status', 'needs', 'budget', 'notes',
  'language', 'consent_sms', 'consent_call', 'dnc', 'dnc_reason', 'last_contacted_at'];

export const STATUS_ORDER = ['new', 'contacted', 'interested', 'appointment', 'quote_sent', 'won', 'lost', 'not_interested', 'dnc'];

const clean = (v) => (typeof v === 'string' ? v.trim() : v);
const empty = (v) => v === undefined || v === null || v === '';

export function getContact(id) {
  const c = get('SELECT * FROM contacts WHERE id=?', id);
  return c ? { ...c, meta: parseJson(c.meta, {}) } : null;
}

export function findContactByPhone(phone) {
  const p = normalizePhone(phone, config.defaultCountry);
  if (!p) return null;
  const c = get('SELECT * FROM contacts WHERE phone=?', p);
  return c ? { ...c, meta: parseJson(c.meta, {}) } : null;
}

/** Crée ou complète un contact. Les champs vides n'écrasent jamais l'existant. */
export function upsertContact(input, { source = 'manual', overwrite = false } = {}) {
  const phone = normalizePhone(input.phone, config.defaultCountry);
  if (!phone) throw new Error(`Numéro invalide : ${input.phone}`);
  const existing = get('SELECT * FROM contacts WHERE phone=?', phone);
  const now = nowIso();
  if (!existing) {
    const vals = {};
    for (const f of FIELDS) if (!empty(input[f])) vals[f] = clean(input[f]);
    const meta = { source, ...(input.meta || {}) };
    const cols = ['phone', 'meta', 'created_at', 'updated_at', ...Object.keys(vals)];
    const params = [phone, JSON.stringify(meta), now, now, ...Object.values(vals)];
    const r = run(`INSERT INTO contacts(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`, ...params);
    return { contact: getContact(Number(r.lastInsertRowid)), created: true };
  }
  const sets = []; const params = [];
  for (const f of FIELDS) {
    if (empty(input[f])) continue;
    if (!overwrite && !empty(existing[f]) && !['status', 'consent_sms', 'consent_call', 'dnc', 'dnc_reason', 'last_contacted_at'].includes(f)) continue;
    sets.push(`${f}=?`); params.push(clean(input[f]));
  }
  if (input.meta) { sets.push('meta=?'); params.push(JSON.stringify({ ...parseJson(existing.meta, {}), ...input.meta })); }
  if (sets.length) {
    sets.push('updated_at=?'); params.push(now);
    run(`UPDATE contacts SET ${sets.join(',')} WHERE id=?`, ...params, existing.id);
  }
  return { contact: getContact(existing.id), created: false };
}

export function updateContact(id, fields) {
  const sets = []; const params = [];
  for (const f of FIELDS) if (fields[f] !== undefined) { sets.push(`${f}=?`); params.push(clean(fields[f])); }
  if (!sets.length) return getContact(id);
  sets.push('updated_at=?'); params.push(nowIso());
  run(`UPDATE contacts SET ${sets.join(',')} WHERE id=?`, ...params, id);
  return getContact(id);
}

export function setDnc(contactId, reason = 'demande du contact') {
  run("UPDATE contacts SET dnc=1, dnc_reason=?, status='dnc', consent_sms=0, consent_call='opted_out', updated_at=? WHERE id=?", reason, nowIso(), contactId);
  // retire le contact de toutes les files d'attente de campagne
  run("UPDATE campaign_contacts SET status='skipped', last_outcome='dnc', updated_at=? WHERE contact_id=? AND status IN ('pending','retry','calling')", nowIso(), contactId);
  audit('system', 'contact.dnc', { contactId, reason });
}

export function listContacts({ q, status, limit = 50, offset = 0 } = {}) {
  const w = []; const p = [];
  if (q) { w.push('(name LIKE ? OR company LIKE ? OR phone LIKE ? OR email LIKE ?)'); p.push(...Array(4).fill(`%${q}%`)); }
  if (status) { w.push('status=?'); p.push(status); }
  return all(`SELECT * FROM contacts ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY updated_at DESC LIMIT ? OFFSET ?`, ...p, limit, offset);
}

/** Droit à l'effacement (RGPD) : supprime les données personnelles, garde une trace anonymisée. */
export function eraseContact(id) {
  tx(() => {
    const c = get('SELECT phone FROM contacts WHERE id=?', id);
    if (!c) return;
    run('DELETE FROM memories WHERE contact_id=?', id);
    run('DELETE FROM messages WHERE contact_id=?', id);
    run('DELETE FROM approvals WHERE contact_id=?', id);
    run("UPDATE calls SET transcript=NULL, summary=NULL, report=NULL, tool_log=NULL, to_number=NULL, from_number=NULL WHERE contact_id=?", id);
    run('UPDATE appointments SET details=NULL WHERE contact_id=?', id);
    run('DELETE FROM quotes WHERE contact_id=?', id);
    run('DELETE FROM campaign_contacts WHERE contact_id=?', id);
    // On conserve le numéro (hash non nécessaire) uniquement pour garantir qu'il ne sera plus rappelé.
    run("UPDATE contacts SET name=NULL, company=NULL, email=NULL, sector=NULL, city=NULL, website=NULL, needs=NULL, budget=NULL, notes=NULL, meta='{}', dnc=1, dnc_reason='effacement RGPD', status='dnc', consent_sms=0, consent_call='opted_out', updated_at=? WHERE id=?", nowIso(), id);
  });
  audit('owner', 'contact.erase', { id });
}

export function exportContact(id) {
  return {
    contact: getContact(id),
    calls: all('SELECT id, direction, started_at, duration_s, outcome, summary, transcript FROM calls WHERE contact_id=?', id),
    messages: all('SELECT direction, body, created_at FROM messages WHERE contact_id=?', id),
    appointments: all('SELECT * FROM appointments WHERE contact_id=?', id),
    quotes: all('SELECT * FROM quotes WHERE contact_id=?', id),
    memories: all('SELECT kind, content, created_at FROM memories WHERE contact_id=?', id),
  };
}

// ---------- Mémoire ----------
export function addMemory(contactId, kind, content) {
  if (!content) return;
  run('INSERT INTO memories(contact_id,kind,content,created_at) VALUES(?,?,?,?)', contactId ?? null, kind, String(content).slice(0, 1500), nowIso());
}
export const getMemories = (contactId, n = 8) =>
  all('SELECT * FROM memories WHERE contact_id=? ORDER BY id DESC LIMIT ?', contactId, n).reverse();
export const getGlobalMemories = (n = 5) =>
  all('SELECT * FROM memories WHERE contact_id IS NULL ORDER BY id DESC LIMIT ?', n).reverse();

// ---------- Base de connaissances ----------
export function addKnowledge(title, content) {
  const r = run('INSERT INTO knowledge(title,content,created_at) VALUES(?,?,?)', title, content, nowIso());
  return Number(r.lastInsertRowid);
}
export const listKnowledge = () => all('SELECT * FROM knowledge ORDER BY id');
export const deleteKnowledge = (id) => run('DELETE FROM knowledge WHERE id=?', id);

const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
export function searchKnowledge(query, n = 4) {
  const words = norm(query).split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  if (!words.length) return [];
  return listKnowledge()
    .map((k) => {
      const t = norm(k.title), c = norm(k.content);
      let score = 0;
      for (const w of words) { if (t.includes(w)) score += 3; if (c.includes(w)) score += 1; }
      return { ...k, score };
    })
    .filter((k) => k.score > 0).sort((a, b) => b.score - a.score).slice(0, n);
}
export function knowledgeForPrompt(maxChars = 6000) {
  const out = []; let size = 0;
  for (const k of listKnowledge()) {
    size += k.title.length + k.content.length;
    if (size > maxChars) break;
    out.push(k);
  }
  return out;
}

export function contactTimeline(id) {
  return {
    calls: all('SELECT id, direction, status, outcome, summary, started_at, duration_s FROM calls WHERE contact_id=? ORDER BY id DESC LIMIT 20', id),
    messages: all('SELECT direction, body, kind, created_at FROM messages WHERE contact_id=? ORDER BY id DESC LIMIT 20', id),
    appointments: all('SELECT * FROM appointments WHERE contact_id=? ORDER BY start_at DESC LIMIT 10', id),
    quotes: all('SELECT id, token, total, currency, status, paid_at, created_at FROM quotes WHERE contact_id=? ORDER BY id DESC', id),
    memories: getMemories(id, 10),
  };
}
