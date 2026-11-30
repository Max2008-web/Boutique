// Webhooks : notifications sortantes signées (HMAC) vers vos outils (CRM, Zapier, Make, n8n…) et entrée de leads (formulaire web → appel).
import crypto from 'node:crypto';
import { config } from './config.js';
import { startOutboundCall } from './calls.js';
import { upsertContact, updateContact } from './crm.js';
import { importContacts } from './importer.js';
import { onEvent } from './scheduler.js';
import { log, safeEqual } from './util.js';

export function initWebhooks() {
  if (!config.webhooks.outboundUrls.length) return;
  onEvent((event, payload) => {
    const body = JSON.stringify({ event, payload, ts: new Date().toISOString() });
    const sig = 'sha256=' + crypto.createHmac('sha256', config.webhooks.inboundSecret || config.adminToken || '').update(body).digest('hex');
    for (const url of config.webhooks.outboundUrls) {
      fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agent-signature': sig, 'x-agent-event': event }, body, signal: AbortSignal.timeout(8000) })
        .catch((e) => log.warn(`webhook sortant ${new URL(url).host} : ${e.message}`));
    }
  });
}

/** POST /hooks/lead — { phone, name?, company?, email?, needs?, notes?, consent?, campaign_id?, call_now? } avec l'en-tête x-webhook-secret. */
export async function handleLead(req, res) {
  const sec = config.webhooks.inboundSecret;
  if (!sec || !safeEqual(req.get('x-webhook-secret') || '', sec)) return res.status(401).json({ error: 'Non autorisé' });
  try {
    const b = req.body || {};
    const { contact } = upsertContact({ phone: b.phone, name: b.name, company: b.company, email: b.email, needs: b.needs, notes: b.notes, type: b.type === 'consumer' ? 'consumer' : 'business' }, { source: 'webhook_lead' });
    // Un prospect qui remplit lui-même un formulaire demandant à être rappelé consent à l'appel.
    if (b.consent === true) updateContact(contact.id, { consent_call: 'opt_in', ...(b.sms_consent === true ? { consent_sms: 1 } : {}) });
    const out = { contact_id: contact.id };
    if (b.campaign_id) out.campaign = importContacts([{ phone: contact.phone }], { campaignId: +b.campaign_id, source: 'webhook_lead' });
    if (b.call_now) out.call = await startOutboundCall({ contactId: contact.id, purpose: 'callback', instructions: `Nouveau lead entrant via formulaire web. Besoin exprimé : ${b.needs || 'non précisé'}. ${b.notes || ''}`.trim() });
    res.json(out);
  } catch (e) { res.status(400).json({ error: e.message }); }
}
