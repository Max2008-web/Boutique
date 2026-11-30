// Diagnostic : vérifie VRAIMENT chaque intégration (clé Gemini, session Live, Twilio, webhooks, agenda, URL publique).
// Usage : npm run doctor            (diagnostic)
//         npm run doctor -- --fix   (corrige automatiquement le modèle Live dans .env si besoin)
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { config, missingConfig, rootDir } from '../src/config.js';
import { googleCalendar, googleConfigured, googleServiceEmail } from '../src/calendar/google.js';
import { outlookConfigured, outlookCalendar } from '../src/calendar/outlook.js';
import { listIncomingNumbers } from '../src/twilio.js';

const fix = process.argv.includes('--fix');
let errors = 0, warns = 0;
const ok = (m) => console.log(`  \x1b[32m✔\x1b[0m ${m}`);
const ko = (m, hint) => { errors++; console.log(`  \x1b[31m✖\x1b[0m ${m}${hint ? `\n      → ${hint}` : ''}`); };
const wn = (m, hint) => { warns++; console.log(`  \x1b[33m⚠\x1b[0m ${m}${hint ? `\n      → ${hint}` : ''}`); };
const title = (t) => console.log(`\n\x1b[1m${t}\x1b[0m`);

title('1. Variables d’environnement');
const miss = missingConfig();
if (miss.length) ko(`Manquantes : ${miss.join(', ')}`, 'copiez .env.example vers .env et remplissez-les (voir README)'); else ok('Variables obligatoires présentes');
if (config.ownerPhone) ok(`Numéro du propriétaire : ${config.ownerPhone}`);
if (!config.ownerPin) wn('OWNER_PIN non défini', 'recommandé : un code que vous placez au début de vos SMS pour authentifier vos instructions');
if (config.adminToken && config.adminToken.length < 20) wn('ADMIN_TOKEN court', 'utilisez au moins 24 caractères aléatoires');

title('2. URL publique');
if (config.publicUrl) {
  if (!config.publicUrl.startsWith('https://')) wn('PUBLIC_URL n’est pas en https', 'Twilio exige https/wss pour les webhooks et le flux audio');
  try {
    const r = await fetch(`${config.publicUrl}/health`, { signal: AbortSignal.timeout(8000) });
    r.ok ? ok(`Serveur joignable depuis Internet (${config.publicUrl}/health)`) : ko(`/health répond ${r.status}`);
  } catch (e) { ko(`Serveur injoignable via PUBLIC_URL (${e.message})`, 'lancez « npm start » dans un autre terminal, et vérifiez le tunnel/hébergement'); }
}

title('3. Gemini');
let liveModel = config.gemini.liveModel;
if (config.gemini.apiKey) {
  try {
    const res = await fetch(`${config.gemini.restBase}/models?pageSize=200`, { headers: { 'x-goog-api-key': config.gemini.apiKey }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 120)}`);
    const models = (await res.json()).models || [];
    ok(`Clé API valide (${models.length} modèles visibles)`);
    const names = models.map((m) => m.name.replace('models/', ''));
    names.includes(config.gemini.textModel) ? ok(`Modèle texte : ${config.gemini.textModel}`) : ko(`Modèle texte introuvable : ${config.gemini.textModel}`, `disponibles : ${names.filter((n) => /^gemini-.*flash/.test(n)).slice(0, 6).join(', ')} → définissez GEMINI_TEXT_MODEL`);
    const live = models.filter((m) => (m.supportedGenerationMethods || []).includes('bidiGenerateContent')).map((m) => m.name.replace('models/', ''));
    if (live.includes(liveModel)) ok(`Modèle Live : ${liveModel}`);
    else {
      const best = live.find((n) => /native-audio/.test(n) && !/preview/.test(n)) || live.find((n) => /native-audio/.test(n)) || live[0];
      ko(`Modèle Live introuvable : ${liveModel}`, `modèles Live disponibles : ${live.join(', ') || 'aucun'}${best ? ` → recommandé : GEMINI_LIVE_MODEL=${best}` : ''}`);
      if (fix && best) {
        const envPath = path.join(rootDir, '.env');
        let t = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
        t = /^GEMINI_LIVE_MODEL=.*$/m.test(t) ? t.replace(/^GEMINI_LIVE_MODEL=.*$/m, `GEMINI_LIVE_MODEL=${best}`) : t + `\nGEMINI_LIVE_MODEL=${best}\n`;
        fs.writeFileSync(envPath, t); liveModel = best; console.log(`      ✎ .env mis à jour : GEMINI_LIVE_MODEL=${best}`);
      }
    }
    // Test réel d'une session Live
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(t); resolve(); } };
      const ws = new WebSocket(`${config.gemini.liveUrl}?key=${encodeURIComponent(config.gemini.apiKey)}`);
      const t = setTimeout(() => { ko('Session Live : délai dépassé'); try { ws.terminate(); } catch {} finish(); }, 12000);
      ws.on('open', () => ws.send(JSON.stringify({ setup: { model: `models/${liveModel}`, generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: config.gemini.voice } } } } } })));
      ws.on('message', (d) => { const m = JSON.parse(d.toString()); if (m.setupComplete) { ok(`Session Gemini Live établie (voix ${config.gemini.voice})`); done = true; clearTimeout(t); ws.close(); resolve(); } });
      ws.on('close', (code, reason) => { if (!done) { ko(`Session Live refusée (${code}) ${reason}`, 'vérifiez GEMINI_LIVE_MODEL, la voix GEMINI_VOICE et que la clé/le quota autorise l’API Live'); finish(); } });
      ws.on('error', (e) => { if (!done) { ko(`Session Live : ${e.message}`); finish(); } });
    });
  } catch (e) { ko(`Gemini : ${e.message}`, 'vérifiez GEMINI_API_KEY (https://aistudio.google.com/apikey)'); }
}

title('4. Twilio');
if (config.twilio.accountSid && config.twilio.authToken) {
  try {
    const auth = 'Basic ' + Buffer.from(`${config.twilio.accountSid}:${config.twilio.authToken}`).toString('base64');
    const acc = await (await fetch(`https://api.twilio.com/2010-04-01/Accounts/${config.twilio.accountSid}.json`, { headers: { authorization: auth } })).json();
    if (acc.status !== 'active') ko(`Compte Twilio : statut ${acc.status || acc.message}`);
    else {
      ok(`Compte Twilio actif (${acc.friendly_name}, type ${acc.type})`);
      if (acc.type === 'Trial') wn('Compte d’essai', 'les appels ne partent que vers des numéros vérifiés et un message d’essai est lu : passez en compte payant pour la production');
    }
    const nums = await listIncomingNumbers();
    const n = nums.find((x) => x.phone_number === config.twilio.phoneNumber);
    if (!n) ko(`Le numéro ${config.twilio.phoneNumber} n’appartient pas à ce compte`, `numéros trouvés : ${nums.map((x) => x.phone_number).join(', ') || 'aucun'}`);
    else {
      ok(`Numéro Twilio ${n.phone_number} (voix: ${n.capabilities?.voice}, SMS: ${n.capabilities?.sms})`);
      const wantV = `${config.publicUrl}/twilio/voice`, wantS = `${config.publicUrl}/twilio/sms`;
      n.voice_url === wantV ? ok('Webhook voix configuré') : ko(`Webhook voix : ${n.voice_url || '(vide)'}`, 'lancez « npm run configure-twilio »');
      n.sms_url === wantS ? ok('Webhook SMS configuré') : ko(`Webhook SMS : ${n.sms_url || '(vide)'}`, 'lancez « npm run configure-twilio »');
    }
    wn('Vérifiez les « Permissions géographiques » Twilio', `Console Twilio → Voice → Settings → Geo permissions : activez les pays appelés (${config.allowedCountryCodes.join(', ')})`);
  } catch (e) { ko(`Twilio : ${e.message}`); }
}

title('5. Agenda');
if (googleConfigured()) {
  try {
    const busy = await googleCalendar.busy({ calendarId: config.google.calendarId, from: new Date(), to: new Date(Date.now() + 86400e3) });
    ok(`Google Calendar accessible (${config.google.calendarId}) — ${busy.length} créneau(x) occupé(s) dans les 24 h`);
  } catch (e) { ko(`Google Calendar : ${e.message}`, googleServiceEmail() ? `partagez l’agenda avec ${googleServiceEmail()} (droit « Apporter des modifications aux événements »)` : ''); }
} else wn('Google Calendar non configuré', 'les rendez-vous sont enregistrés dans la base locale uniquement (voir README §Google Calendar)');
if (outlookConfigured()) {
  try { await outlookCalendar.busy({ from: new Date(), to: new Date(Date.now() + 86400e3) }); ok('Outlook Calendar accessible'); } catch (e) { ko(`Outlook : ${e.message}`); }
}

title('6. Optionnel');
config.stripe.secretKey ? ok('Stripe : liens de paiement activés') : wn('Stripe non configuré', 'les instructions de paiement manuelles du profil seront utilisées (virement…)');
config.email.resendApiKey ? ok('E-mail (Resend) configuré') : wn('E-mail non configuré', 'devis envoyés par SMS uniquement');

console.log(`\n${errors ? `\x1b[31m${errors} erreur(s)\x1b[0m` : '\x1b[32mTout est prêt\x1b[0m'}${warns ? `, ${warns} avertissement(s)` : ''}.`);
process.exit(errors ? 1 : 0);
