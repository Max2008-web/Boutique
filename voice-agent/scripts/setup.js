// Premier lancement : crée .env avec des secrets aléatoires et affiche la suite.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(root, '.env');
if (fs.existsSync(envPath)) { console.log('.env existe déjà — rien à faire. Lancez « npm run doctor » pour vérifier.'); process.exit(0); }
let t = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
const rnd = (n) => crypto.randomBytes(n).toString('base64url');
t = t.replace(/^ADMIN_TOKEN=.*$/m, `ADMIN_TOKEN=${rnd(24)}`).replace(/^OWNER_PIN=.*$/m, `OWNER_PIN=${crypto.randomInt(1000, 9999)}`);
fs.writeFileSync(envPath, t, { mode: 0o600 });
fs.mkdirSync(path.join(root, 'data'), { recursive: true });
console.log(`✔ .env créé (droits 600) avec un ADMIN_TOKEN et un OWNER_PIN aléatoires.

Prochaines étapes :
  1. Ouvrez .env et remplissez : PUBLIC_URL, OWNER_PHONE, TWILIO_*, GEMINI_API_KEY
  2. npm start                    (dans un terminal)
  3. npm run configure-twilio     (branche votre numéro Twilio sur l'agent)
  4. npm run doctor               (teste Gemini Live, Twilio, agenda… pour de vrai)
  5. Envoyez un SMS à votre numéro Twilio depuis votre téléphone : « Bonjour ! » — l'agent répond.`);
