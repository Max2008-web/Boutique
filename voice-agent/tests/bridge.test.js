import { setFetchHandler, twilioCalls } from './_env.js';
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';

// --- Faux serveur Gemini Live (protocole BidiGenerateContent) ---
const gem = new WebSocketServer({ port: 0 });
await new Promise((r) => gem.on('listening', r));
process.env.GEMINI_LIVE_URL = `ws://127.0.0.1:${gem.address().port}/live`;
const conns = []; let onConn = () => {};
gem.on('connection', (ws, req) => {
  const c = { ws, req, msgs: [], send: (o) => ws.send(JSON.stringify(o)) };
  conns.push(c);
  ws.on('message', (d) => { const m = JSON.parse(d.toString()); c.msgs.push(m); if (m.setup) c.send({ setupComplete: {} }); c.onMsg?.(m); });
  onConn(c);
});
const until = async (pred, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = pred(); if (v) return v; await new Promise((r) => setTimeout(r, 15)); } throw new Error('timeout: ' + pred.toString().slice(0, 90)); };
const pcm24 = (ms) => { const n = 24 * ms; const b = Buffer.alloc(n * 2); for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(9000 * Math.sin((2 * Math.PI * 440 * i) / 24000)), i * 2); return b.toString('base64'); };

const { createApp, attachMediaServer } = await import('../src/server.js');
const { computeSignature, streamSig } = await import('../src/twilio.js');
const { upsertContact, getContact } = await import('../src/crm.js');
const { get, all } = await import('../src/db.js');
const { patchProfile } = await import('../src/profile.js');
const { pcm16ToMulaw } = await import('../src/audio.js');
const { config } = await import('../src/config.js');

const server = http.createServer(createApp());
attachMediaServer(server);
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => { server.close(); gem.close(); server.closeAllConnections?.(); setTimeout(() => process.exit(0), 100).unref(); });
setFetchHandler(async () => ({ json: { sid: 'SMx', status: 'queued' } }));

async function inboundCall(from, sid) {
  const params = { CallSid: sid, From: from, To: config.twilio.phoneNumber };
  const sig = computeSignature(`${config.publicUrl}/twilio/voice`, params);
  const res = await fetch(`${base}/twilio/voice`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-twilio-signature': sig }, body: new URLSearchParams(params) });
  return { status: res.status, twiml: await res.text() };
}
const param = (twiml, name) => new RegExp(`<Parameter name="${name}" value="([^"]+)"`).exec(twiml)?.[1];

function twilioClient() {
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/media`);
  const got = []; const t = { ws, got };
  ws.on('message', (d) => got.push(JSON.parse(d.toString())));
  t.open = new Promise((r) => ws.on('open', r));
  t.closed = new Promise((r) => ws.on('close', r));
  t.start = (callId, sig, callSid) => { ws.send(JSON.stringify({ event: 'connected', protocol: 'Call', version: '1.0.0' })); ws.send(JSON.stringify({ event: 'start', streamSid: 'MZ' + callSid, start: { streamSid: 'MZ' + callSid, callSid, tracks: ['inbound'], mediaFormat: { encoding: 'audio/x-mulaw', sampleRate: 8000, channels: 1 }, customParameters: { callId, sig } } })); };
  t.media = (ms = 20) => { const n = 8 * ms; const pcm = Int16Array.from({ length: n }, (_, i) => Math.round(7000 * Math.sin((2 * Math.PI * 300 * i) / 8000))); ws.send(JSON.stringify({ event: 'media', media: { payload: pcm16ToMulaw(pcm).toString('base64'), track: 'inbound' } })); };
  return t;
}

test('webhook entrant : signature Twilio obligatoire, TwiML <Connect><Stream> avec paramètres signés', async () => {
  const bad = await fetch(`${base}/twilio/voice`, { method: 'POST', body: new URLSearchParams({ CallSid: 'CAx', From: '+33600000001' }) });
  assert.equal(bad.status, 403);
  const { status, twiml } = await inboundCall('+33677777777', 'CA_sig');
  assert.equal(status, 200);
  assert.match(twiml, /<Connect><Stream url="wss:\/\/agent\.example\.test\/media">/);
  assert.equal(param(twiml, 'sig'), streamSig(+param(twiml, 'callId')));
});

test('pont audio complet : Twilio µ-law 8k ⇄ Gemini PCM 16k/24k, interruption, outils, fin d\'appel', async () => {
  upsertContact({ phone: '+33677777777', name: 'Paul' });
  const { twiml } = await inboundCall('+33677777777', 'CA_e2e');
  const callId = param(twiml, 'callId');
  let gc; onConn = (c) => { gc = c; };
  const tw = twilioClient(); await tw.open; tw.start(callId, param(twiml, 'sig'), 'CA_e2e');
  await until(() => gc?.msgs.find((m) => m.setup));

  // 1) Configuration envoyée à Gemini
  const { setup } = gc.msgs.find((m) => m.setup);
  assert.match(setup.model, /^models\/.+/);
  assert.deepEqual(setup.generationConfig.responseModalities, ['AUDIO']);
  assert.ok(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName);
  assert.match(setup.systemInstruction.parts[0].text, /assistante virtuelle/);
  assert.ok(setup.tools[0].functionDeclarations.some((f) => f.name === 'end_call'));
  assert.ok(setup.tools[0].functionDeclarations.some((f) => f.name === 'book_appointment'));
  assert.ok(setup.inputAudioTranscription && setup.outputAudioTranscription);
  assert.ok(setup.realtimeInputConfig.automaticActivityDetection);
  assert.ok(setup.sessionResumption);

  // 2) Appel entrant : l'agent salue en premier (consigne texte temps réel)
  await until(() => gc.msgs.find((m) => m.realtimeInput?.text));
  gc.send({ serverContent: { outputTranscription: { text: 'Bonjour, ' } } });
  gc.send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24(100) } }] } } });
  gc.send({ serverContent: { outputTranscription: { text: 'ici Léa, assistante virtuelle.' } } });
  gc.send({ serverContent: { turnComplete: true } });
  await until(() => tw.got.filter((m) => m.event === 'media').length >= 2);
  const frames = tw.got.filter((m) => m.event === 'media');
  const bytes = frames.reduce((s, m) => s + Buffer.from(m.media.payload, 'base64').length, 0);
  assert.ok(Math.abs(bytes - 800) <= 12, `100 ms @24k → ~800 octets µ-law @8k (reçu ${bytes})`);
  assert.ok(frames.every((m) => m.streamSid === 'MZCA_e2e'));

  // 3) Audio de l'appelant → PCM 16 kHz vers Gemini
  for (let i = 0; i < 10; i++) tw.media(20);
  await until(() => gc.msgs.filter((m) => m.realtimeInput?.audio).length >= 10);
  const a = gc.msgs.find((m) => m.realtimeInput?.audio).realtimeInput.audio;
  assert.equal(a.mimeType, 'audio/pcm;rate=16000');
  assert.ok(Math.abs(Buffer.from(a.data, 'base64').length - 640) <= 8, '20 ms @16k = 640 octets');

  // 4) Interruption : l'appelant coupe la parole → Twilio reçoit « clear »
  gc.send({ serverContent: { inputTranscription: { text: 'Je voudrais un site pour ma boulangerie' } } });
  gc.send({ serverContent: { interrupted: true } });
  await until(() => tw.got.find((m) => m.event === 'clear'));

  // 5) Outils : enregistrement CRM puis fin d'appel
  gc.send({ toolCall: { functionCalls: [{ id: 'f1', name: 'save_contact_info', args: { name: 'Paul Martin', company: 'Boulangerie Martin', needs: 'site vitrine', email: 'paul@martin.fr' } }] } });
  const r1 = await until(() => gc.msgs.find((m) => m.toolResponse?.functionResponses?.[0]?.id === 'f1'));
  assert.equal(r1.toolResponse.functionResponses[0].response.output.saved, true);
  assert.equal(getContact(get('SELECT id FROM contacts WHERE phone=?', '+33677777777').id).company, 'Boulangerie Martin');

  gc.send({ toolCall: { functionCalls: [{ id: 'f2', name: 'check_availability', args: { from: '2027-03-01' } }] } });
  const r2 = await until(() => gc.msgs.find((m) => m.toolResponse?.functionResponses?.[0]?.id === 'f2'));
  assert.ok(r2.toolResponse.functionResponses[0].response.output.slots.length > 0, 'créneaux réels (agenda local)');

  gc.send({ toolCall: { functionCalls: [{ id: 'f3', name: 'transfer_call', args: { destination: 'Secrétariat' } }] } });
  const r3 = await until(() => gc.msgs.find((m) => m.toolResponse?.functionResponses?.[0]?.id === 'f3'));
  assert.match(r3.toolResponse.functionResponses[0].response.output.error, /désactivé/, 'jamais de transfert si désactivé');

  gc.send({ toolCall: { functionCalls: [{ id: 'f4', name: 'end_call', args: { outcome: 'interested', notes: 'veut un devis' } }] } });
  await until(() => gc.msgs.find((m) => m.toolResponse?.functionResponses?.[0]?.id === 'f4'));
  gc.send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24(60) } }] } } });
  gc.send({ serverContent: { outputTranscription: { text: 'Merci et à bientôt !' } } });
  gc.send({ serverContent: { turnComplete: true } });
  const mark = await until(() => tw.got.find((m) => m.event === 'mark' && /^end-/.test(m.mark.name)));
  assert.equal(twilioCalls().filter((c) => c.url.includes('/Calls/CA_e2e.json')).length, 0, 'pas de raccrochage avant la fin de la lecture audio');
  tw.ws.send(JSON.stringify({ event: 'mark', streamSid: 'MZCA_e2e', mark: { name: mark.mark.name } })); // Twilio confirme la lecture
  const hang = await until(() => twilioCalls().find((c) => c.url.includes('/Calls/CA_e2e.json')));
  assert.equal(hang.body.Status, 'completed');
  tw.ws.send(JSON.stringify({ event: 'stop', streamSid: 'MZCA_e2e' }));
  await tw.closed;

  const call = get('SELECT * FROM calls WHERE id=?', +callId);
  const transcript = JSON.parse(call.transcript);
  assert.equal(transcript[0].role, 'agent'); assert.match(transcript[0].text, /Bonjour, ici Léa/);
  assert.ok(transcript.some((t) => t.role === 'client' && /boulangerie/.test(t.text)));
  assert.equal(call.outcome, 'interested');
  assert.ok(JSON.parse(call.tool_log).some((t) => t.name === 'end_call'));
});

test('flux média refusé si la signature est invalide (pas de session Gemini)', async () => {
  const before = conns.length;
  const tw = twilioClient(); await tw.open; tw.start('999', 'forged', 'CA_forged');
  await tw.closed;
  assert.equal(conns.length, before);
});

test('reconnexion automatique Gemini : reprise de session par jeton, audio mis en tampon sans perte', async () => {
  const { twiml } = await inboundCall('+33688888888', 'CA_rec');
  const callId = param(twiml, 'callId');
  const seen = []; onConn = (c) => seen.push(c);
  const tw = twilioClient(); await tw.open; tw.start(callId, param(twiml, 'sig'), 'CA_rec');
  const c1 = await until(() => seen[0]?.msgs.find((m) => m.setup) && seen[0]);
  c1.send({ sessionResumptionUpdate: { newHandle: 'HANDLE-42', resumable: true } });
  await new Promise((r) => setTimeout(r, 60));
  c1.ws.terminate(); // coupure brutale
  await new Promise((r) => setTimeout(r, 120)); // le client détecte la coupure et prépare la reconnexion
  for (let i = 0; i < 5; i++) tw.media(20); // l'appelant continue de parler pendant la coupure
  const c2 = await until(() => seen[1]?.msgs.find((m) => m.setup) && seen[1], 6000);
  assert.equal(c2.msgs.find((m) => m.setup).setup.sessionResumption.handle, 'HANDLE-42');
  await until(() => c2.msgs.filter((m) => m.realtimeInput?.audio).length >= 5);
  c2.send({ serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: pcm24(40) } }] } } });
  await until(() => tw.got.some((m) => m.event === 'media'));
  tw.ws.send(JSON.stringify({ event: 'stop' })); await tw.closed;
});

test('transfert : autorisé seulement si activé, jamais vers le propriétaire, destinations configurées', async () => {
  patchProfile({ transfer: { enabled: true, neverTransferToOwner: true, destinations: [{ name: 'Owner', number: config.ownerPhone }, { name: 'Standard', number: '+33140000000' }] } });
  const { twiml } = await inboundCall('+33699999999', 'CA_tr');
  const callId = param(twiml, 'callId');
  let gc; onConn = (c) => { gc = c; };
  const tw = twilioClient(); await tw.open; tw.start(callId, param(twiml, 'sig'), 'CA_tr');
  await until(() => gc?.msgs.find((m) => m.setup));
  gc.send({ toolCall: { functionCalls: [{ id: 't1', name: 'transfer_call', args: { destination: 'Owner' } }] } });
  const r1 = await until(() => gc.msgs.find((m) => m.toolResponse?.functionResponses?.[0]?.id === 't1'));
  assert.match(r1.toolResponse.functionResponses[0].response.output.error, /interdit/);
  gc.send({ toolCall: { functionCalls: [{ id: 't2', name: 'transfer_call', args: { destination: 'Standard' } }] } });
  const r2 = await until(() => gc.msgs.find((m) => m.toolResponse?.functionResponses?.[0]?.id === 't2'));
  assert.equal(r2.toolResponse.functionResponses[0].response.output.ok, true);
  gc.send({ serverContent: { turnComplete: true } });
  const mark = await until(() => tw.got.find((m) => m.event === 'mark'));
  tw.ws.send(JSON.stringify({ event: 'mark', mark: { name: mark.mark.name } }));
  const t = await until(() => twilioCalls().find((c) => c.url.includes('/Calls/CA_tr.json')));
  assert.match(t.body.Twiml, /<Dial[^>]*><Number>\+33140000000<\/Number><\/Dial>/);
  tw.ws.send(JSON.stringify({ event: 'stop' })); await tw.closed;
  patchProfile({ transfer: { enabled: false, destinations: [] } });
});
