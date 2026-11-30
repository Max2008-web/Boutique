// Configure automatiquement les webhooks du numéro Twilio (voix + SMS) vers PUBLIC_URL.
import { config, missingConfig } from '../src/config.js';
import { listIncomingNumbers, updateIncomingNumber } from '../src/twilio.js';

const miss = missingConfig().filter((k) => ['PUBLIC_URL', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_PHONE_NUMBER'].includes(k));
if (miss.length) { console.error(`Variables manquantes : ${miss.join(', ')}`); process.exit(1); }
if (!config.publicUrl.startsWith('https://')) { console.error('PUBLIC_URL doit commencer par https://'); process.exit(1); }

const nums = await listIncomingNumbers();
const n = nums.find((x) => x.phone_number === config.twilio.phoneNumber);
if (!n) { console.error(`Numéro ${config.twilio.phoneNumber} introuvable. Numéros du compte : ${nums.map((x) => x.phone_number).join(', ') || 'aucun'}`); process.exit(1); }
await updateIncomingNumber(n.sid, {
  VoiceUrl: `${config.publicUrl}/twilio/voice`, VoiceMethod: 'POST',
  SmsUrl: `${config.publicUrl}/twilio/sms`, SmsMethod: 'POST',
  StatusCallback: `${config.publicUrl}/twilio/status`, StatusCallbackMethod: 'POST',
});
console.log(`✔ ${n.phone_number} configuré :\n  Appels entrants → ${config.publicUrl}/twilio/voice\n  SMS entrants    → ${config.publicUrl}/twilio/sms`);
