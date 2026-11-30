// Environnement de test isolé : base temporaire, faux identifiants, fetch intercepté (aucun appel réseau réel).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'va-test-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'test.db'), PUBLIC_URL: 'https://agent.example.test', ADMIN_TOKEN: 'admin-token-for-tests',
  OWNER_PHONE: '+33611111111', TWILIO_ACCOUNT_SID: 'ACtest00000000000000000000000000', TWILIO_AUTH_TOKEN: 'twilio_auth_token_test',
  TWILIO_PHONE_NUMBER: '+33900000000', GEMINI_API_KEY: 'gemini_test_key_123456', ALLOWED_COUNTRY_CODES: '33,32',
});

export const calls = []; // journal des requêtes sortantes interceptées
let handler = null;
export const setFetchHandler = (fn) => { handler = fn; };

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (/api\.twilio\.com|generativelanguage|googleapis|graph\.microsoft|api\.stripe|resend/.test(u)) {
    const body = opts.body instanceof URLSearchParams ? Object.fromEntries(opts.body) : opts.body ? (() => { try { return JSON.parse(opts.body); } catch { return String(opts.body); } })() : null;
    const rec = { url: u, method: opts.method || 'GET', body };
    calls.push(rec);
    const r = handler ? await handler(rec) : null;
    const out = r ?? { status: 200, json: {} };
    return new Response(JSON.stringify(out.json ?? {}), { status: out.status || 200, headers: { 'content-type': 'application/json' } });
  }
  return realFetch(url, opts);
};

export const twilioCalls = () => calls.filter((c) => c.url.includes('api.twilio.com'));
