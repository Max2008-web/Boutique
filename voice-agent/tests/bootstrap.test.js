import { setFetchHandler, twilioCalls } from './_env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
const { resolveGeminiModels, autoConfigureTwilio, bootstrap } = await import('../src/bootstrap.js');
const { config } = await import('../src/config.js');

const models = (names) => ({ json: { models: names.map(([n, m]) => ({ name: 'models/' + n, supportedGenerationMethods: m })) } });

test('modèle Live retiré → bascule automatique sur un modèle native-audio disponible', async () => {
  setFetchHandler(async () => models([['gemini-2.5-flash', ['generateContent']], ['gemini-live-2.5-flash-preview', ['bidiGenerateContent']], ['gemini-3-flash-native-audio', ['bidiGenerateContent']]]));
  config.gemini.liveModel = 'ancien-modele-retire';
  const r = await resolveGeminiModels();
  assert.equal(r.live, 'gemini-3-flash-native-audio');
  assert.equal(config.gemini.liveModel, 'gemini-3-flash-native-audio');
});

test('modèles configurés présents → rien n\'est modifié', async () => {
  setFetchHandler(async () => models([['gemini-2.5-flash', ['generateContent']], ['live-x-native-audio', ['bidiGenerateContent']]]));
  config.gemini.liveModel = 'live-x-native-audio'; config.gemini.textModel = 'gemini-2.5-flash';
  assert.deepEqual(await resolveGeminiModels(), {});
});

test('Twilio : webhooks voix+SMS configurés automatiquement, puis idempotent', async () => {
  let n = { sid: 'PN1', phone_number: config.twilio.phoneNumber, voice_url: '', sms_url: '' };
  setFetchHandler(async (r) => (r.method === 'GET' ? { json: { incoming_phone_numbers: [n] } } : (n = { ...n, voice_url: r.body.VoiceUrl, sms_url: r.body.SmsUrl }, { json: n })));
  assert.deepEqual(await autoConfigureTwilio(), { configured: true });
  const upd = twilioCalls().find((c) => c.method === 'POST' && c.url.includes('/IncomingPhoneNumbers/PN1'));
  assert.equal(upd.body.VoiceUrl, 'https://agent.example.test/twilio/voice');
  assert.equal(upd.body.SmsUrl, 'https://agent.example.test/twilio/sms');
  assert.deepEqual(await autoConfigureTwilio(), { already: true });
});

test('bootstrap ne plante jamais le serveur (erreur réseau/clé invalide → journalisée)', async () => {
  setFetchHandler(async () => ({ status: 400, json: { error: { message: 'API key not valid' } } }));
  const r = await bootstrap();
  assert.ok(r.gemini.error); assert.ok(r.twilio.error);
});
