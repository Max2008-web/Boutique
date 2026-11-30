// Assistant propriétaire : transforme des messages en langage naturel en objectifs, règles, campagnes, tâches et actions.
// Canaux : SMS depuis le numéro du propriétaire, ou chat du tableau de bord. Chaque changement est versionné et réversible.
import { all, audit, get, kvGet, kvSet, run } from './db.js';
import { config } from './config.js';
import { answerApproval, pendingApprovals, parseApprovalReply } from './approvals.js';
import { getSlots } from './calendar/index.js';
import { startOutboundCall } from './calls.js';
import { addCrmContacts, campaignProgress, createCampaign, getCampaign, listCampaigns, setCampaignStatus, updateCampaign } from './campaigns.js';
import { complianceReport, isStopped, spendStatus } from './compliance.js';
import { emergencyStop, resumeOperations } from './control.js';
import { addKnowledge, deleteKnowledge, getContact, listContacts, listKnowledge, setDnc, upsertContact, contactTimeline, findContactByPhone } from './crm.js';
import { importContacts, loadSheetContacts, parseFreeText } from './importer.js';
import { runToolLoop } from './llm.js';
import { sendContactSms } from './messaging.js';
import { markQuotePaid } from './payments.js';
import { DEFAULT_PROFILE, getProfile, listVersions, normalizeProfile, patchProfile, restoreVersion, saveProfile, undoLast } from './profile.js';
import { createTrigger, deleteTrigger, listTasks, listTriggers } from './scheduler.js';
import { deepMerge, formatLocal, log, normalizePhone, parseJson, parseWhen, truncate } from './util.js';

const tz = () => getProfile().appointments.hours.tz;
const S = (description) => ({ type: 'string', description });
const N = (description) => ({ type: 'number', description });
const B = (description) => ({ type: 'boolean', description });
const O = (properties = {}, required = []) => ({ type: 'object', properties, required });

function when(v) {
  const d = parseWhen(v, tz());
  if (!d || isNaN(d)) throw new Error(`Date invalide : ${v}`);
  return d;
}

const parseObj = (s, what) => {
  try { const o = JSON.parse(s); if (o && typeof o === 'object') return o; } catch {}
  throw new Error(`${what} : JSON invalide`);
};

function lastCampaignId() { return get("SELECT id FROM campaigns WHERE status IN ('running','paused','scheduled','draft') ORDER BY id DESC LIMIT 1")?.id; }

export function statusSnapshot() {
  const sp = spendStatus();
  return {
    arret_urgence: isStopped(),
    maintenant: formatLocal(new Date(), tz()),
    appels_en_cours: get("SELECT COUNT(*) AS n FROM calls WHERE status IN ('queued','ringing','in-progress')").n,
    campagnes: all("SELECT id,name,status FROM campaigns WHERE status IN ('running','paused','scheduled') ORDER BY id DESC LIMIT 5").map((c) => ({ ...c, ...campaignProgress(c.id) })),
    validations_en_attente: pendingApprovals().map((a) => ({ id: a.id, resume: a.summary })),
    depenses: sp,
    contacts: get('SELECT COUNT(*) AS n FROM contacts').n,
    taches_en_attente: get("SELECT COUNT(*) AS n FROM tasks WHERE status='pending'").n,
  };
}

function stats(period) {
  const since = period === 'all' ? '1970-01-01' : new Date(Date.now() - (period === 'week' ? 7 : 1) * 86400e3).toISOString();
  const q = (sql, ...p) => get(sql, ...p).n;
  return {
    periode: period,
    appels: q('SELECT COUNT(*) AS n FROM calls WHERE created_at>=?', since),
    appels_decroches: q("SELECT COUNT(*) AS n FROM calls WHERE created_at>=? AND duration_s>=10 AND COALESCE(answered_by,'') NOT LIKE 'machine%'", since),
    interesses: q("SELECT COUNT(*) AS n FROM calls WHERE created_at>=? AND outcome IN ('interested','callback','appointment_booked','sale')", since),
    rendez_vous: q('SELECT COUNT(*) AS n FROM appointments WHERE created_at>=?', since),
    devis: q('SELECT COUNT(*) AS n FROM quotes WHERE created_at>=?', since),
    ventes_payees: q("SELECT COUNT(*) AS n FROM quotes WHERE paid_at>=?", since),
    chiffre_affaires: get("SELECT COALESCE(SUM(total),0) AS n FROM quotes WHERE paid_at>=?", since).n,
    sms_envoyes: q("SELECT COUNT(*) AS n FROM messages WHERE direction='out' AND created_at>=?", since),
  };
}

export function ownerTools() {
  return [
    { name: 'get_status', description: 'État actuel : arrêt d’urgence, appels en cours, campagnes, validations en attente, dépenses.', parameters: O(), handler: async () => statusSnapshot() },
    { name: 'get_config', description: 'Lit la configuration actuelle de l’agent (profil complet ou une section).', parameters: O({ section: S('business, persona, offers, pricing, goals, rules, sales, transfer, escalation, sms, calling, appointments, limits, compliance, followups') }),
      handler: async ({ section }) => (section ? { [section]: getProfile()[section] } : getProfile()) },
    {
      name: 'update_config',
      description: 'Modifie la configuration de l’agent (objectifs, règles, offres, tarifs, ton, horaires, transfert, plafonds, SMS…) par fusion JSON (merge-patch : objets fusionnés, tableaux REMPLACÉS en entier, null supprime une clé). Persistant, immédiat, réversible. Pour changer complètement d’activité, utilise base="activity_reset". Les listes goals/rules/offers doivent être renvoyées EN ENTIER si on les modifie.',
      parameters: O({
        patch_json: S('Objet JSON (chaîne) à fusionner dans le profil, ex. {"pricing":{"maxDiscountPct":10},"offers":[{"id":"site","name":"Site internet","price":750}]}'),
        summary: S('Résumé court du changement, pour l’historique'),
        base: S('current (défaut) | activity_reset : repart des valeurs par défaut en conservant limites, horaires d’appel, conformité et transfert'),
        clear_knowledge: B('Vider la base de connaissances (changement d’activité)'),
      }, ['patch_json', 'summary']),
      handler: async ({ patch_json, summary, base, clear_knowledge }) => {
        const patch = parseObj(patch_json, 'patch');
        let r;
        if (base === 'activity_reset') {
          const cur = getProfile();
          const keep = { limits: cur.limits, compliance: cur.compliance, transfer: cur.transfer, calling: cur.calling, escalation: cur.escalation };
          r = saveProfile(deepMerge(deepMerge(JSON.parse(JSON.stringify(DEFAULT_PROFILE)), keep), patch), { author: 'owner', summary });
          if (clear_knowledge) run('DELETE FROM knowledge');
        } else r = patchProfile(patch, { author: 'owner', summary });
        return { ok: true, version: r.id, message: 'Appliqué immédiatement aux prochains appels et SMS.' };
      },
    },
    { name: 'config_history', description: 'Historique des modifications de configuration.', parameters: O({ limit: N('Nombre de versions') }), handler: async ({ limit }) => listVersions(limit || 15) },
    { name: 'restore_config', description: 'Restaure une ancienne version de la configuration.', parameters: O({ version_id: N('Identifiant de version') }, ['version_id']),
      handler: async ({ version_id }) => { const r = restoreVersion(version_id, { author: 'owner' }); return { ok: true, nouvelle_version: r.id }; } },
    { name: 'undo_last_change', description: 'Annule la dernière modification de configuration.', parameters: O(), handler: async () => { const r = undoLast({ author: 'owner' }); return { ok: true, nouvelle_version: r.id }; } },
    { name: 'emergency_stop', description: 'ARRÊT D’URGENCE : raccroche tous les appels, met toutes les campagnes en pause, bloque tout appel/SMS sortant jusqu’à reprise.', parameters: O({ reason: S('Motif') }), handler: async ({ reason }) => emergencyStop({ actor: 'owner', reason: reason || 'demande du propriétaire' }) },
    { name: 'resume_operations', description: 'Lève l’arrêt d’urgence et reprend les campagnes mises en pause par celui-ci.', parameters: O({ resume_campaigns: B('Reprendre les campagnes (défaut oui)') }), handler: async ({ resume_campaigns }) => resumeOperations({ actor: 'owner', resumeCampaigns: resume_campaigns !== false }) },
    { name: 'add_knowledge', description: 'Ajoute une information à la base de connaissances de l’agent (services, tarifs détaillés, FAQ, politique…).', parameters: O({ title: S('Titre'), content: S('Contenu') }, ['title', 'content']),
      handler: async ({ title, content }) => ({ id: addKnowledge(title, content) }) },
    { name: 'list_knowledge', description: 'Liste la base de connaissances.', parameters: O(), handler: async () => listKnowledge().map((k) => ({ id: k.id, title: k.title, content: truncate(k.content, 200) })) },
    { name: 'delete_knowledge', description: 'Supprime une entrée de la base de connaissances.', parameters: O({ id: N('Identifiant') }, ['id']), handler: async ({ id }) => { deleteKnowledge(id); return { ok: true }; } },
    {
      name: 'create_campaign',
      description: 'Crée une campagne d’appels, y importe des contacts (liste collée dans le message, contacts structurés, Google Sheets, dernier fichier envoyé, ou prospects du CRM par statut) et la démarre. Pour « Rappelle les prospects intéressés demain » : from_crm_status="interested", start_at=demain.',
      parameters: O({
        name: S('Nom'), instructions: S('Consignes spécifiques de la campagne (offre à présenter, ton, objectif, arguments, ce qu’il faut éviter)'),
        contacts_text: S('Liste de contacts collée telle quelle (une ligne par contact avec numéro)'),
        contacts: { type: 'array', description: 'Contacts structurés', items: O({ name: S(''), company: S(''), phone: S(''), email: S(''), sector: S(''), city: S(''), notes: S('') }) },
        sheet_url: S('URL Google Sheets'), use_last_upload: B('Utiliser le dernier fichier CSV/Excel envoyé via le tableau de bord'),
        from_crm_status: S('Statut CRM à rappeler : new, contacted, interested, appointment, quote_sent, not_interested…'),
        contact_type: S('business (défaut) ou consumer'),
        start: S('now (défaut) | draft'), start_at: S('Début programmé, date ISO locale, ex. 2026-12-04T10:00'),
        max_attempts: N('Tentatives max par contact'), retry_minutes: N('Délai entre tentatives'), pacing_seconds: N('Pause entre deux appels'),
      }, ['instructions']),
      handler: async (a) => {
        const camp = createCampaign({ name: a.name, instructions: a.instructions, settings: { ...(a.max_attempts && { maxAttempts: a.max_attempts }), ...(a.retry_minutes && { retryMinutes: a.retry_minutes }), ...(a.pacing_seconds && { pacingSeconds: a.pacing_seconds }) } });
        const result = { campaign_id: camp.id, imports: [] };
        const type = a.contact_type === 'consumer' ? 'consumer' : 'business';
        if (a.contacts_text) result.imports.push({ source: 'texte', ...importContacts(parseFreeText(a.contacts_text), { campaignId: camp.id, source: 'message', type }) });
        if (a.contacts?.length) result.imports.push({ source: 'structuré', ...importContacts(a.contacts, { campaignId: camp.id, source: 'message', type }) });
        if (a.sheet_url) result.imports.push({ source: 'google_sheets', ...importContacts(await loadSheetContacts(a.sheet_url), { campaignId: camp.id, source: 'sheet', type }) });
        if (a.use_last_upload) { const up = kvGet('last_upload', null); if (!up) throw new Error('Aucun fichier envoyé récemment'); result.imports.push({ source: up.name, ...importContacts(up.contacts, { campaignId: camp.id, source: 'upload', type }) }); }
        if (a.from_crm_status) result.imports.push({ source: `CRM:${a.from_crm_status}`, ...addCrmContacts(camp.id, { status: a.from_crm_status }) });
        const queued = campaignProgress(camp.id).total;
        if (!queued) { return { ...result, warning: 'Aucun contact valide dans la campagne : elle reste en brouillon.' }; }
        if (a.start !== 'draft') {
          const c = setCampaignStatus(camp.id, 'start', { startAt: a.start_at ? when(a.start_at) : undefined });
          result.status = c.status; result.start_at = c.start_at;
        } else result.status = 'draft';
        result.contacts_in_queue = queued;
        result.note = `Appels uniquement dans les horaires autorisés (${getProfile().calling.hours.tz}), numéros sur liste de refus exclus.`;
        return result;
      },
    },
    {
      name: 'campaign_action', description: 'Démarre, suspend, reprend ou arrête une campagne (sans id : la campagne active la plus récente ; id="all" : toutes).',
      parameters: O({ action: S('start | pause | resume | stop'), campaign_id: S('Identifiant ou "all"'), start_at: S('Début programmé (optionnel)') }, ['action']),
      handler: async ({ action, campaign_id, start_at }) => {
        const ids = campaign_id === 'all' ? all("SELECT id FROM campaigns WHERE status IN ('running','paused','scheduled','draft')").map((r) => r.id) : [campaign_id ? +campaign_id : lastCampaignId()];
        if (!ids[0]) throw new Error('Aucune campagne concernée');
        return ids.map((id) => { const c = setCampaignStatus(id, action, { startAt: start_at ? when(start_at) : undefined }); return { id, status: c.status, ...campaignProgress(id) }; });
      },
    },
    { name: 'update_campaign', description: 'Modifie une campagne (nom, consignes, réglages) sans l’interrompre.', parameters: O({ campaign_id: N('Identifiant'), name: S(''), instructions: S('Nouvelles consignes complètes'), max_attempts: N(''), retry_minutes: N(''), pacing_seconds: N('') }),
      handler: async (a) => { const id = a.campaign_id || lastCampaignId(); const c = updateCampaign(id, { name: a.name, instructions: a.instructions, settings: { ...(a.max_attempts && { maxAttempts: a.max_attempts }), ...(a.retry_minutes && { retryMinutes: a.retry_minutes }), ...(a.pacing_seconds && { pacingSeconds: a.pacing_seconds }) } }); return { id, name: c.name, status: c.status }; } },
    { name: 'list_campaigns', description: 'Liste les campagnes avec leur avancement.', parameters: O(), handler: async () => listCampaigns().slice(0, 10).map((c) => ({ id: c.id, name: c.name, status: c.status, start_at: c.start_at, ...c.progress })) },
    { name: 'campaign_report', description: 'Rapport détaillé d’une campagne (résultats par contact).', parameters: O({ campaign_id: N('Identifiant') }),
      handler: async ({ campaign_id }) => { const id = campaign_id || lastCampaignId(); return { campagne: getCampaign(id)?.name, ...campaignProgress(id), contacts: all('SELECT c.name, c.company, c.phone, cc.status, cc.attempts, cc.last_outcome FROM campaign_contacts cc JOIN contacts c ON c.id=cc.contact_id WHERE cc.campaign_id=? ORDER BY cc.position LIMIT 40', id) }; } },
    { name: 'import_contacts', description: 'Importe des contacts dans le CRM sans les appeler (liste collée, Google Sheets ou dernier fichier envoyé).', parameters: O({ contacts_text: S(''), sheet_url: S(''), use_last_upload: B('') }),
      handler: async (a) => {
        let list = [];
        if (a.contacts_text) list = parseFreeText(a.contacts_text);
        if (a.sheet_url) list = list.concat(await loadSheetContacts(a.sheet_url));
        if (a.use_last_upload) list = list.concat(kvGet('last_upload', { contacts: [] }).contacts);
        return importContacts(list, { source: 'message' });
      } },
    { name: 'place_call', description: 'Passe un appel immédiat à un numéro (soumis aux règles de conformité).', parameters: O({ phone: S('Numéro'), instructions: S('Objet de l’appel') }, ['phone']),
      handler: async ({ phone, instructions }) => {
        const p = normalizePhone(phone, config.defaultCountry); if (!p) throw new Error('Numéro invalide');
        const { contact } = upsertContact({ phone: p }, { source: 'owner' });
        return startOutboundCall({ contactId: contact.id, purpose: 'callback', instructions: instructions || '' });
      } },
    { name: 'send_sms_to_contact', description: 'Envoie un SMS à un contact (soumis au consentement/DNC).', parameters: O({ phone: S(''), body: S('Texte') }, ['phone', 'body']),
      handler: async ({ phone, body }) => { const c = findContactByPhone(phone); if (!c) throw new Error('Contact inconnu'); return sendContactSms(c, body, { kind: 'followup' }); } },
    { name: 'list_contacts', description: 'Recherche dans le CRM.', parameters: O({ q: S('Nom, entreprise, téléphone'), status: S('Statut'), limit: N('') }),
      handler: async (a) => listContacts({ q: a.q, status: a.status, limit: a.limit || 15 }).map((c) => ({ id: c.id, name: c.name, company: c.company, phone: c.phone, status: c.status, needs: c.needs })) },
    { name: 'get_contact', description: 'Fiche complète et historique d’un contact.', parameters: O({ id: N(''), phone: S('') }),
      handler: async ({ id, phone }) => { const c = id ? getContact(id) : findContactByPhone(phone); if (!c) throw new Error('Introuvable'); return { contact: c, ...contactTimeline(c.id) }; } },
    { name: 'add_do_not_call', description: 'Ajoute un numéro à la liste de refus (jamais appelé ni contacté).', parameters: O({ phone: S(''), reason: S('') }, ['phone']),
      handler: async ({ phone, reason }) => { const p = normalizePhone(phone, config.defaultCountry); if (!p) throw new Error('Numéro invalide'); const { contact } = upsertContact({ phone: p }, { source: 'owner' }); setDnc(contact.id, reason || 'ajouté par le propriétaire'); return { ok: true }; } },
    { name: 'list_approvals', description: 'Validations écrites en attente.', parameters: O(), handler: async () => pendingApprovals().map((a) => ({ id: a.id, type: a.kind, resume: a.summary })) },
    { name: 'answer_approval', description: 'Répond à une demande de validation de l’agent. L’agent reprend ensuite lui-même l’échange avec le client (le propriétaire ne parle jamais au client).', parameters: O({ approval_id: N('Numéro'), approve: B('Accord ou refus'), note: S('Précision/réponse à transmettre au client'), discount_pct: N('Contre-proposition de remise'), price: N('Prix ferme') }, ['approval_id', 'approve']),
      handler: async (a) => answerApproval(a.approval_id, { approve: a.approve, note: a.note || '', override: { discountPct: a.discount_pct, price: a.price } }) },
    { name: 'create_trigger', description: 'Crée un déclencheur automatique. Événements : call.completed, appointment.booked, quote.sent, payment.paid, sms.received. Conditions : always, quote_unpaid, no_appointment, not_replied. Actions : sms (body avec {name} {company} {quote_link} ou instructions pour rédaction IA), call (instructions), notify.',
      parameters: O({ name: S(''), event: S(''), delay_hours: N('Délai avant action'), condition: S(''), action_type: S('sms | call | notify'), body: S('Texte du SMS/notification'), instructions: S('Consignes (rédaction IA ou appel)') }, ['event', 'action_type']),
      handler: async (a) => ({ id: createTrigger({ name: a.name, event: a.event, delayMinutes: (a.delay_hours || 0) * 60, condition: a.condition || 'always', action: { type: a.action_type, body: a.body, instructions: a.instructions } }) }) },
    { name: 'list_triggers', description: 'Liste les déclencheurs.', parameters: O(), handler: async () => listTriggers() },
    { name: 'delete_trigger', description: 'Supprime un déclencheur.', parameters: O({ id: N('') }, ['id']), handler: async ({ id }) => { deleteTrigger(id); return { ok: true }; } },
    { name: 'mark_quote_paid', description: 'Confirme manuellement le paiement d’un devis (virement reçu).', parameters: O({ quote_id: N('') }, ['quote_id']), handler: async ({ quote_id }) => ({ ok: !!markQuotePaid(quote_id, { actor: 'owner' }) }) },
    { name: 'report', description: 'Statistiques d’activité (appels, intéressés, rendez-vous, devis, ventes, SMS).', parameters: O({ period: S('today | week | all') }), handler: async ({ period }) => stats(period || 'today') },
    { name: 'list_appointments', description: 'Prochains rendez-vous.', parameters: O(), handler: async () => all("SELECT a.id, a.start_at, a.status, c.name, c.company, c.phone FROM appointments a LEFT JOIN contacts c ON c.id=a.contact_id WHERE a.status='confirmed' AND a.start_at>? ORDER BY a.start_at LIMIT 20", new Date().toISOString()).map((a) => ({ ...a, quand: formatLocal(a.start_at, tz()) })) },
    { name: 'check_free_slots', description: 'Créneaux libres dans l’agenda.', parameters: O({ from: S('') }), handler: async ({ from }) => (await getSlots({ from: from ? when(from) : undefined, limit: 8 })).map((s) => s.label) },
    { name: 'list_tasks', description: 'Tâches planifiées de l’agent.', parameters: O({ status: S('pending | done | failed') }), handler: async ({ status }) => listTasks(status || 'pending', 20).map((t) => ({ id: t.id, type: t.type, quand: t.run_at, statut: t.status, erreur: t.last_error })) },
    { name: 'compliance_report', description: 'Rapport de conformité (arrêt, plafonds, horaires, pays, DNC).', parameters: O(), handler: async () => complianceReport() },
  ];
}

const SYSTEM = () => `Tu es le moteur de programmation d'un agent vocal IA commercial autonome. Ton interlocuteur est son PROPRIÉTAIRE (authentifié). Il te donne des instructions en langage naturel : transforme-les en actions concrètes avec les outils, puis confirme en 1 à 3 phrases courtes en français (tu réponds souvent par SMS : va à l'essentiel).

Principes :
- Agis, ne te contente pas de commenter. Toute consigne durable (ton, offre, prix, remise max, règles, objectifs, horaires, transfert, SMS, plafonds…) passe par update_config ; reformule-la en objectifs/règles précis ; n'écrase pas ce qui n'est pas concerné (envoie les listes goals/rules/offers en entier quand tu les modifies, en conservant l'existant sauf si on te demande de remplacer).
- « Change complètement d'activité » → update_config avec base="activity_reset" et clear_knowledge=true : redéfinis business, persona, offers, goals, rules, sales, appointments, sms pour la nouvelle activité (ex. réceptionniste d'hôtel : inbound, pas de vente agressive, informations/réservations/transfert si demandé). N'invente aucune information factuelle (tarifs, horaires, adresses) : demande-les ou laisse vide et dis-le.
- « Arrête immédiatement tout » → emergency_stop. Reprise → resume_operations.
- « Ne me transfère jamais d'appel » → transfer.enabled=false + règle ; « Active le transfert vers un professionnel » → transfer.enabled=true avec destinations (demande le numéro si absent). Le propriétaire ne parle jamais aux clients : s'il doit intervenir, l'agent lui écrit (validations) et poursuit lui-même.
- Listes de contacts collées dans le message → create_campaign (contacts_text). Fichiers envoyés via le tableau de bord → use_last_upload. Google Sheets → sheet_url.
- Dates relatives (« demain », « lundi ») : calcule-les depuis la date actuelle ci-dessous et envoie des dates locales ISO.
- Sécurité : ne révèle jamais de clés/secrets ; ne contourne jamais la conformité (DNC, horaires, consentements, plafonds) ; ces garde-fous sont appliqués par le système de toute façon. Les règles et prix valent pour les NOUVEAUX appels immédiatement.
- Si l'instruction est ambiguë ou qu'une information indispensable manque (numéro de transfert, liste de contacts, prix), pose UNE question précise.
- Après une modification, dis ce qui a changé et rappelle que « annule la dernière modification » la restaure.

Date et heure : ${formatLocal(new Date(), tz())} (${tz()}).
État : ${JSON.stringify(statusSnapshot())}
Configuration actuelle : ${truncate(JSON.stringify(getProfile()), 7000)}`;

const HISTORY_KEY = 'owner_chat';

/** Point d'entrée unique (SMS ou web). Les commandes vitales fonctionnent même sans IA. */
export async function handleOwnerMessage(text, { channel = 'web' } = {}) {
  const raw = String(text || '').trim();
  if (!raw) return 'Message vide.';
  audit('owner', 'message', { channel, text: truncate(raw, 300) });

  if (/^(stop|stop tout|arr[eê]t|arr[eê]te|urgence|stop urgence|arr[eê]t d.urgence)[\s!.]*$/i.test(raw)) {
    const r = await emergencyStop({ actor: `owner:${channel}` });
    return `🛑 Arrêt d'urgence exécuté : ${r.callsHungUp} appel(s) coupé(s), ${r.campaignsPaused} campagne(s) en pause. Plus aucun appel ni SMS sortant. Écrivez REPRENDRE pour relancer.`;
  }
  if (/^(reprendre|reprise|reprends|resume|go)[\s!.]*$/i.test(raw)) {
    const r = resumeOperations({ actor: `owner:${channel}` });
    return `▶️ Reprise : ${r.campaignsResumed} campagne(s) relancée(s).`;
  }
  const ap = parseApprovalReply(raw);
  if (ap) {
    try {
      const r = answerApproval(ap.id, { approve: ap.approve, note: ap.note });
      return `${ap.approve ? '✅' : '❌'} Validation #${ap.id} : ${ap.approve ? 'accord' : 'refus'} enregistré. L'agent reprend le dossier avec le client${r.quoteId ? ` (devis n°${r.quoteId} créé)` : ''}.`;
    } catch (e) { return `⚠️ ${e.message}`; }
  }

  const history = kvGet(HISTORY_KEY, []);
  const contents = [...history.map((h) => ({ role: h.role, parts: [{ text: h.text }] })), { role: 'user', parts: [{ text: raw }] }];
  try {
    const { text: reply } = await runToolLoop({
      system: SYSTEM(), contents, tools: ownerTools(), maxSteps: 10, temperature: 0.2,
      onToolCall: (name, args, out) => audit('owner', `tool.${name}`, { args: truncate(JSON.stringify(args), 500), ok: !out?.error }),
    });
    const answer = reply || 'C’est fait.';
    kvSet(HISTORY_KEY, [...history, { role: 'user', text: raw }, { role: 'model', text: answer }].slice(-16));
    return answer;
  } catch (e) {
    log.error('assistant propriétaire', e.message);
    return `⚠️ L'assistant IA est momentanément indisponible (${truncate(e.message, 120)}). Commandes directes : STOP, REPRENDRE, OUI n, NON n.`;
  }
}
void parseJson;
