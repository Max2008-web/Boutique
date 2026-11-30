// Outils de l'agent (appel vocal ET SMS). Les règles métier sont appliquées ICI, en code : le modèle ne peut pas les contourner.
import { audit, run } from './db.js';
import { getProfile } from './profile.js';
import {
  addMemory, getContact, searchKnowledge, setDnc, updateContact, upsertContact,
} from './crm.js';
import { bookAppointment, cancelAppointment, getAppointment, getSlots, rescheduleAppointment, upcomingForContact } from './calendar/index.js';
import { buildQuote } from './quotes.js';
import { checkPaymentStatus, ensurePaymentUrl, paymentInstructions } from './payments.js';
import { requestApproval } from './approvals.js';
import { sendContactSms, sendEmail } from './messaging.js';
import { emitEvent, enqueue } from './scheduler.js';
import { formatLocal, nowIso, parseWhen } from './util.js';

const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'number', description });
const obj = (properties, required = []) => ({ type: 'object', properties, required });

/**
 * ctx = { callId, channel: 'voice'|'sms', getContact(), setContact(c) }
 * Renvoie un tableau d'outils {name, description, parameters, handler}.
 */
export function buildAgentTools(ctx) {
  const tz = () => getProfile().appointments.hours.tz;
  const contact = () => ctx.getContact();
  const needContact = () => { const c = contact(); if (!c) throw new Error('Interlocuteur non identifié : demandez son numéro de téléphone puis appelez save_contact_info.'); return c; };

  return [
    {
      name: 'search_knowledge',
      description: 'Cherche dans la base de connaissances de l’entreprise (services, FAQ, politiques). À utiliser avant de répondre à une question factuelle.',
      parameters: obj({ query: str('Mots-clés de la recherche') }, ['query']),
      handler: async ({ query }) => {
        const r = searchKnowledge(query);
        return r.length ? { results: r.map((k) => ({ title: k.title, content: k.content })) } : { results: [], message: 'Aucune information trouvée : ne rien inventer ; proposer de vérifier (request_owner_approval, kind=question).' };
      },
    },
    {
      name: 'save_contact_info',
      description: 'Enregistre dans le CRM les informations données par l’interlocuteur (nom, entreprise, e-mail, besoins, budget…).',
      parameters: obj({
        phone: str('Numéro de téléphone (seulement si l’appelant est anonyme)'), name: str('Nom'), company: str('Entreprise'), email: str('E-mail épelé et confirmé'),
        sector: str('Secteur d’activité'), city: str('Ville'), website: str('Site web actuel'), needs: str('Besoins exprimés'), budget: str('Budget indiqué'), notes: str('Notes utiles'),
        language: str('Langue de l’interlocuteur'), type: str('business ou consumer'),
      }),
      handler: async (a) => {
        const fields = { ...a };
        if (fields.type && !['business', 'consumer'].includes(fields.type)) delete fields.type;
        let c = contact();
        if (!c) {
          if (!a.phone) throw new Error('Numéro de téléphone requis pour créer la fiche.');
          c = upsertContact(fields, { source: ctx.channel }).contact;
        } else { delete fields.phone; c = updateContact(c.id, Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v === undefined ? undefined : v]))); }
        ctx.setContact(c);
        return { saved: true, contact: { name: c.name, company: c.company, email: c.email } };
      },
    },
    {
      name: 'record_consent',
      description: 'Enregistre l’accord ou le refus explicite de l’interlocuteur pour recevoir un SMS récapitulatif et/ou être rappelé.',
      parameters: obj({ sms: { type: 'boolean', description: 'Accepte de recevoir des SMS' }, callback: { type: 'boolean', description: 'Accepte d’être rappelé' } }),
      handler: async ({ sms, callback }) => {
        const c = needContact();
        const f = {};
        if (sms !== undefined) f.consent_sms = sms ? 1 : 0;
        if (callback !== undefined) f.consent_call = callback ? 'opt_in' : 'opted_out';
        ctx.setContact(updateContact(c.id, f));
        audit('contact', 'consent', { contactId: c.id, ...f });
        return { recorded: true, ...f };
      },
    },
    {
      name: 'mark_do_not_call',
      description: 'La personne demande à ne plus être contactée (appels et SMS). À appeler immédiatement, puis terminer l’appel.',
      parameters: obj({ reason: str('Raison ou formulation de la personne') }),
      handler: async ({ reason }) => {
        const c = needContact();
        setDnc(c.id, reason || 'demande du contact');
        ctx.setContact(getContact(c.id));
        return { done: true, message: 'Numéro retiré de toutes les listes. Présentez vos excuses et terminez.' };
      },
    },
    {
      name: 'check_availability',
      description: 'Renvoie les créneaux RÉELLEMENT libres de l’agenda. À appeler avant de proposer toute date. Ne jamais proposer un créneau absent du résultat.',
      parameters: obj({ from: str('Début de recherche, ex. 2026-12-03 ou 2026-12-03T14:00 (heure locale)'), to: str('Fin de recherche'), duration_min: num('Durée en minutes'), resource: str('Nom du professionnel, optionnel') }),
      handler: async ({ from, to, duration_min, resource }) => {
        const slots = await getSlots({ from: from ? parseWhen(from, tz()) : undefined, to: to ? parseWhen(to, tz()) : undefined, durationMin: duration_min, resourceId: resource, limit: 6 });
        if (!slots.length) return { slots: [], message: 'Aucun créneau libre sur cette période : proposez une autre période.' };
        return { slots: slots.map((s) => ({ start: s.start, label: s.label, with: s.resourceName })), timezone: tz() };
      },
    },
    {
      name: 'book_appointment',
      description: 'Réserve un rendez-vous dans l’agenda après accord explicite. `start` doit être un créneau renvoyé par check_availability.',
      parameters: obj({
        start: str('Début ISO du créneau choisi (valeur "start" de check_availability)'), duration_min: num('Durée'), name: str('Nom du client'), company: str('Entreprise'),
        email: str('E-mail'), needs: str('Besoins'), budget: str('Budget'), notes: str('Notes'), resource: str('Professionnel'),
      }, ['start']),
      handler: async (a) => {
        let c = contact();
        if (!c) throw new Error('Interlocuteur non identifié : demandez son numéro et appelez save_contact_info.');
        const upd = {}; for (const k of ['name', 'company', 'email', 'needs', 'budget']) if (a[k]) upd[k] = a[k];
        if (Object.keys(upd).length) c = updateContact(c.id, upd);
        ctx.setContact(c);
        const r = await bookAppointment({ contact: c, start: a.start, durationMin: a.duration_min, resourceId: a.resource, details: { name: c.name, company: c.company, email: c.email, needs: c.needs, budget: c.budget, notes: a.notes, callId: ctx.callId } });
        const out = { booked: true, appointment_id: r.appointment.id, when: r.label, with: r.resource, mode: r.appointment.mode };
        const b = getProfile().business;
        const conf = await sendContactSms(c, `Rendez-vous confirmé avec ${b.name} : ${r.label}${r.appointment.mode === 'phone' ? ' (par téléphone — notre assistante virtuelle vous appellera à l’heure prévue)' : ''}. Pour déplacer ou annuler, répondez à ce SMS.`, { kind: 'confirmation', callId: ctx.callId });
        out.confirmation_sms = conf.sent ? 'envoyée' : `non envoyée (${conf.reason}) — demandez l’accord SMS du client (record_consent)`;
        return out;
      },
    },
    {
      name: 'reschedule_appointment',
      description: 'Déplace un rendez-vous existant vers un nouveau créneau libre.',
      parameters: obj({ appointment_id: num('Identifiant (optionnel : sinon le prochain rendez-vous du contact)'), new_start: str('Nouveau début ISO') }, ['new_start']),
      handler: async ({ appointment_id, new_start }) => {
        const id = appointment_id || upcomingForContact(needContact().id)[0]?.id;
        if (!id) throw new Error('Aucun rendez-vous à déplacer');
        const r = await rescheduleAppointment(id, new_start);
        return { rescheduled: true, appointment_id: id, when: r.label };
      },
    },
    {
      name: 'cancel_appointment',
      description: 'Annule un rendez-vous.',
      parameters: obj({ appointment_id: num('Identifiant (optionnel)') }),
      handler: async ({ appointment_id }) => {
        const id = appointment_id || upcomingForContact(needContact().id)[0]?.id;
        if (!id) throw new Error('Aucun rendez-vous à annuler');
        const a = getAppointment(id);
        if (a.contact_id !== needContact().id) throw new Error('Ce rendez-vous n’appartient pas à cet interlocuteur');
        await cancelAppointment(id);
        return { cancelled: true, appointment_id: id };
      },
    },
    {
      name: 'list_my_appointments',
      description: 'Liste les prochains rendez-vous de l’interlocuteur.',
      parameters: obj({}),
      handler: async () => ({ appointments: upcomingForContact(needContact().id).map((a) => ({ id: a.id, when: formatLocal(a.start_at, tz()), mode: a.mode })) }),
    },
    {
      name: 'create_quote',
      description: 'Crée un devis à partir du catalogue officiel (offer_id). Les prix viennent du catalogue, jamais de vous. Une remise au-delà du maximum ou une prestation hors catalogue déclenche automatiquement une demande de validation écrite au responsable.',
      parameters: obj({
        items: { type: 'array', description: 'Lignes du devis', items: obj({ offer_id: str('Identifiant de l’offre du catalogue'), description: str('Libellé (hors catalogue uniquement)'), unit_price: num('Prix (hors catalogue uniquement, soumis à validation)'), qty: num('Quantité') }) },
        discount_pct: num('Remise en % négociée'), mockup_url: str('Lien de maquette, si disponible'), notes: str('Notes'),
        send_by: str('sms (défaut), email ou none'),
      }, ['items']),
      handler: async (a) => {
        const c = needContact();
        const items = (a.items || []).map((i) => ({ offerId: i.offer_id, description: i.description, unitPrice: i.unit_price, qty: i.qty }));
        const r = buildQuote({ contact: c, items, discountPct: a.discount_pct || 0, mockupUrl: a.mockup_url, notes: a.notes });
        if (r.needsApproval) {
          const id = await requestApproval({ kind: 'quote', contactId: c.id, callId: ctx.callId, summary: `Devis hors règles pour ${c.name || c.phone} : ${r.reason}`, payload: r.normalized });
          return { status: 'approval_required', approval_id: id, message: 'Cette demande dépasse vos pouvoirs : elle est transmise par écrit au responsable. Dites au client que vous revenez vers lui très rapidement avec une réponse ferme. Ne promettez aucun prix.' };
        }
        if (!r.ok) throw new Error(r.error);
        let q = r.quote;
        try { q = await ensurePaymentUrl(q); } catch (e) { audit('system', 'payment.link_failed', { error: e.message }); }
        const out = { status: 'created', quote_id: q.id, total: q.total, currency: q.currency, discount_pct: q.discount_pct, link: q.link, payment: paymentInstructions(q) };
        const via = a.send_by || 'sms';
        const text = `${getProfile().business.name} — devis n°${q.id} : ${q.total} ${q.currency}. Consultez-le ici : ${q.link}`;
        if (via === 'sms') {
          const s = await sendContactSms(c, text, { kind: 'quote', callId: ctx.callId });
          out.sms_sent = s.sent; if (!s.sent) out.sms_note = `SMS non envoyé (${s.reason}) : demandez l’accord de l’interlocuteur (record_consent) ou son e-mail.`;
        } else if (via === 'email' && c.email) {
          const s = await sendEmail({ to: c.email, subject: `Votre devis n°${q.id} – ${getProfile().business.name}`, text: `${text}\n\n${paymentInstructions(q)}` });
          out.email_sent = s.sent; if (!s.sent) out.email_note = s.reason;
        }
        emitEvent('quote.sent', { contactId: c.id, refId: q.id });
        return out;
      },
    },
    {
      name: 'check_payment_status',
      description: 'Vérifie réellement si le devis du client est payé. Ne jamais affirmer un paiement sans cet outil.',
      parameters: obj({ quote_id: num('Identifiant du devis (optionnel : dernier devis)') }),
      handler: async ({ quote_id }) => {
        const { quotesForContact, getQuote } = await import('./quotes.js');
        const q = quote_id ? getQuote(quote_id) : quotesForContact(needContact().id)[0];
        if (!q || q.contact_id !== needContact().id) return { found: false, message: 'Aucun devis trouvé pour cet interlocuteur.' };
        return { quote_id: q.id, total: q.total, ...(await checkPaymentStatus(q)) };
      },
    },
    {
      name: 'request_owner_approval',
      description: 'Transmet PAR ÉCRIT une demande au responsable (décision commerciale exceptionnelle, question dont vous n’avez pas la réponse, demande particulière). Le responsable répond par écrit ; vous reprenez ensuite le dossier avec le client. Ne promettez rien avant sa réponse.',
      parameters: obj({ kind: str('question | discount | custom_offer | other'), summary: str('Demande précise, avec les chiffres et le contexte') }, ['summary']),
      handler: async ({ kind, summary }) => {
        const id = await requestApproval({ kind: kind || 'other', contactId: contact()?.id, callId: ctx.callId, summary, payload: { question: summary } });
        return { approval_id: id, message: 'Transmis par écrit au responsable. Dites au client que vous le recontactez rapidement avec la réponse.' };
      },
    },
    {
      name: 'schedule_callback',
      description: 'Programme un rappel du client à la date demandée (heure locale).',
      parameters: obj({ when: str('Date et heure ISO locale, ex. 2026-12-04T10:00'), reason: str('Sujet du rappel') }, ['when']),
      handler: async ({ when, reason }) => {
        const c = needContact();
        const at = parseWhen(when, tz());
        if (!at || at < new Date()) throw new Error('Date de rappel invalide ou passée');
        enqueue({ type: 'callback', payload: { contactId: c.id, instructions: reason || 'Rappel demandé par le client' }, runAt: at, dedupeKey: `cb:${c.id}:${at.toISOString()}` });
        updateContact(c.id, { status: c.status === 'new' || c.status === 'contacted' ? 'interested' : c.status });
        return { scheduled: true, when: formatLocal(at, tz()) };
      },
    },
    {
      name: 'send_sms',
      description: 'Envoie un SMS court à l’interlocuteur (uniquement s’il a donné son accord).',
      parameters: obj({ body: str('Texte du SMS (sans promesse non validée)') }, ['body']),
      handler: async ({ body }) => {
        const s = await sendContactSms(needContact(), body, { kind: ctx.channel === 'sms' ? 'reply' : 'agent', callId: ctx.callId });
        return s.sent ? { sent: true } : { sent: false, reason: s.reason };
      },
    },
    {
      name: 'remember',
      description: 'Garde en mémoire un fait important sur cet interlocuteur pour les prochains échanges.',
      parameters: obj({ fact: str('Fait à retenir') }, ['fact']),
      handler: async ({ fact }) => { addMemory(needContact().id, 'fact', fact); return { saved: true }; },
    },
  ];
}

export const toDeclarations = (tools) => tools.map(({ name, description, parameters }) => ({ name, description, parameters }));
void run; void nowIso;
