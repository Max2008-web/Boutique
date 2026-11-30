// Démarrage autonome : choisit un modèle Gemini disponible et branche les webhooks Twilio, sans intervention manuelle.
import { config } from './config.js';
import { listIncomingNumbers, updateIncomingNumber, twilioConfigured } from './twilio.js';
import { log } from './util.js';

/** Si le modèle configuré n'existe plus sur la clé, bascule automatiquement sur un modèle compatible. */
export async function resolveGeminiModels() {
  if (!config.gemini.apiKey) return { skipped: 'pas de clé' };
  const res = await fetch(`${config.gemini.restBase}/models?pageSize=200`, { headers: { 'x-goog-api-key': config.gemini.apiKey }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`liste des modèles Gemini : HTTP ${res.status}`);
  const models = (await res.json()).models || [];
  const names = models.map((m) => m.name.replace('models/', ''));
  const live = models.filter((m) => (m.supportedGenerationMethods || []).includes('bidiGenerateContent')).map((m) => m.name.replace('models/', ''));
  const out = {};
  if (!live.includes(config.gemini.liveModel)) {
    const best = live.find((n) => /native-audio/.test(n) && !/preview/.test(n)) || live.find((n) => /native-audio/.test(n)) || live[0];
    if (best) { log.warn(`Modèle Live « ${config.gemini.liveModel} » indisponible → utilisation de « ${best} »`); config.gemini.liveModel = best; out.live = best; }
    else log.error('Aucun modèle Gemini Live disponible sur cette clé : la voix ne fonctionnera pas (vérifiez la clé / la facturation).');
  }
  if (!names.includes(config.gemini.textModel)) {
    const t = names.find((n) => /^gemini-[\d.]+-flash$/.test(n)) || names.find((n) => /flash/.test(n) && !/live|audio|image|tts/.test(n));
    if (t) { log.warn(`Modèle texte « ${config.gemini.textModel} » indisponible → « ${t} »`); config.gemini.textModel = t; out.text = t; }
  }
  return out;
}

/** Branche le numéro Twilio sur cette instance (voix + SMS) si ce n'est pas déjà fait. */
export async function autoConfigureTwilio() {
  if (process.env.AUTO_CONFIGURE_TWILIO === 'false') return { skipped: 'désactivé' };
  if (!twilioConfigured() || !config.publicUrl.startsWith('https://')) return { skipped: 'Twilio ou PUBLIC_URL (https) manquant' };
  const n = (await listIncomingNumbers()).find((x) => x.phone_number === config.twilio.phoneNumber);
  if (!n) throw new Error(`le numéro ${config.twilio.phoneNumber} n'appartient pas au compte Twilio`);
  const v = `${config.publicUrl}/twilio/voice`, s = `${config.publicUrl}/twilio/sms`;
  if (n.voice_url === v && n.sms_url === s) return { already: true };
  await updateIncomingNumber(n.sid, { VoiceUrl: v, VoiceMethod: 'POST', SmsUrl: s, SmsMethod: 'POST' });
  log.info(`Webhooks Twilio configurés pour ${n.phone_number} → ${config.publicUrl}`);
  return { configured: true };
}

export async function bootstrap() {
  const result = {};
  for (const [name, fn] of [['gemini', resolveGeminiModels], ['twilio', autoConfigureTwilio]]) {
    try { result[name] = await fn(); } catch (e) { log.error(`Démarrage ${name} : ${e.message}`); result[name] = { error: e.message }; }
  }
  return result;
}
