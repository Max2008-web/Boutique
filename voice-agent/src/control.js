// Contrôle global : arrêt d'urgence (coupe tout) et reprise.
import { all, audit, kvGet, kvSet, run } from './db.js';
import { activeCalls, hangup, sessions } from './calls.js';
import { clearStopped, isStopped, setStopped } from './compliance.js';
import { notifyOwner } from './messaging.js';
import { log, nowIso } from './util.js';

export async function emergencyStop({ actor = 'owner', reason = 'arrêt demandé' } = {}) {
  setStopped(actor, reason);
  // 1) campagnes en cours → pause (mémorisées pour la reprise)
  const running = all("SELECT id FROM campaigns WHERE status IN ('running','scheduled')").map((r) => r.id);
  kvSet('paused_by_stop', running);
  run("UPDATE campaigns SET status='paused', updated_at=? WHERE status IN ('running','scheduled')", nowIso());
  // 2) tous les appels actifs sont raccrochés
  let hung = 0;
  for (const c of activeCalls()) { hung++; sessions.get(c.id)?.close('emergency'); await hangup(c.id, 'emergency stop'); }
  audit(actor, 'emergency.executed', { campaigns: running, hung });
  log.warn(`ARRÊT D'URGENCE par ${actor} : ${hung} appel(s) coupé(s), ${running.length} campagne(s) en pause`);
  return { stopped: true, callsHungUp: hung, campaignsPaused: running.length };
}

export function resumeOperations({ actor = 'owner', resumeCampaigns = true } = {}) {
  clearStopped(actor);
  const ids = kvGet('paused_by_stop', []);
  if (resumeCampaigns && ids.length) run(`UPDATE campaigns SET status='running', updated_at=? WHERE id IN (${ids.map(() => '?').join(',')}) AND status='paused'`, nowIso(), ...ids);
  kvSet('paused_by_stop', []);
  return { stopped: false, campaignsResumed: resumeCampaigns ? ids.length : 0 };
}

export { isStopped, notifyOwner };
