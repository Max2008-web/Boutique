// Configuration d'environnement (secrets uniquement ici, jamais dans la base ni les logs).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerSecrets, normalizePhone } from './util.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try { process.loadEnvFile(path.join(root, '.env')); } catch { /* .env optionnel */ }

const env = process.env;
const list = (v, d = []) => (v ? String(v).split(',').map((s) => s.trim()).filter(Boolean) : d);
const num = (v, d) => (v !== undefined && v !== '' && !isNaN(+v) ? +v : d);

export const rootDir = root;

export const config = {
  port: num(env.PORT, 8080),
  publicUrl: (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : '') || (env.FLY_APP_NAME ? `https://${env.FLY_APP_NAME}.fly.dev` : '')).replace(/\/+$/, ''),
  adminToken: env.ADMIN_TOKEN || '',
  ownerPhone: normalizePhone(env.OWNER_PHONE || '') || '',
  ownerPin: env.OWNER_PIN || '',
  dbPath: env.DB_PATH || path.join(root, 'data', 'agent.db'),
  defaultCountry: env.DEFAULT_COUNTRY_CODE || '33',
  // Pays autorisés pour les appels sortants (indicatifs). '*' = tous.
  allowedCountryCodes: list(env.ALLOWED_COUNTRY_CODES, ['33']),
  twilio: {
    accountSid: env.TWILIO_ACCOUNT_SID || '',
    authToken: env.TWILIO_AUTH_TOKEN || '',
    phoneNumber: normalizePhone(env.TWILIO_PHONE_NUMBER || '') || '',
    messagingServiceSid: env.TWILIO_MESSAGING_SERVICE_SID || '',
    validateSignature: env.TWILIO_VALIDATE_SIGNATURE !== 'false',
  },
  gemini: {
    apiKey: env.GEMINI_API_KEY || '',
    // Modèles configurables : voir `npm run doctor` pour lister ceux disponibles sur votre clé.
    liveModel: env.GEMINI_LIVE_MODEL || 'gemini-2.5-flash-native-audio-preview-09-2025',
    textModel: env.GEMINI_TEXT_MODEL || 'gemini-2.5-flash',
    voice: env.GEMINI_VOICE || 'Aoede',
    liveUrl: env.GEMINI_LIVE_URL || 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
    restBase: env.GEMINI_REST_BASE || 'https://generativelanguage.googleapis.com/v1beta',
  },
  google: {
    serviceAccount: env.GOOGLE_SERVICE_ACCOUNT_JSON || env.GOOGLE_SERVICE_ACCOUNT_FILE || '',
    oauthClientId: env.GOOGLE_OAUTH_CLIENT_ID || '',
    oauthClientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET || '',
    oauthRefreshToken: env.GOOGLE_OAUTH_REFRESH_TOKEN || '',
    calendarId: env.GOOGLE_CALENDAR_ID || 'primary',
  },
  outlook: {
    tenantId: env.OUTLOOK_TENANT_ID || '',
    clientId: env.OUTLOOK_CLIENT_ID || '',
    clientSecret: env.OUTLOOK_CLIENT_SECRET || '',
    user: env.OUTLOOK_USER || '',
  },
  stripe: { secretKey: env.STRIPE_SECRET_KEY || '', webhookSecret: env.STRIPE_WEBHOOK_SECRET || '' },
  email: { resendApiKey: env.RESEND_API_KEY || '', from: env.EMAIL_FROM || '' },
  // Estimations de coûts (EUR) pour les plafonds de dépense. Ajustez selon votre tarif Twilio réel.
  costs: {
    voiceOutPerMin: num(env.COST_VOICE_OUT_PER_MIN, 0.15),
    voiceInPerMin: num(env.COST_VOICE_IN_PER_MIN, 0.02),
    smsPerMessage: num(env.COST_SMS, 0.08),
    aiPerMin: num(env.COST_AI_PER_MIN, 0.04),
  },
  webhooks: { inboundSecret: env.WEBHOOK_SECRET || '', outboundUrls: list(env.WEBHOOK_URLS) },
  dataRetentionDays: num(env.DATA_RETENTION_DAYS, 365),
};

registerSecrets(config.adminToken, config.ownerPin, config.twilio.authToken, config.gemini.apiKey,
  config.google.oauthClientSecret, config.google.oauthRefreshToken, config.outlook.clientSecret,
  config.stripe.secretKey, config.stripe.webhookSecret, config.email.resendApiKey, config.webhooks.inboundSecret);

export function missingConfig() {
  const m = [];
  if (!config.publicUrl) m.push('PUBLIC_URL');
  if (!config.adminToken) m.push('ADMIN_TOKEN');
  if (!config.ownerPhone) m.push('OWNER_PHONE');
  if (!config.twilio.accountSid) m.push('TWILIO_ACCOUNT_SID');
  if (!config.twilio.authToken) m.push('TWILIO_AUTH_TOKEN');
  if (!config.twilio.phoneNumber) m.push('TWILIO_PHONE_NUMBER');
  if (!config.gemini.apiKey) m.push('GEMINI_API_KEY');
  return m;
}

export const wsUrl = () => config.publicUrl.replace(/^http/, 'ws');
export const fileExists = (p) => { try { return fs.existsSync(p); } catch { return false; } };
