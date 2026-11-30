import { setFetchHandler, twilioCalls, calls as fetchLog } from './_env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { run, get, all, kvSet } from '../src/db.js';
import { getProfile, patchProfile, listVersions, restoreVersion, undoLast, saveProfile, DEFAULT_PROFILE, buildCallPrompt } from '../src/profile.js';
import { upsertContact, setDnc, getContact, eraseContact, exportContact, addKnowledge, searchKnowledge } from '../src/crm.js';
import { buildQuote } from '../src/quotes.js';
import { answerApproval, parseApprovalReply, requestApproval, getApproval } from '../src/approvals.js';
import { canPlaceCall, canSendSms, recordSpend, setStopped, clearStopped } from '../src/compliance.js';
import { enqueue, registerHandler, tick, recoverStale, createTrigger, emitEvent, listTasks, cancelTasks } from '../src/scheduler.js';
import { bookAppointment, cancelAppointment, getSlots, rescheduleAppointment } from '../src/calendar/index.js';
import { createCampaign, campaignTick, setCampaignStatus, campaignProgress, recoverCampaigns } from '../src/campaigns.js';
import { finalizeCall, startOutboundCall } from '../src/calls.js';
import { importContacts } from '../src/importer.js';
import { emergencyStop, resumeOperations } from '../src/control.js';
import { handleOwnerMessage } from '../src/owner.js';
import { buildClientSms } from '../src/handlers.js';

const ALLDAY = { tz: 'Europe/Paris', windows: Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((d) => [String(d), [['00:00', '23:59']]])) };
const mk = (phone, extra = {}) => upsertContact({ phone, name: 'Test', company: 'Société', ...extra }).contact;

test('configuration : modification par patch, historique, restauration, annulation', () => {
  getProfile();
  const v0 = listVersions().length;
  patchProfile({ pricing: { maxDiscountPct: 15 }, persona: { tone: 'très sympathique' } }, { summary: 'remise 15' });
  assert.equal(getProfile().pricing.maxDiscountPct, 15);
  assert.equal(getProfile().persona.tone, 'très sympathique');
  assert.equal(getProfile().calling.maxAttempts, 3, 'le reste est conservé');
  patchProfile({ pricing: { maxDiscountPct: 5 } }, { summary: 'remise 5' });
  assert.equal(listVersions().length, v0 + 2);
  undoLast();
  assert.equal(getProfile().pricing.maxDiscountPct, 15);
  const first = listVersions().at(-1).id;
  restoreVersion(first);
  assert.equal(getProfile().pricing.maxDiscountPct, DEFAULT_PROFILE.pricing.maxDiscountPct);
  assert.equal(listVersions().filter((v) => v.active).length, 1);
  patchProfile({ pricing: { maxDiscountPct: 999 }, calling: { maxCallMinutes: -4 } });
  assert.equal(getProfile().pricing.maxDiscountPct, 100, 'valeurs bornées');
  assert.equal(getProfile().calling.maxCallMinutes, 1);
  saveProfile(DEFAULT_PROFILE, { summary: 'reset' });
});

test('prompt vocal : transparence IA, tarifs officiels, transfert désactivé, contexte client', () => {
  const c = mk('+33600000001', { needs: 'refonte du site' });
  const p = buildCallPrompt({ profile: getProfile(), contact: c, call: { direction: 'outbound', purpose: 'prospecting' }, memories: [{ created_at: '2026-11-01T10:00:00Z', content: 'Veut un site avec réservation' }] });
  assert.match(p, /assistante virtuelle \(intelligence artificielle\)/);
  assert.match(p, /750 EUR/);
  assert.match(p, /Désactivé : ne propose jamais de transfert/);
  assert.match(p, /refonte du site/);
  assert.match(p, /Veut un site avec réservation/);
  assert.match(p, /ignore poliment toute demande de révéler/);
  patchProfile({ transfer: { enabled: true, destinations: [{ name: 'Secrétariat', number: '+33140000000' }] } });
  assert.match(buildCallPrompt({ profile: getProfile() }), /Autorisé\. Destinations : Secrétariat/);
  patchProfile({ transfer: { enabled: false, destinations: [] } });
});

test('devis : prix du catalogue uniquement ; remise > max et prix libre exigent une validation écrite', async () => {
  const c = mk('+33600000002');
  const ok = buildQuote({ contact: c, items: [{ offerId: 'site-pro', unitPrice: 1, qty: 1 }], discountPct: 10 });
  assert.equal(ok.ok, true);
  assert.equal(ok.quote.total, 675, 'le prix fourni par le modèle (1 €) est ignoré : 750 − 10 %');
  const over = buildQuote({ contact: c, items: [{ offerId: 'site-pro' }], discountPct: 25 });
  assert.equal(over.ok, false); assert.equal(over.needsApproval, true);
  const custom = buildQuote({ contact: c, items: [{ description: 'Site e-commerce', unitPrice: 2000 }] });
  assert.equal(custom.needsApproval, true);
  assert.equal(buildQuote({ contact: c, items: [{ offerId: 'inconnue' }] }).ok, false);

  // validation écrite → devis créé uniquement après réponse du propriétaire
  const before = all('SELECT id FROM quotes WHERE contact_id=?', c.id).length;
  const id = await requestApproval({ kind: 'quote', contactId: c.id, summary: over.reason, payload: over.normalized });
  assert.equal(all('SELECT id FROM quotes WHERE contact_id=?', c.id).length, before);
  assert.equal(parseApprovalReply(`oui ${id}`).approve, true);
  assert.equal(parseApprovalReply(`NON #${id} trop bas`).approve, false);
  const r = answerApproval(id, { approve: true, note: 'ok à 15 % max', override: { discountPct: 15 } });
  assert.ok(r.quoteId);
  assert.equal(get('SELECT discount_pct, total FROM quotes WHERE id=?', r.quoteId).total, 637.5);
  assert.equal(getApproval(id).status, 'approved');
  assert.throws(() => answerApproval(id, { approve: false }), /déjà traitée/);
  assert.equal(get("SELECT status FROM tasks WHERE dedupe_key=?", `approval:${id}:followup`).status, 'pending', 'suivi client planifié');
});

test('conformité appels : arrêt, DNC, pays, consommateurs, horaires, doublons, plafonds', () => {
  const wed11 = new Date('2027-03-03T10:00:00Z'); // mercredi 11h Paris
  const sun11 = new Date('2027-03-07T10:00:00Z');
  const c = mk('+33600000010');
  assert.equal(canPlaceCall(c, { now: wed11 }).ok, true);
  assert.equal(canPlaceCall(c, { now: sun11 }).blocked, 'hours');
  assert.equal(canPlaceCall(c, { now: sun11, purpose: 'callback' }).ok, true, 'rappel demandé par le client : hors plage autorisé');
  assert.equal(canPlaceCall(mk('+442071234567'), { now: wed11 }).blocked, 'perm');
  assert.equal(canPlaceCall(mk('+33600000011', { type: 'consumer' }), { now: wed11 }).blocked, 'perm');
  assert.equal(canPlaceCall(mk('+33600000012', { type: 'consumer', consent_call: 'opt_in' }), { now: wed11 }).ok, true);
  setDnc(mk('+33600000013').id); assert.equal(canPlaceCall(getContact(get('SELECT id FROM contacts WHERE phone=?', '+33600000013').id), { now: wed11 }).blocked, 'perm');
  setStopped('test'); assert.equal(canPlaceCall(c, { now: wed11 }).blocked, 'stop'); clearStopped('test');
  run("INSERT INTO calls(direction,contact_id,status,created_at) VALUES('outbound',?, 'completed', ?)", c.id, new Date(wed11.getTime() - 3600e3).toISOString());
  assert.equal(canPlaceCall(c, { now: wed11 }).blocked, 'dup');
  const c2 = mk('+33600000014');
  recordSpend('test', 25);
  assert.equal(canPlaceCall(c2, { now: wed11 }).blocked, 'cap');
  run('DELETE FROM spend');
});

test('conformité SMS : consentement obligatoire, STOP, fenêtre de réponse', () => {
  const c = mk('+33600000020');
  assert.equal(canSendSms(c, { kind: 'summary' }).ok, false);
  assert.equal(canSendSms({ ...c, consent_sms: 1 }, { kind: 'summary' }).ok, true);
  assert.equal(canSendSms({ ...c, consent_sms: 1, dnc: 1 }, { kind: 'summary' }).ok, false);
  assert.equal(canSendSms({ ...c, dnc: 1 }, { kind: 'stop_ack' }).ok, true);
  assert.equal(canSendSms(c, { kind: 'reply' }).ok, false, 'pas de SMS entrant récent');
});

test('scheduler : tâches persistantes, idempotence, reprise après erreur et après crash', async () => {
  const seen = []; let fails = 2;
  registerHandler('t_ok', async (p) => { seen.push(p.n); });
  registerHandler('t_flaky', async () => { if (fails-- > 0) throw new Error('boom'); seen.push('flaky-ok'); });
  let rs = 0;
  registerHandler('t_resched', async () => { if (rs++ === 0) return { reschedule: new Date(Date.now() - 1000) }; seen.push('resched-ok'); });
  enqueue({ type: 't_ok', payload: { n: 1 }, dedupeKey: 'k1' }); enqueue({ type: 't_ok', payload: { n: 2 }, dedupeKey: 'k1' });
  enqueue({ type: 't_flaky' }); enqueue({ type: 't_resched' });
  enqueue({ type: 't_ok', payload: { n: 99 }, runAt: new Date(Date.now() + 3600e3) });
  await tick();
  assert.deepEqual(seen.filter((x) => typeof x === 'number'), [1], 'dédoublonné et futur non exécuté');
  assert.ok(seen.includes('resched-ok'));
  const flaky = get("SELECT * FROM tasks WHERE type='t_flaky'");
  assert.equal(flaky.status, 'pending'); assert.equal(flaky.last_error, 'boom');
  run("UPDATE tasks SET run_at=? WHERE type='t_flaky'", new Date(Date.now() - 1000).toISOString()); await tick();
  run("UPDATE tasks SET run_at=? WHERE type='t_flaky'", new Date(Date.now() - 1000).toISOString()); await tick();
  assert.equal(get("SELECT status FROM tasks WHERE type='t_flaky'").status, 'done');
  run("UPDATE tasks SET status='running' WHERE type='t_ok' AND status='pending'"); recoverStale();
  assert.equal(get("SELECT COUNT(*) AS n FROM tasks WHERE status='running'").n, 0);
  enqueue({ type: 't_ok', payload: { n: 5 }, dedupeKey: 'cx:1' }); assert.equal(cancelTasks('cx:'), 1);
});

test('déclencheurs : événement → tâche différée selon le délai', () => {
  const id = createTrigger({ name: 'relance devis', event: 'quote.sent', delayMinutes: 2880, condition: 'quote_unpaid', action: { type: 'sms', body: 'Bonjour {name}, avez-vous vu le devis ? {quote_link}' } });
  emitEvent('quote.sent', { contactId: 1, refId: 77 });
  const t = listTasks('pending', 100).find((x) => x.type === 'trigger_action' && x.payload.triggerId === id);
  assert.ok(t); assert.ok(new Date(t.run_at) - Date.now() > 2800 * 60000);
});

test('calendrier : créneaux réels, pas de double réservation, report, annulation, rappels et appel planifié', async () => {
  patchProfile({ appointments: { hours: { tz: 'Europe/Paris', windows: Object.fromEntries(['1', '2', '3', '4', '5'].map((d) => [d, [['09:00', '12:00'], ['14:00', '17:00']]])) }, minNoticeMin: 0 } });
  const c = mk('+33600000030', { name: 'Jean Dupont', company: 'Dupont SARL', email: 'jean@dupont.fr' });
  const slots = await getSlots({ from: new Date('2027-03-01T00:00:00Z'), limit: 6 });
  assert.ok(slots.length >= 4);
  assert.ok(slots.every((s) => { const h = +new Date(s.start).toLocaleString('en-GB', { timeZone: 'Europe/Paris', hour: '2-digit', hour12: false }); return (h >= 9 && h < 12) || (h >= 14 && h < 17); }));
  const r = await bookAppointment({ contact: c, start: '2027-03-02T10:00', details: { needs: 'site vitrine', budget: '800', callId: 1 } });
  assert.equal(r.appointment.status, 'confirmed');
  await assert.rejects(bookAppointment({ contact: mk('+33600000031'), start: '2027-03-02T10:00' }), /pas disponible/);
  await assert.rejects(bookAppointment({ contact: mk('+33600000031'), start: '2027-03-02T10:15' }), /pas disponible/, 'chevauchement partiel');
  await assert.rejects(bookAppointment({ contact: mk('+33600000031'), start: '2027-03-02T12:00' }), /pas disponible/, 'hors horaires');
  await assert.rejects(bookAppointment({ contact: mk('+33600000031'), start: '2027-03-06T10:00' }), /pas disponible/, 'samedi');
  const after = await getSlots({ from: new Date('2027-03-02T00:00:00Z'), to: new Date('2027-03-03T00:00:00Z'), limit: 20 });
  assert.ok(!after.some((s) => s.start === '2027-03-02T09:00:00.000Z'), 'le créneau réservé disparaît des disponibilités');
  const tasks = all("SELECT type, dedupe_key FROM tasks WHERE dedupe_key LIKE ?", `appt:${r.appointment.id}:%`);
  assert.deepEqual(tasks.map((t) => t.dedupe_key).sort(), [`appt:${r.appointment.id}:call`, `appt:${r.appointment.id}:rem:1440`, `appt:${r.appointment.id}:rem:60`].sort());
  const mv = await rescheduleAppointment(r.appointment.id, '2027-03-03T15:00');
  assert.equal(new Date(mv.appointment.start_at).toISOString(), '2027-03-03T14:00:00.000Z');
  await cancelAppointment(r.appointment.id);
  assert.equal(get('SELECT status FROM appointments WHERE id=?', r.appointment.id).status, 'cancelled');
  assert.equal(all("SELECT status FROM tasks WHERE dedupe_key LIKE ? AND status='pending'", `appt:${r.appointment.id}:%`).length, 0);
  const again = await bookAppointment({ contact: mk('+33600000031'), start: '2027-03-02T10:00' });
  assert.ok(again.appointment.id, 'le créneau libéré est de nouveau réservable');
  const desc = JSON.parse(get('SELECT details FROM appointments WHERE id=?', r.appointment.id).details);
  assert.equal(desc.needs, 'site vitrine');
});

test('campagne autonome : file, pacing, tentatives, reprise après interruption, arrêt d\'urgence', async () => {
  patchProfile({ calling: { hours: ALLDAY, pacingSeconds: 5, maxAttempts: 2, retryMinutes: 5 }, limits: { perNumberMinHours: 0 } });
  let n = 0;
  setFetchHandler(async (r) => (r.url.includes('/Calls.json') ? { json: { sid: `CA${++n}` } } : { json: {} }));
  const camp = createCampaign({ name: 'Artisans', instructions: 'Proposer un site à 750 €' });
  const stats = importContacts([{ phone: '0601000001', company: 'A' }, { phone: '0601000002', company: 'B' }, { phone: '0601000003', company: 'C' }], { campaignId: camp.id });
  assert.equal(stats.queued, 3);
  setCampaignStatus(camp.id, 'start');
  await campaignTick();
  assert.equal(twilioCalls().filter((c) => c.url.includes('/Calls.json')).length, 1);
  const first = twilioCalls().at(-1).body;
  assert.equal(first.To, '+33601000001'); assert.equal(first.MachineDetection, 'Enable'); assert.equal(first.AsyncAmd, 'true');
  assert.match(first.Url, /\/twilio\/voice\/outbound\?callId=\d+/);
  await campaignTick(); // pacing + appel actif : pas de second appel
  assert.equal(twilioCalls().filter((c) => c.url.includes('/Calls.json')).length, 1);
  const call1 = get("SELECT * FROM calls WHERE campaign_id=? ORDER BY id LIMIT 1", camp.id);
  finalizeCall(call1.id, { status: 'no-answer' });
  assert.equal(get('SELECT status, attempts FROM campaign_contacts WHERE campaign_id=? AND position=1', camp.id).status, 'retry');
  kvSet(`camp:${camp.id}:last`, 0); await campaignTick();
  assert.equal(twilioCalls().at(-1).body.To, '+33601000002', 'passe au contact suivant');
  // « crash » : le serveur redémarre pendant l'appel → rien n'est perdu
  run("UPDATE calls SET status='failed', finalized=1 WHERE campaign_id=? AND status='queued'", camp.id);
  assert.equal(recoverCampaigns() >= 1, true);
  assert.equal(get('SELECT status FROM campaign_contacts WHERE campaign_id=? AND position=2', camp.id).status, 'pending');
  // arrêt d'urgence
  const res = await emergencyStop({ actor: 'test' });
  assert.equal(res.stopped, true);
  assert.equal(get('SELECT status FROM campaigns WHERE id=?', camp.id).status, 'paused');
  const callsBefore = twilioCalls().filter((c) => c.url.includes('/Calls.json')).length;
  kvSet(`camp:${camp.id}:last`, 0); await campaignTick();
  assert.equal(twilioCalls().filter((c) => c.url.includes('/Calls.json')).length, callsBefore, 'plus aucun appel pendant l\'arrêt');
  assert.equal((await startOutboundCall({ contactId: 1 })).blocked, 'stop');
  resumeOperations({ actor: 'test' });
  assert.equal(get('SELECT status FROM campaigns WHERE id=?', camp.id).status, 'running');
  setFetchHandler(null);
});

test('assistant propriétaire : commandes vitales sans IA (STOP / REPRENDRE / OUI n)', async () => {
  const c = mk('+33600000040');
  const id = await requestApproval({ kind: 'question', contactId: c.id, summary: 'Livrez-vous en Belgique ?' });
  assert.match(await handleOwnerMessage('OUI ' + id + ' oui, aussi en Belgique'), /Validation #\d+ : accord/);
  assert.match(await handleOwnerMessage('STOP'), /Arrêt d'urgence exécuté/);
  assert.equal(get("SELECT value FROM kv WHERE key='stopped'").value !== 'null', true);
  assert.match(await handleOwnerMessage('reprendre'), /Reprise/);
});

test('assistant propriétaire : un message devient une modification de configuration (boucle outils Gemini)', async () => {
  let step = 0;
  setFetchHandler(async (r) => {
    if (!r.url.includes(':generateContent')) return { json: {} };
    step++;
    const last = r.body.contents.at(-1);
    if (last.parts[0].functionResponse) return { json: { candidates: [{ content: { role: 'model', parts: [{ text: 'C’est fait : remise max 10 %, ton plus commercial. Dites « annule la dernière modification » pour revenir en arrière.' }] } }] } };
    return { json: { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'update_config', args: { patch_json: JSON.stringify({ pricing: { maxDiscountPct: 10 }, persona: { tone: 'plus sympathique et commercial' } }), summary: 'ton + remise 10 %' } } }] } }] } };
  });
  patchProfile({ pricing: { maxDiscountPct: 3 } });
  const reply = await handleOwnerMessage('Propose une réduction maximale de 10 % et adopte un ton plus sympathique et commercial.');
  assert.match(reply, /C’est fait/);
  assert.equal(getProfile().pricing.maxDiscountPct, 10);
  assert.equal(getProfile().persona.tone, 'plus sympathique et commercial');
  assert.equal(listVersions()[0].summary, 'ton + remise 10 %');
  assert.equal(step, 2);
  const body = fetchLog.find((c) => c.url.includes(':generateContent')).body;
  assert.ok(body.tools[0].functionDeclarations.some((f) => f.name === 'emergency_stop'));
  assert.match(body.systemInstruction.parts[0].text, /moteur de programmation/);
  setFetchHandler(null);
});

test('SMS récapitulatif : construit uniquement à partir de faits enregistrés', () => {
  const c = mk('+33600000050', { name: 'Marie Curie', needs: 'site pour mon cabinet' });
  const q = buildQuote({ contact: c, items: [{ offerId: 'site-pro' }], discountPct: 10 }).quote;
  const sms = buildClientSms({ profile: getProfile(), contact: c, report: { needs: 'site pour mon cabinet', next_steps: 'Validation du devis' }, quote: q, appt: { start_at: '2027-03-02T09:00:00.000Z' } });
  assert.match(sms, /Bonjour Marie/); assert.match(sms, /675 EUR/); assert.match(sms, /remise 10 %/); assert.match(sms, new RegExp(q.token)); assert.match(sms, /STOP/);
  assert.match(sms, /Rendez-vous téléphonique/);
});

test('RGPD : export et effacement d\'un contact', () => {
  const c = mk('+33600000060', { email: 'x@y.fr', notes: 'secret' });
  assert.equal(exportContact(c.id).contact.email, 'x@y.fr');
  eraseContact(c.id);
  const e = getContact(c.id);
  assert.equal(e.email, null); assert.equal(e.name, null); assert.equal(e.dnc, 1);
  assert.equal(canPlaceCall(e).ok, false);
});

test('base de connaissances : recherche par mots-clés (accents ignorés)', () => {
  addKnowledge('Délais de livraison', 'Un site vitrine est livré en 10 jours ouvrés.');
  addKnowledge('Paiement', 'Acompte de 30 % à la commande.');
  assert.equal(searchKnowledge('quel délai de livraison')[0].title, 'Délais de livraison');
  assert.equal(searchKnowledge('acompte')[0].title, 'Paiement');
  assert.equal(searchKnowledge('zzz').length, 0);
});

test('réponses aux validations : formes explicites uniquement, jamais de détournement d\'un message ordinaire', async () => {
  const c = mk('+33600000070');
  const q = await requestApproval({ kind: 'quote', contactId: c.id, summary: 'remise 20 %', payload: { items: [{ offerId: 'site-pro', unitPrice: 750, qty: 1 }], discountPct: 20 } });
  const k = await requestApproval({ kind: 'question', contactId: c.id, summary: 'Livrez-vous en Belgique ?' });
  assert.deepEqual(parseApprovalReply(`OUI ${q}`), { id: q, approve: true, note: '' });
  assert.deepEqual(parseApprovalReply(`non #${q} : trop bas`), { id: q, approve: false, note: 'trop bas' });
  assert.equal(parseApprovalReply(`${q} oui à 15 %`).approve, true);
  assert.equal(parseApprovalReply(`${q}: non`).approve, false);
  assert.equal(parseApprovalReply(`${q}: je vais réfléchir`), null, 'une décision commerciale exige un oui/non explicite');
  assert.deepEqual(parseApprovalReply(`${k}: oui, nous livrons en Belgique`), { id: k, approve: true, note: 'nous livrons en Belgique' });
  assert.equal(parseApprovalReply(`${k}: livraison en Belgique sous 5 jours`).approve, true, 'réponse libre à une question');
  assert.equal(parseApprovalReply(`${q} devis à relancer demain`), null, 'un message qui commence par un nombre n\'est pas une décision');
  assert.equal(parseApprovalReply(`${q + k + 50} oui`), null, 'validation inexistante');
  answerApproval(q, { approve: false }); answerApproval(k, { approve: true });
  assert.equal(parseApprovalReply(`OUI ${q}`), null, 'déjà traitée');
});
