// Moteur de tâches autonomes persistant (file en SQLite) + déclencheurs automatiques.
import { all, audit, get, run, tx } from './db.js';
import { addMinutes, log, nowIso, parseJson } from './util.js';

const handlers = new Map();
export const registerHandler = (type, fn) => handlers.set(type, fn);

/** Ajoute une tâche. `dedupeKey` rend l'opération idempotente (pas de doublon). */
export function enqueue({ type, payload = {}, runAt = new Date(), dedupeKey = null, maxAttempts = 5 }) {
  const at = (runAt instanceof Date ? runAt : new Date(runAt)).toISOString();
  try {
    const r = run('INSERT INTO tasks(type,payload,run_at,dedupe_key,max_attempts,created_at) VALUES(?,?,?,?,?,?)',
      type, JSON.stringify(payload), at, dedupeKey, maxAttempts, nowIso());
    return Number(r.lastInsertRowid);
  } catch (e) {
    if (String(e.message).includes('UNIQUE') && dedupeKey) {
      // Une tâche terminée avec la même clé peut être relancée plus tard : on la réarme si elle n'est plus active.
      const t = get('SELECT id,status FROM tasks WHERE dedupe_key=?', dedupeKey);
      if (t && ['done', 'failed', 'cancelled'].includes(t.status)) {
        run("UPDATE tasks SET status='pending', run_at=?, attempts=0, payload=?, last_error=NULL WHERE id=?", at, JSON.stringify(payload), t.id);
      }
      return t?.id ?? null;
    }
    throw e;
  }
}

export const cancelTasks = (prefix) =>
  run("UPDATE tasks SET status='cancelled' WHERE dedupe_key LIKE ? AND status='pending'", `${prefix}%`).changes;

export const listTasks = (status, limit = 50) =>
  all(`SELECT * FROM tasks ${status ? 'WHERE status=?' : ''} ORDER BY run_at DESC LIMIT ?`, ...(status ? [status, limit] : [limit]))
    .map((t) => ({ ...t, payload: parseJson(t.payload, {}) }));

function claim() {
  return tx(() => {
    const t = get("SELECT * FROM tasks WHERE status='pending' AND run_at<=? ORDER BY run_at LIMIT 1", nowIso());
    if (!t) return null;
    run("UPDATE tasks SET status='running', started_at=?, attempts=attempts+1 WHERE id=?", nowIso(), t.id);
    return { ...t, attempts: t.attempts + 1, payload: parseJson(t.payload, {}) };
  });
}

async function execute(t) {
  const h = handlers.get(t.type);
  try {
    if (!h) throw new Error(`Pas de gestionnaire pour la tâche ${t.type}`);
    const res = await h(t.payload, t);
    if (res?.reschedule) {
      run("UPDATE tasks SET status='pending', run_at=?, attempts=attempts-1 WHERE id=?", new Date(res.reschedule).toISOString(), t.id);
      return;
    }
    run("UPDATE tasks SET status='done', finished_at=?, last_error=NULL WHERE id=?", nowIso(), t.id);
  } catch (e) {
    log.warn(`Tâche ${t.id} (${t.type}) échec ${t.attempts}/${t.max_attempts}:`, e.message);
    if (t.attempts >= t.max_attempts) {
      run("UPDATE tasks SET status='failed', finished_at=?, last_error=? WHERE id=?", nowIso(), e.message, t.id);
      audit('system', 'task.failed', { id: t.id, type: t.type, error: e.message });
    } else {
      const backoff = Math.min(60, 2 ** t.attempts);
      run("UPDATE tasks SET status='pending', run_at=?, last_error=? WHERE id=?", addMinutes(new Date(), backoff).toISOString(), e.message, t.id);
    }
  }
}

let timer = null; let busy = false;
export async function tick() {
  if (busy) return;
  busy = true;
  try {
    for (let i = 0; i < 10; i++) {
      const t = claim();
      if (!t) break;
      await execute(t);
    }
  } finally { busy = false; }
}

/** Récupération après crash : tâches restées « running » → de nouveau en attente. */
export function recoverStale() {
  const n = run("UPDATE tasks SET status='pending' WHERE status='running'").changes;
  if (n) log.info(`${n} tâche(s) interrompue(s) reprise(s)`);
}

export function startScheduler(intervalMs = 3000) {
  recoverStale();
  timer = setInterval(() => tick().catch((e) => log.error('scheduler', e)), intervalMs);
  timer.unref?.();
}
export const stopScheduler = () => { if (timer) clearInterval(timer); timer = null; };

// ---------- Déclencheurs ----------
/**
 * Événements émis : call.completed, appointment.booked, quote.sent, payment.paid, sms.received, contact.interested…
 * Un déclencheur = {event, delay_minutes, condition, action:{type:'sms'|'call'|'notify', body|instructions}}
 */
const listeners = [];
export const onEvent = (fn) => listeners.push(fn);

export function emitEvent(event, payload = {}) {
  for (const l of listeners) { try { l(event, payload); } catch (e) { log.warn('listener événement', e.message); } }
  const rows = all('SELECT * FROM triggers WHERE enabled=1 AND event=?', event);
  for (const tr of rows) {
    enqueue({
      type: 'trigger_action',
      payload: { triggerId: tr.id, event, ...payload },
      runAt: addMinutes(new Date(), tr.delay_minutes || 0),
      dedupeKey: `trg:${tr.id}:${event}:${payload.contactId || ''}:${payload.refId || payload.callId || ''}`,
    });
  }
}

export function createTrigger({ name, event, delayMinutes = 0, condition = 'always', action }) {
  const r = run('INSERT INTO triggers(name,event,delay_minutes,condition,action,created_at) VALUES(?,?,?,?,?,?)',
    name || `${event}`, event, Math.max(0, Math.round(delayMinutes)), condition, JSON.stringify(action || {}), nowIso());
  return Number(r.lastInsertRowid);
}
export const listTriggers = () => all('SELECT * FROM triggers ORDER BY id').map((t) => ({ ...t, action: parseJson(t.action, {}) }));
export const deleteTrigger = (id) => run('DELETE FROM triggers WHERE id=?', id);
export const setTriggerEnabled = (id, on) => run('UPDATE triggers SET enabled=? WHERE id=?', on ? 1 : 0, id);
