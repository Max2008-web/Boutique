// Conformité et contrôle : arrêt d'urgence, DNC, consentements, horaires, pays autorisés, plafonds de dépense.
import { all, get, kvGet, kvSet, run, audit } from './db.js';
import { config } from './config.js';
import { getProfile, inWindows } from './profile.js';
import { countryCodeOf, formatLocal, nowIso, startOfDayUtc, tzParts, zonedToUtc } from './util.js';

// ---------- Arrêt d'urgence ----------
export const isStopped = () => !!kvGet('stopped', null);
export const stopInfo = () => kvGet('stopped', null);
export function setStopped(actor, reason = '') { kvSet('stopped', { at: nowIso(), by: actor, reason }); audit(actor, 'emergency.stop', { reason }); }
export function clearStopped(actor) { kvSet('stopped', null); audit(actor, 'emergency.resume', {}); }

// ---------- Dépenses ----------
export function recordSpend(kind, amount, ref = '') {
  if (!(amount > 0)) return;
  run('INSERT INTO spend(ts,kind,amount,ref) VALUES(?,?,?,?)', nowIso(), kind, amount, String(ref));
}
export const spentSince = (iso) => get('SELECT COALESCE(SUM(amount),0) AS s FROM spend WHERE ts>=?', iso).s;

function periodStarts(now = new Date()) {
  const tz = getProfile().calling.hours.tz || 'Europe/Paris';
  const day = startOfDayUtc(now, tz);
  const p = tzParts(now, tz);
  const month = zonedToUtc(p.y, p.m, 1, 0, 0, tz);
  return { day: day.toISOString(), month: month.toISOString() };
}
export function spendStatus() {
  const { day, month } = periodStarts();
  const l = getProfile().limits;
  return { today: round(spentSince(day)), month: round(spentSince(month)), dailyCap: l.dailySpendCap, monthlyCap: l.monthlySpendCap };
}
const round = (n) => Math.round(n * 100) / 100;

export const estimateCallCost = (direction, minutes) =>
  minutes * ((direction === 'inbound' ? config.costs.voiceInPerMin : config.costs.voiceOutPerMin) + config.costs.aiPerMin);

function withinBudget(extra) {
  const s = spendStatus();
  if (s.dailyCap > 0 && s.today + extra > s.dailyCap) return `plafond journalier atteint (${s.today} / ${s.dailyCap} €)`;
  if (s.monthlyCap > 0 && s.month + extra > s.monthlyCap) return `plafond mensuel atteint (${s.month} / ${s.monthlyCap} €)`;
  return null;
}

// ---------- Appels sortants ----------
const BYPASS_HOURS = new Set(['appointment', 'callback', 'approval']);
const BYPASS_INTERVAL = new Set(['appointment', 'callback', 'approval']);

export function countryAllowed(e164) {
  const a = config.allowedCountryCodes;
  if (a.includes('*')) return true;
  const cc = countryCodeOf(e164);
  return !!cc && a.includes(cc);
}

/** { ok:boolean, reason?:string, retryAt?:Date } */
export function canPlaceCall(contact, { purpose = 'prospecting', now = new Date() } = {}) {
  const profile = getProfile();
  if (isStopped()) return { ok: false, reason: 'arrêt d’urgence actif', blocked: 'stop' };
  if (!profile.calling.outbound) return { ok: false, reason: 'appels sortants désactivés', blocked: 'config' };
  if (!contact) return { ok: false, reason: 'contact introuvable', blocked: 'perm' };
  if (contact.dnc || contact.consent_call === 'opted_out') return { ok: false, reason: 'contact sur liste de refus (DNC)', blocked: 'perm' };
  if (!countryAllowed(contact.phone)) return { ok: false, reason: `pays non autorisé (${contact.phone})`, blocked: 'perm' };
  if (contact.type === 'consumer' && profile.compliance.requireConsumerOptIn && contact.consent_call !== 'opt_in') {
    return { ok: false, reason: 'particulier sans consentement préalable (démarchage interdit)', blocked: 'perm' };
  }
  if (!BYPASS_HOURS.has(purpose) && !inWindows(profile.calling.hours, now)) return { ok: false, reason: 'hors des horaires d’appel autorisés', blocked: 'hours' };
  const { day } = periodStarts(now);
  const callsToday = get("SELECT COUNT(*) AS n FROM calls WHERE direction='outbound' AND created_at>=?", day).n;
  if (profile.limits.dailyCallCap > 0 && callsToday >= profile.limits.dailyCallCap) return { ok: false, reason: 'plafond d’appels journalier atteint', blocked: 'cap' };
  if (!BYPASS_INTERVAL.has(purpose) && profile.limits.perNumberMinHours > 0) {
    const since = new Date(now.getTime() - profile.limits.perNumberMinHours * 3600e3).toISOString();
    const recent = get("SELECT id FROM calls WHERE direction='outbound' AND contact_id=? AND created_at>=? AND status NOT IN ('failed','canceled')", contact.id, since);
    if (recent) return { ok: false, reason: 'déjà appelé récemment (anti-doublon)', blocked: 'dup' };
  }
  const active = get("SELECT id FROM calls WHERE contact_id=? AND status IN ('queued','ringing','in-progress')", contact.id);
  if (active) return { ok: false, reason: 'appel déjà en cours avec ce contact', blocked: 'dup' };
  const budget = withinBudget(estimateCallCost('outbound', Math.min(profile.calling.maxCallMinutes, 3)));
  if (budget) return { ok: false, reason: budget, blocked: 'cap' };
  return { ok: true };
}

export function nextWindowStart(now = new Date()) {
  const hours = getProfile().calling.hours;
  for (let i = 0; i < 8 * 24 * 4; i++) {
    const t = new Date(now.getTime() + i * 15 * 60000);
    if (inWindows(hours, t)) return t;
  }
  return new Date(now.getTime() + 3600e3);
}

// ---------- SMS ----------
const FREE_KINDS = new Set(['owner', 'stop_ack', 'reply', 'approval_answer']);
export function canSendSms(contact, { kind = 'summary' } = {}) {
  if (kind === 'owner') return { ok: true };
  if (kind === 'stop_ack') return { ok: true };
  if (isStopped()) return { ok: false, reason: 'arrêt d’urgence actif' };
  if (!contact) return { ok: false, reason: 'contact introuvable' };
  if (contact.dnc) return { ok: false, reason: 'contact sur liste de refus' };
  if (!FREE_KINDS.has(kind) && !contact.consent_sms) return { ok: false, reason: 'pas de consentement SMS' };
  if (kind === 'reply') {
    const last = get("SELECT created_at FROM messages WHERE direction='in' AND contact_id=? ORDER BY id DESC LIMIT 1", contact.id);
    if (!last || Date.now() - new Date(last.created_at).getTime() > 24 * 3600e3) return { ok: false, reason: 'fenêtre de réponse SMS expirée' };
  }
  const budget = withinBudget(config.costs.smsPerMessage);
  if (budget) return { ok: false, reason: budget };
  if (['followup', 'reminder_marketing'].includes(kind) && !inWindows(getProfile().calling.hours)) return { ok: false, reason: 'hors horaires' };
  return { ok: true };
}

export const STOP_WORDS = ['stop', 'arret', 'arrêt', 'stop sms', 'desinscrire', 'désinscrire', 'unsubscribe', 'cancel', 'quit', 'non merci stop'];
export const isStopMessage = (t) => STOP_WORDS.includes(String(t).trim().toLowerCase());

export function complianceReport() {
  return {
    stopped: stopInfo(), spend: spendStatus(), allowedCountries: config.allowedCountryCodes,
    callingHours: getProfile().calling.hours, now: formatLocal(new Date(), getProfile().calling.hours.tz),
    dncCount: get('SELECT COUNT(*) AS n FROM contacts WHERE dnc=1').n,
  };
}
void all;
