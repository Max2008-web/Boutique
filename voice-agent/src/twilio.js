// Client Twilio minimal (REST + TwiML + validation de signature), sans SDK : appels, SMS, transfert, raccrochage.
import crypto from 'node:crypto';
import { config } from './config.js';
import { hmac, log, safeEqual, uid } from './util.js';

const base = () => `https://api.twilio.com/2010-04-01/Accounts/${config.twilio.accountSid}`;
const auth = () => 'Basic ' + Buffer.from(`${config.twilio.accountSid}:${config.twilio.authToken}`).toString('base64');

async function form(path, params, method = 'POST') {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v == null) continue;
    if (Array.isArray(v)) v.forEach((x) => body.append(k, x)); else body.append(k, String(v));
  }
  const res = await fetch(`${base()}${path}`, {
    method,
    headers: { authorization: auth(), 'content-type': 'application/x-www-form-urlencoded' },
    body: method === 'GET' ? undefined : body,
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(`Twilio ${res.status}: ${data.message || text.slice(0, 200)}`);
    err.status = res.status; err.code = data.code;
    throw err;
  }
  return data;
}

export const twilioConfigured = () => !!(config.twilio.accountSid && config.twilio.authToken && config.twilio.phoneNumber);

export async function placeCall({ to, callId, from = config.twilio.phoneNumber, timeout = 25, amd = true }) {
  const pub = config.publicUrl;
  const params = {
    To: to, From: from,
    Url: `${pub}/twilio/voice/outbound?callId=${callId}`, Method: 'POST',
    StatusCallback: `${pub}/twilio/status?callId=${callId}`, StatusCallbackMethod: 'POST',
    StatusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
    Timeout: timeout,
  };
  if (amd) {
    params.MachineDetection = 'Enable';
    params.AsyncAmd = 'true';
    params.AsyncAmdStatusCallback = `${pub}/twilio/amd?callId=${callId}`;
    params.AsyncAmdStatusCallbackMethod = 'POST';
  }
  return form('/Calls.json', params);
}

export const hangupCall = (sid) => form(`/Calls/${sid}.json`, { Status: 'completed' });
export const redirectCallTwiml = (sid, twiml) => form(`/Calls/${sid}.json`, { Twiml: twiml });
export const fetchCall = (sid) => form(`/Calls/${sid}.json`, null, 'GET');

export async function sendSms(to, body) {
  const p = { To: to, Body: body };
  if (config.twilio.messagingServiceSid) p.MessagingServiceSid = config.twilio.messagingServiceSid;
  else p.From = config.twilio.phoneNumber;
  p.StatusCallback = config.publicUrl ? `${config.publicUrl}/twilio/sms-status` : undefined;
  return form('/Messages.json', p);
}

export async function listIncomingNumbers() {
  return (await form('/IncomingPhoneNumbers.json', { PageSize: 50 }, 'GET')).incoming_phone_numbers || [];
}
export const updateIncomingNumber = (sid, params) => form(`/IncomingPhoneNumbers/${sid}.json`, params);

// ---------- TwiML ----------
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Signature du flux média : empêche d'ouvrir une session Gemini sans passer par nos webhooks. */
export const streamSig = (callId) => hmac(config.twilio.authToken || config.adminToken || 'dev', `stream:${callId}`).slice(0, 32);

export function streamTwiml(callId, extra = {}) {
  const params = { callId: String(callId), sig: streamSig(callId), ...extra };
  const ps = Object.entries(params).map(([k, v]) => `<Parameter name="${esc(k)}" value="${esc(v)}"/>`).join('');
  const url = `${config.publicUrl.replace(/^http/, 'ws')}/media`;
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="${esc(url)}">${ps}</Stream></Connect></Response>`;
}

export const sayHangupTwiml = (text, lang = 'fr-FR') =>
  `<?xml version="1.0" encoding="UTF-8"?><Response><Say language="${lang}">${esc(text)}</Say><Hangup/></Response>`;
export const rejectTwiml = () => '<?xml version="1.0" encoding="UTF-8"?><Response><Reject reason="busy"/></Response>';
export const dialTwiml = (number, callerId = config.twilio.phoneNumber) =>
  `<?xml version="1.0" encoding="UTF-8"?><Response><Dial callerId="${esc(callerId)}" timeout="25"><Number>${esc(number)}</Number></Dial></Response>`;
export const emptyTwiml = () => '<?xml version="1.0" encoding="UTF-8"?><Response/>';
export const messageTwiml = () => emptyTwiml();

// ---------- Validation de signature ----------
export function computeSignature(url, params, token = config.twilio.authToken) {
  const data = Object.keys(params || {}).sort().reduce((acc, k) => acc + k + params[k], url);
  return crypto.createHmac('sha1', token).update(Buffer.from(data, 'utf-8')).digest('base64');
}

export function validateTwilioRequest(req) {
  if (!config.twilio.validateSignature) return true;
  const sig = req.get('x-twilio-signature');
  if (!sig || !config.twilio.authToken) return false;
  const url = `${config.publicUrl}${req.originalUrl}`;
  return safeEqual(sig, computeSignature(url, req.body || {}));
}

export { uid, log };
