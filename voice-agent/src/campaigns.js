// Campagnes d'appels autonomes : file d'attente persistante, reprise, relances, anti-doublons, plafonds.
import { all, audit, get, kvGet, kvSet, run } from './db.js';
import { activeCalls, onCallFinalized, startOutboundCall } from './calls.js';
import { isStopped, nextWindowStart } from './compliance.js';
import { getProfile, inWindows } from './profile.js';
import { notifyOwner } from './messaging.js';
import { addMinutes, log, nowIso, parseJson } from './util.js';

export const getCampaign = (id) => {
  const c = get('SELECT * FROM campaigns WHERE id=?', id);
  return c ? { ...c, settings: parseJson(c.settings, {}) } : null;
};
export const listCampaigns = () => all('SELECT id FROM campaigns ORDER BY id DESC').map((r) => ({ ...getCampaign(r.id), progress: campaignProgress(r.id) }));

export function createCampaign({ name, instructions = '', settings = {} }) {
  const r = run('INSERT INTO campaigns(name,status,instructions,settings,created_at,updated_at) VALUES(?,?,?,?,?,?)',
    name || `Campagne ${new Date().toISOString().slice(0, 10)}`, 'draft', instructions, JSON.stringify(settings), nowIso(), nowIso());
  const id = Number(r.lastInsertRowid);
  audit('owner', 'campaign.create', { id, name });
  return getCampaign(id);
}

export function updateCampaign(id, { name, instructions, settings }) {
  const c = getCampaign(id);
  if (!c) throw new Error(`Campagne ${id} introuvable`);
  run('UPDATE campaigns SET name=?, instructions=?, settings=?, updated_at=? WHERE id=?',
    name ?? c.name, instructions ?? c.instructions, JSON.stringify({ ...c.settings, ...(settings || {}) }), nowIso(), id);
  audit('owner', 'campaign.update', { id });
  return getCampaign(id);
}

export function setCampaignStatus(id, action, { startAt } = {}) {
  const c = getCampaign(id);
  if (!c) throw new Error(`Campagne ${id} introuvable`);
  let status;
  if (action === 'start' || action === 'resume') {
    status = startAt && new Date(startAt) > new Date() ? 'scheduled' : 'running';
    if (status === 'scheduled') run('UPDATE campaigns SET start_at=? WHERE id=?', new Date(startAt).toISOString(), id);
  } else if (action === 'pause') status = 'paused';
  else if (action === 'stop') status = 'stopped';
  else throw new Error(`Action inconnue : ${action}`);
  run('UPDATE campaigns SET status=?, updated_at=? WHERE id=?', status, nowIso(), id);
  audit('owner', `campaign.${action}`, { id });
  return getCampaign(id);
}

export function campaignProgress(id) {
  const rows = all('SELECT status, COUNT(*) AS n FROM campaign_contacts WHERE campaign_id=? GROUP BY status', id);
  const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
  const total = rows.reduce((s, r) => s + r.n, 0);
  const outcomes = Object.fromEntries(all("SELECT outcome, COUNT(*) AS n FROM calls WHERE campaign_id=? AND outcome IS NOT NULL GROUP BY outcome", id).map((r) => [r.outcome, r.n]));
  return { total, pending: (by.pending || 0) + (by.retry || 0), calling: by.calling || 0, done: by.done || 0, skipped: by.skipped || 0, outcomes };
}

/** Ajoute à une campagne des contacts déjà présents dans le CRM (relances de prospects intéressés, etc.). */
export function addCrmContacts(campaignId, { status, ids, minDaysSinceContact = 0 } = {}) {
  const w = ['dnc=0']; const p = [];
  if (status) { w.push('status=?'); p.push(status); }
  if (ids?.length) { w.push(`id IN (${ids.map(() => '?').join(',')})`); p.push(...ids); }
  if (minDaysSinceContact) { w.push('(last_contacted_at IS NULL OR last_contacted_at<?)'); p.push(new Date(Date.now() - minDaysSinceContact * 86400e3).toISOString()); }
  const rows = all(`SELECT id FROM contacts WHERE ${w.join(' AND ')}`, ...p);
  let pos = get('SELECT COALESCE(MAX(position),0) AS p FROM campaign_contacts WHERE campaign_id=?', campaignId).p;
  let queued = 0;
  for (const r of rows) queued += run('INSERT OR IGNORE INTO campaign_contacts(campaign_id,contact_id,position,status,updated_at) VALUES(?,?,?,?,?)', campaignId, r.id, ++pos, 'pending', nowIso()).changes;
  return { matched: rows.length, queued };
}

// ---------- Moteur ----------
let ticking = false;

export async function campaignTick() {
  if (ticking) return;
  ticking = true;
  try {
    run("UPDATE campaigns SET status='running', updated_at=? WHERE status='scheduled' AND start_at<=?", nowIso(), nowIso());
    if (isStopped()) return;
    const profile = getProfile();
    for (const camp of all("SELECT id FROM campaigns WHERE status='running' ORDER BY id")) {
      const c = getCampaign(camp.id);
      if (activeCalls().length >= profile.calling.maxConcurrent) return;
      if (!inWindows(profile.calling.hours)) return; // en dehors des horaires : on dort, la file reste intacte
      const pacing = (c.settings.pacingSeconds ?? profile.calling.pacingSeconds) * 1000;
      if (Date.now() - (kvGet(`camp:${c.id}:last`, 0) || 0) < pacing) continue;
      const next = get(`SELECT * FROM campaign_contacts WHERE campaign_id=? AND status IN ('pending','retry') AND (next_attempt_at IS NULL OR next_attempt_at<=?) ORDER BY position LIMIT 1`, c.id, nowIso());
      if (!next) {
        const open = get("SELECT COUNT(*) AS n FROM campaign_contacts WHERE campaign_id=? AND status IN ('pending','retry','calling')", c.id).n;
        if (!open) await completeCampaign(c);
        continue;
      }
      run("UPDATE campaign_contacts SET status='calling', attempts=attempts+1, updated_at=? WHERE id=?", nowIso(), next.id);
      kvSet(`camp:${c.id}:last`, Date.now());
      const res = await startOutboundCall({ contactId: next.contact_id, campaignId: c.id, purpose: 'prospecting' });
      if (res.ok) { run('UPDATE campaign_contacts SET last_call_id=? WHERE id=?', res.callId, next.id); continue; }
      handleBlocked(c, next, res);
      if (res.blocked === 'cap' || res.blocked === 'stop') return;
    }
  } catch (e) { log.error('campaignTick', e); }
  finally { ticking = false; }
}

function handleBlocked(c, cc, res) {
  const revert = (status, extra = {}) => run('UPDATE campaign_contacts SET status=?, attempts=MAX(attempts-1,0), next_attempt_at=?, last_outcome=?, updated_at=? WHERE id=?',
    status, extra.next || null, res.reason, nowIso(), cc.id);
  switch (res.blocked) {
    case 'perm': run("UPDATE campaign_contacts SET status='skipped', last_outcome=?, updated_at=? WHERE id=?", res.reason, nowIso(), cc.id); break;
    case 'dup': revert('retry', { next: addMinutes(new Date(), getProfile().limits.perNumberMinHours * 60).toISOString() }); break;
    case 'twilio': {
      const p = getProfile().calling;
      if (cc.attempts >= (c.settings.maxAttempts ?? p.maxAttempts)) run("UPDATE campaign_contacts SET status='done', last_outcome=?, updated_at=? WHERE id=?", res.reason, nowIso(), cc.id);
      else run("UPDATE campaign_contacts SET status='retry', next_attempt_at=?, last_outcome=?, updated_at=? WHERE id=?", addMinutes(new Date(), 30).toISOString(), res.reason, nowIso(), cc.id);
      break;
    }
    case 'cap':
      revert('pending');
      setCampaignStatus(c.id, 'pause');
      notifyOwner(`⏸️ Campagne « ${c.name} » mise en pause : ${res.reason}. Écrivez « reprends la campagne ${c.id} » après avoir relevé le plafond.`).catch(() => {});
      break;
    default: revert('pending'); // hours, stop, busy, config : on réessaiera au prochain tick
  }
}

async function completeCampaign(c) {
  run("UPDATE campaigns SET status='completed', updated_at=? WHERE id=?", nowIso(), c.id);
  const p = campaignProgress(c.id);
  const o = p.outcomes;
  audit('system', 'campaign.completed', { id: c.id });
  await notifyOwner(`✅ Campagne « ${c.name} » terminée : ${p.total} contacts, ${p.done} traités, ${p.skipped} ignorés. Appels : ${Object.entries(o).map(([k, v]) => `${k} ${v}`).join(', ') || 'aucun'}.`);
}

const RETRYABLE = new Set(['no_answer', 'no-answer', 'busy', 'failed', 'voicemail', 'canceled', 'interrupted', 'stopped']);

onCallFinalized((call) => {
  if (!call.campaign_id) return;
  const cc = get('SELECT * FROM campaign_contacts WHERE campaign_id=? AND contact_id=?', call.campaign_id, call.contact_id);
  if (!cc) return;
  const c = getCampaign(call.campaign_id);
  const p = getProfile().calling;
  const max = c?.settings?.maxAttempts ?? p.maxAttempts;
  const retryMin = c?.settings?.retryMinutes ?? p.retryMinutes;
  if (RETRYABLE.has(call.outcome) && cc.attempts < max) {
    let at = addMinutes(new Date(), retryMin);
    if (!inWindows(p.hours, at)) at = nextWindowStart(at);
    run("UPDATE campaign_contacts SET status='retry', next_attempt_at=?, last_outcome=?, last_call_id=?, updated_at=? WHERE id=?", at.toISOString(), call.outcome, call.id, nowIso(), cc.id);
  } else {
    run("UPDATE campaign_contacts SET status='done', last_outcome=?, last_call_id=?, updated_at=? WHERE id=?", call.outcome, call.id, nowIso(), cc.id);
  }
});

/** Reprise après arrêt du serveur : rien n'est perdu, les contacts « en cours » sans appel actif repartent en file. */
export function recoverCampaigns() {
  const n = run(`UPDATE campaign_contacts SET status='pending', attempts=MAX(attempts-1,0), updated_at=? WHERE status='calling'
    AND NOT EXISTS (SELECT 1 FROM calls c WHERE c.id=campaign_contacts.last_call_id AND c.finalized=0)`, nowIso()).changes;
  if (n) log.info(`${n} contact(s) de campagne remis en file`);
  return n;
}

let timer = null;
export const startCampaignEngine = (ms = 5000) => { recoverCampaigns(); timer = setInterval(campaignTick, ms); timer.unref?.(); };
export const stopCampaignEngine = () => clearInterval(timer);
