// Pont temps réel Twilio Media Streams <-> Gemini Live : conversion audio, interruptions, outils, transfert, fin d'appel.
import { audit, run } from './db.js';
import { GeminiToTwilio, TwilioToGemini, rateFromMime } from './audio.js';
import { buildAgentTools, toDeclarations } from './agent-tools.js';
import { config } from './config.js';
import { getCall, markAnswered, sessions, hangup, finalizeCall } from './calls.js';
import { setDnc, getContact, getGlobalMemories, getMemories, knowledgeForPrompt } from './crm.js';
import { GeminiLive } from './gemini-live.js';
import { buildCallPrompt, getProfile } from './profile.js';
import { redirectCallTwiml, dialTwiml, streamSig } from './twilio.js';
import { log, nowIso, normalizePhone, safeEqual, truncate } from './util.js';
import { getCampaign } from './campaigns.js';
import { isStopped } from './compliance.js';

const CHUNK = 640; // 80 ms de µ-law 8 kHz par trame envoyée à Twilio
const TOOL_TIMEOUT_MS = 12000;

export class CallSession {
  constructor(ws) {
    this.ws = ws;
    this.streamSid = null;
    this.callSid = null;
    this.call = null;
    this.contact = null;
    this.gemini = null;
    this.toTwilio = new GeminiToTwilio();
    this.fromTwilio = new TwilioToGemini();
    this.transcript = [];
    this.toolLog = [];
    this.lastRole = null;
    this.outcome = null;
    this.outcomeNotes = '';
    this.ending = null;       // {kind:'hangup'|'transfer', fn}
    this.endTimer = null;
    this.timers = [];
    this.closed = false;
    this.lastActivity = Date.now();
    this.prompts = 0;
    this.markSeq = 0;
    this.heard = false;
  }

  send(obj) { if (this.ws.readyState === 1) this.ws.send(JSON.stringify(obj)); }

  async onTwilio(raw) {
    let m; try { m = JSON.parse(raw.toString()); } catch { return; }
    switch (m.event) {
      case 'start': return this.onStart(m).catch((e) => { log.error('Démarrage session', e); this.fail(); });
      case 'media': return this.onMedia(m);
      case 'mark': return this.onMark(m);
      case 'stop': return this.close('twilio-stop');
      default:
    }
  }

  async onStart(m) {
    const p = m.start.customParameters || {};
    const callId = Number(p.callId);
    if (!callId || !safeEqual(p.sig, streamSig(callId))) { log.warn('Flux média refusé (signature invalide)'); this.ws.close(); return; }
    this.streamSid = m.start.streamSid;
    this.callSid = m.start.callSid;
    this.call = getCall(callId);
    if (!this.call) { this.ws.close(); return; }
    this.callId = callId;
    sessions.set(callId, this);
    markAnswered(callId);
    this.contact = this.call.contact_id ? getContact(this.call.contact_id) : null;
    const profile = getProfile();
    const campaign = this.call.campaign_id ? getCampaign(this.call.campaign_id) : null;
    const memories = [
      ...getGlobalMemories(3).map((x) => ({ ...x, content: `[général] ${x.content}` })),
      ...(this.contact ? getMemories(this.contact.id, 8) : []),
    ];
    const prompt = buildCallPrompt({ profile, contact: this.contact, memories, knowledge: knowledgeForPrompt(), campaign, call: this.call });
    this.tools = this.buildTools();
    this.gemini = new GeminiLive({
      systemInstruction: prompt,
      tools: toDeclarations(this.tools),
      voice: profile.voice.name || config.gemini.voice,
      contextSeed: () => `[Reprise technique après coupure] Voici les derniers échanges de l'appel en cours :\n${this.transcript.slice(-12).map((t) => `${t.role === 'agent' ? 'Toi' : 'Interlocuteur'} : ${t.text}`).join('\n')}\nContinue naturellement sans te re-présenter.`,
    });
    this.wire();
    await this.gemini.connect();
    this.startTimers(profile);
    if (this.call.direction === 'inbound') {
      this.gemini.sendText('[Système] L’appelant vient de se connecter. Accueille-le maintenant : présente-toi comme assistante virtuelle IA et demande comment tu peux l’aider.');
    } else {
      this.later(4000, () => {
        if (!this.heard && !this.closed) this.gemini.sendText('[Système] La personne a décroché mais n’a encore rien dit. Dis « Allô ? », présente-toi comme assistante virtuelle IA, et indique brièvement la raison de ton appel.');
      });
    }
    log.info(`Appel #${callId} connecté (${this.call.direction}) ${this.contact?.phone || 'anonyme'}`);
  }

  wire() {
    const g = this.gemini;
    g.on('audio', (b64, mime) => {
      const rate = rateFromMime(mime);
      if (this.toTwilio.rate !== rate) this.toTwilio = new GeminiToTwilio(rate);
      const mu = this.toTwilio.convert(b64);
      for (let i = 0; i < mu.length; i += CHUNK) {
        this.send({ event: 'media', streamSid: this.streamSid, media: { payload: mu.subarray(i, i + CHUNK).toString('base64') } });
      }
      this.speaking = true;
    });
    g.on('interrupted', () => { this.send({ event: 'clear', streamSid: this.streamSid }); this.speaking = false; this.lastRole = null; });
    g.on('turnComplete', () => {
      this.speaking = false; this.lastRole = null; this.lastActivity = Date.now(); this.persist();
      if (this.ending) { const name = `end-${++this.markSeq}`; this.endMark = name; this.send({ event: 'mark', streamSid: this.streamSid, mark: { name } }); }
    });
    g.on('inputText', (t) => { this.heard = true; this.lastActivity = Date.now(); this.prompts = 0; this.addText('client', t); });
    g.on('outputText', (t) => this.addText('agent', t));
    g.on('toolCall', (calls) => this.onToolCalls(calls));
    g.on('reconnected', (i) => log.info(`Gemini reconnecté (reprise de session: ${i.viaHandle})`));
    g.on('fatal', () => { log.error('Gemini Live indisponible : fin de l’appel'); this.fail(); });
  }

  persist() {
    if (!this.callId) return;
    try { run('UPDATE calls SET transcript=?, tool_log=? WHERE id=?', JSON.stringify(this.transcript), JSON.stringify(this.toolLog), this.callId); } catch (e) { log.warn('persist', e.message); }
  }

  addText(role, text) {
    if (!text) return;
    const last = this.transcript[this.transcript.length - 1];
    if (last && this.lastRole === role) last.text += text;
    else this.transcript.push({ role, text, t: nowIso() });
    this.lastRole = role;
  }

  onMedia(m) {
    if (!this.gemini) return;
    this.gemini.sendAudio(this.fromTwilio.convert(m.media.payload));
  }

  onMark(m) {
    if (this.ending && m.mark?.name === this.endMark) this.later(350, () => this.runEnding());
  }

  buildTools() {
    const ctx = { callId: this.callId, channel: 'voice', getContact: () => this.contact, setContact: (c) => { this.contact = c; if (c && !this.call.contact_id) { run('UPDATE calls SET contact_id=? WHERE id=?', c.id, this.callId); this.call.contact_id = c.id; } } };
    const live = [
      {
        name: 'end_call',
        description: 'Termine l’appel après un au revoir. À appeler à la fin de TOUTE conversation, ou immédiatement si répondeur détecté.',
        parameters: { type: 'object', properties: {
          outcome: { type: 'string', description: 'interested | not_interested | callback | appointment_booked | sale | wrong_number | voicemail | no_decision | other' },
          notes: { type: 'string', description: 'Notes sur l’issue de l’appel' },
        }, required: ['outcome'] },
        handler: async ({ outcome, notes }) => {
          this.outcome = outcome; this.outcomeNotes = notes || '';
          this.beginEnding(() => this.doHangup(), outcome === 'voicemail' ? 800 : 9000);
          return { ok: true, message: 'Dites au revoir chaleureusement maintenant si ce n’est pas déjà fait ; l’appel se terminera ensuite.' };
        },
      },
      {
        name: 'transfer_call',
        description: 'Transfère l’appel vers un professionnel humain (uniquement si le transfert est activé).',
        parameters: { type: 'object', properties: { destination: { type: 'string', description: 'Nom de la destination autorisée' }, reason: { type: 'string' } }, required: ['destination'] },
        handler: async ({ destination, reason }) => {
          const t = getProfile().transfer;
          if (!t.enabled) return { ok: false, error: 'Le transfert vers un humain est désactivé. Poursuivez vous-même l’échange ou utilisez request_owner_approval.' };
          const d = t.destinations.find((x) => x.name.toLowerCase() === String(destination).toLowerCase()) || (t.destinations.length === 1 ? t.destinations[0] : null);
          if (!d) return { ok: false, error: `Destination inconnue. Disponibles : ${t.destinations.map((x) => x.name).join(', ')}` };
          const num = normalizePhone(d.number, config.defaultCountry);
          if (!num) return { ok: false, error: 'Numéro de destination invalide' };
          if (t.neverTransferToOwner && config.ownerPhone && num === config.ownerPhone) return { ok: false, error: 'Transfert vers le propriétaire interdit.' };
          this.outcome = 'transferred'; this.outcomeNotes = `Transfert vers ${d.name}${reason ? ' : ' + reason : ''}`;
          audit('agent', 'call.transfer', { callId: this.callId, to: d.name });
          this.beginEnding(async () => { await redirectCallTwiml(this.callSid, dialTwiml(num)); }, 7000);
          return { ok: true, message: `Annoncez au client que vous le transférez vers ${d.name}, brièvement.` };
        },
      },
    ];
    return [...buildAgentTools(ctx), ...live];
  }

  beginEnding(fn, fallbackMs) {
    this.ending = { fn };
    clearTimeout(this.endTimer);
    this.endTimer = setTimeout(() => this.runEnding(), fallbackMs);
  }

  async runEnding() {
    const e = this.ending; if (!e || e.ran) return;
    e.ran = true; clearTimeout(this.endTimer);
    try { await e.fn(); } catch (err) { log.error('fin d’appel', err.message); await this.doHangup(); }
  }

  async doHangup() { await hangup(this.callId, 'agent'); setTimeout(() => this.close('hangup'), 1500); }

  async onToolCalls(calls) {
    const responses = [];
    for (const fc of calls) {
      const tool = this.tools.find((t) => t.name === fc.name);
      let out;
      const t0 = Date.now();
      try {
        if (!tool) throw new Error(`Outil inconnu : ${fc.name}`);
        out = await Promise.race([tool.handler(fc.args || {}), new Promise((_, rej) => setTimeout(() => rej(new Error('délai dépassé')), TOOL_TIMEOUT_MS))]);
      } catch (e) { out = { error: e.message }; }
      this.toolLog.push({ t: nowIso(), name: fc.name, args: fc.args, result: out, ms: Date.now() - t0 });
      responses.push({ id: fc.id, name: fc.name, response: { output: out } });
    }
    this.gemini?.sendToolResponse(responses);
  }

  onAnsweredBy(v) {
    if (this.closed) return;
    if (/^(machine|fax)/.test(v)) {
      const p = getProfile();
      if (p.calling.leaveVoicemail && v === 'machine_end_beep') this.gemini?.sendText('[Système] Répondeur détecté, le bip est passé : laisse un message de 15 secondes maximum, puis end_call(outcome="voicemail").');
      else { this.outcome = 'voicemail'; this.doHangup(); }
    }
  }

  later(ms, fn) { const t = setTimeout(() => { if (!this.closed) fn(); }, ms); this.timers.push(t); return t; }

  startTimers(profile) {
    const max = profile.calling.maxCallMinutes * 60000;
    this.later(max, () => { this.gemini?.sendText('[Système] Durée maximale atteinte : conclus poliment en quelques secondes puis appelle end_call.'); this.beginEnding(() => this.doHangup(), 40000); });
    const iv = setInterval(() => {
      if (this.closed) return clearInterval(iv);
      if (isStopped()) { this.outcome = this.outcome || 'stopped'; this.doHangup(); return; }
      const idle = Date.now() - this.lastActivity;
      if (!this.speaking && idle > 20000 && this.prompts === 0 && this.heard) { this.prompts = 1; this.gemini?.sendText('[Système] Silence prolongé : demande poliment si l’interlocuteur est toujours là.'); }
      else if (!this.speaking && idle > 45000 && this.prompts >= 1) { this.outcome = this.outcome || 'no_decision'; this.doHangup(); }
    }, 3000);
    this.timers.push(iv);
  }

  fail() { try { this.send({ event: 'clear', streamSid: this.streamSid }); } catch {} this.doHangup(); }

  close(reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.timers.forEach((t) => { clearTimeout(t); clearInterval(t); });
    clearTimeout(this.endTimer);
    try { this.gemini?.close(); } catch {}
    try { this.ws.close(); } catch {}
    if (this.callId) {
      this.persist();
      if (this.outcomeNotes) run('UPDATE calls SET summary=COALESCE(summary, ?) WHERE id=?', truncate(this.outcomeNotes, 500), this.callId);
      if (this.outcome) run('UPDATE calls SET outcome=? WHERE id=? AND outcome IS NULL', this.outcome, this.callId);
      if (this.contact && this.outcome === 'dnc') setDnc(this.contact.id);
      // Filet : si le rappel de statut Twilio n'arrive pas, on finalise nous-mêmes.
      setTimeout(() => finalizeCall(this.callId, { status: 'completed' }), 25000).unref?.();
      sessions.delete(this.callId);
    }
    log.info(`Session appel #${this.callId} fermée (${reason})`);
  }
}
