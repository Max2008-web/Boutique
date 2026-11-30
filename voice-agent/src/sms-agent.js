// SMS entrants des prospects/clients : STOP (opposition), historique, et réponse autonome de l'agent (mêmes outils et mêmes règles que la voix).
import { audit } from './db.js';
import { buildAgentTools } from './agent-tools.js';
import { addMemory, getContact, getGlobalMemories, getMemories, knowledgeForPrompt, setDnc, upsertContact } from './crm.js';
import { isStopMessage, isStopped } from './compliance.js';
import { runToolLoop } from './llm.js';
import { lastMessages, recordInbound, sendContactSms } from './messaging.js';
import { buildCallPrompt, getProfile } from './profile.js';
import { emitEvent } from './scheduler.js';
import { log, normalizePhone } from './util.js';
import { config } from './config.js';

export async function handleInboundSms({ from, body, sid }) {
  const phone = normalizePhone(from, config.defaultCountry);
  if (!phone) return;
  const { contact: c0 } = upsertContact({ phone }, { source: 'inbound_sms' });
  recordInbound(phone, c0.id, body, sid);

  if (isStopMessage(body)) {
    setDnc(c0.id, 'STOP par SMS');
    await sendContactSms(getContact(c0.id), 'Votre demande est prise en compte : vous ne recevrez plus de SMS ni d’appels de notre part.', { kind: 'stop_ack' });
    return;
  }
  emitEvent('sms.received', { contactId: c0.id });
  const profile = getProfile();
  if (!profile.sms.autoReply || isStopped() || c0.dnc) return;

  let contact = getContact(c0.id);
  const ctx = { callId: null, channel: 'sms', getContact: () => contact, setContact: (c) => { contact = c; } };
  const tools = buildAgentTools(ctx);
  const memories = [...getGlobalMemories(3), ...getMemories(contact.id, 8)];
  const system = `${buildCallPrompt({ profile, contact, memories, knowledge: knowledgeForPrompt(), call: { direction: 'inbound', purpose: 'sms' } })}

# CANAL : SMS
Tu réponds par SMS : une réponse courte (≤ 300 caractères), claire, sans markdown. Tu peux utiliser les outils (rendez-vous, devis, informations). N'utilise ni end_call ni transfert. Tu es identifiée comme assistante IA dans la première réponse de l'échange. Si la personne demande un humain ou une décision que tu ne peux pas prendre, utilise request_owner_approval.`;
  const history = lastMessages(contact.id, 10);
  const contents = history.map((m) => ({ role: m.direction === 'in' ? 'user' : 'model', parts: [{ text: m.body }] }));
  // Regroupe les tours consécutifs de même rôle (exigence de l'API).
  const merged = [];
  for (const c of contents) { const l = merged[merged.length - 1]; if (l && l.role === c.role) l.parts[0].text += '\n' + c.parts[0].text; else merged.push(c); }
  if (!merged.length || merged[0].role !== 'user') merged.unshift({ role: 'user', parts: [{ text: '(début de conversation)' }] });
  try {
    const { text } = await runToolLoop({ system, contents: merged, tools, maxSteps: 6 });
    if (text) {
      const r = await sendContactSms(getContact(contact.id), text, { kind: 'reply' });
      if (!r.sent) log.info('Réponse SMS non envoyée:', r.reason);
      addMemory(contact.id, 'sms', `SMS reçu : « ${body.slice(0, 200)} » → réponse envoyée.`);
    }
  } catch (e) { log.error('Réponse SMS autonome', e.message); audit('system', 'sms.autoreply_failed', { error: e.message }); }
}
