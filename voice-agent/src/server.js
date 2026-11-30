// Serveur : webhooks Twilio (signés), WebSocket Media Streams, API d'administration, page de devis, Stripe.
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { config, missingConfig } from './config.js';
import { apiRouter } from './api.js';
import { CallSession } from './call-session.js';
import { createInboundCall, getCall, inboundAllowed, onAnsweredBy, onTwilioStatus, recoverCalls } from './calls.js';
import { startCampaignEngine } from './campaigns.js';
import { isStopped } from './compliance.js';
import { findContactByPhone, getContact } from './crm.js';
import { run } from './db.js';
import { ensureMaintenance } from './handlers.js';
import { handleOwnerMessage } from './owner.js';
import { handleStripeEvent, paymentInstructions, verifyStripeSignature } from './payments.js';
import { getProfile } from './profile.js';
import { getQuoteByToken, renderQuoteHtml } from './quotes.js';
import { startScheduler } from './scheduler.js';
import { handleInboundSms } from './sms-agent.js';
import { emptyTwiml, sayHangupTwiml, streamTwiml, validateTwilioRequest } from './twilio.js';
import { notifyOwner } from './messaging.js';
import { log, normalizePhone, safeEqual } from './util.js';
import { audit } from './db.js';
import { handleLead, initWebhooks } from './webhooks.js';
import { bootstrap } from './bootstrap.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const xml = (res, body) => res.type('text/xml').send(body);

function twilioOnly(req, res, next) {
  if (validateTwilioRequest(req)) return next();
  log.warn(`Webhook Twilio rejeté (signature invalide) ${req.originalUrl}`);
  res.status(403).send('Forbidden');
}

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
    next();
  });

  app.get('/health', (req, res) => res.json({ ok: true, stopped: isStopped() }));

  app.post('/stripe/webhook', express.raw({ type: '*/*' }), (req, res) => {
    const raw = req.body.toString('utf8');
    if (!verifyStripeSignature(raw, req.get('stripe-signature'))) return res.status(400).send('bad signature');
    try { handleStripeEvent(JSON.parse(raw)); res.json({ received: true }); } catch (e) { log.error('stripe', e); res.status(500).end(); }
  });

  app.use(express.urlencoded({ extended: false }));
  app.use(express.json({ limit: '2mb' }));

  // ---- Twilio : appel entrant ----
  app.post('/twilio/voice', twilioOnly, (req, res) => {
    if (!inboundAllowed()) return xml(res, sayHangupTwiml('Ce service est momentanément indisponible. Merci de rappeler ultérieurement.'));
    const call = createInboundCall({ callSid: req.body.CallSid, from: req.body.From, to: req.body.To });
    audit('system', 'call.inbound', { callId: call.id });
    xml(res, streamTwiml(call.id));
  });

  // ---- Twilio : appel sortant décroché ----
  app.post('/twilio/voice/outbound', twilioOnly, (req, res) => {
    const call = getCall(+req.query.callId);
    if (!call || isStopped()) return xml(res, sayHangupTwiml('Au revoir.'));
    xml(res, streamTwiml(call.id));
  });

  app.post('/twilio/status', twilioOnly, (req, res) => {
    try { onTwilioStatus({ callId: +req.query.callId || undefined, callSid: req.body.CallSid, status: req.body.CallStatus, duration: req.body.CallDuration }); } catch (e) { log.error('status', e); }
    res.status(204).end();
  });

  app.post('/twilio/amd', twilioOnly, (req, res) => {
    try { onAnsweredBy({ callId: +req.query.callId || undefined, callSid: req.body.CallSid, answeredBy: req.body.AnsweredBy }); } catch (e) { log.error('amd', e); }
    res.status(204).end();
  });

  // ---- Twilio : SMS entrant (propriétaire = reprogrammation ; autres = clients/prospects) ----
  app.post('/twilio/sms', twilioOnly, (req, res) => {
    xml(res, emptyTwiml());
    const from = normalizePhone(req.body.From, config.defaultCountry);
    const body = String(req.body.Body || '').trim();
    setImmediate(async () => {
      try {
        if (config.ownerPhone && from === config.ownerPhone) {
          let text = body;
          if (config.ownerPin && !/^(stop|arr[eê]t)/i.test(text)) {
            if (!text.startsWith(config.ownerPin)) { await notifyOwner('🔒 Code PIN requis : commencez votre message par votre PIN.'); return; }
            text = text.slice(config.ownerPin.length).replace(/^[\s:,-]+/, '');
          }
          await notifyOwner(await handleOwnerMessage(text, { channel: 'sms' }));
        } else await handleInboundSms({ from: req.body.From, body, sid: req.body.MessageSid });
      } catch (e) { log.error('sms entrant', e); }
    });
  });

  app.post('/twilio/sms-status', twilioOnly, (req, res) => {
    if (req.body.MessageSid) run('UPDATE messages SET status=? WHERE sid=?', req.body.MessageStatus, req.body.MessageSid);
    res.status(204).end();
  });

  // ---- Page de devis publique (jeton aléatoire non devinable) ----
  app.get('/q/:token', (req, res) => {
    const q = getQuoteByToken(req.params.token);
    if (!q) return res.status(404).send('Devis introuvable');
    res.type('html').send(renderQuoteHtml(q, getContact(q.contact_id), paymentInstructions(q)));
  });

  app.post('/hooks/lead', handleLead);
  app.use('/api', apiRouter());
  app.use(express.static(path.join(here, '..', 'public')));
  return app;
}

export function attachMediaServer(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url, 'http://x').pathname !== '/media') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      const s = new CallSession(ws);
      ws.on('message', (d) => s.onTwilio(d));
      ws.on('close', () => s.close('ws-close'));
      ws.on('error', () => s.close('ws-error'));
    });
  });
  return wss;
}

export function startServer() {
  const app = createApp();
  const server = http.createServer(app);
  attachMediaServer(server);
  getProfile(); // initialise la configuration versionnée
  const m = missingConfig();
  if (m.length) log.warn(`Configuration incomplète (${m.join(', ')}). Lancez « npm run doctor ».`);
  const recovered = recoverCalls();
  if (recovered) log.info(`${recovered} appel(s) interrompu(s) finalisé(s)`);
  initWebhooks();
  startScheduler();
  startCampaignEngine();
  setInterval(() => { try { recoverCalls(getProfile().calling.maxCallMinutes + 5); } catch (e) { log.error('recoverCalls', e); } }, 60000).unref();
  ensureMaintenance();
  server.listen(config.port, '0.0.0.0', () => {
    log.info(`Agent vocal prêt sur le port ${config.port} — ${config.publicUrl || '(PUBLIC_URL non défini)'}`);
    bootstrap().then((r) => log.info(`Démarrage : ${JSON.stringify(r)}`));
  });
  const shutdown = () => { log.info('Arrêt propre…'); server.close(); setTimeout(() => process.exit(0), 1500).unref(); };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) startServer();
void findContactByPhone; void safeEqual;
