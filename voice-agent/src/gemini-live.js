// Client Gemini Live API (WebSocket bidirectionnel) avec reprise de session et reconnexion automatique.
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { config } from './config.js';
import { log, sleep } from './util.js';

export class GeminiLive extends EventEmitter {
  /**
   * @param {object} o {systemInstruction, tools:[{name,description,parameters}], voice, model, url, apiKey, contextSeed}
   */
  constructor(o) {
    super();
    this.o = {
      model: config.gemini.liveModel, voice: config.gemini.voice, url: config.gemini.liveUrl, apiKey: config.gemini.apiKey,
      maxReconnects: 4, ...o,
    };
    this.ws = null;
    this.ready = false;
    this.closedByUs = false;
    this.handle = null;       // jeton de reprise de session
    this.queue = [];          // audio mis en tampon pendant (re)connexion
    this.queuedBytes = 0;
    this.reconnects = 0;
    this.reconnecting = false;
    this.usage = null;
  }

  setupMessage() {
    const o = this.o;
    const setup = {
      model: o.model.startsWith('models/') ? o.model : `models/${o.model}`,
      generationConfig: {
        responseModalities: ['AUDIO'],
        temperature: o.temperature ?? 0.8,
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: o.voice } } },
      },
      systemInstruction: { parts: [{ text: o.systemInstruction }] },
      realtimeInputConfig: {
        automaticActivityDetection: {
          disabled: false,
          startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
          endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
          prefixPaddingMs: 20,
          silenceDurationMs: o.silenceMs ?? 450,
        },
        activityHandling: 'START_OF_ACTIVITY_INTERRUPTS',
      },
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      sessionResumption: this.handle ? { handle: this.handle } : {},
      contextWindowCompression: { slidingWindow: {} },
    };
    if (o.tools?.length) {
      setup.tools = [{ functionDeclarations: o.tools.map(({ name, description, parameters }) => ({ name, description, parameters })) }];
    }
    return { setup };
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${this.o.url}?key=${encodeURIComponent(this.o.apiKey)}`);
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => { if (!settled) { settled = true; try { ws.terminate(); } catch {} reject(new Error('Gemini Live: délai de connexion dépassé')); } }, 12000);
      ws.on('open', () => ws.send(JSON.stringify(this.setupMessage())));
      ws.on('message', (data) => {
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg.setupComplete && !settled) {
          settled = true; clearTimeout(timer);
          this.ready = true;
          this.flush();
          resolve();
          this.emit('ready');
          return;
        }
        this.onMessage(msg);
      });
      ws.on('error', (e) => { log.warn('Gemini Live erreur WS:', e.message); if (!settled) { settled = true; clearTimeout(timer); reject(e); } });
      ws.on('close', (code, reason) => {
        this.ready = false;
        clearTimeout(timer);
        if (!settled) { settled = true; reject(new Error(`Gemini Live fermé (${code}) ${reason}`)); return; }
        if (ws !== this.ws) return; // ancienne connexion remplacée
        if (this.closedByUs) { this.emit('close', { code, reason: String(reason) }); return; }
        log.warn(`Gemini Live fermé (${code}) ${reason} — tentative de reconnexion`);
        this.reconnect();
      });
    });
  }

  onMessage(msg) {
    if (msg.sessionResumptionUpdate?.newHandle) this.handle = msg.sessionResumptionUpdate.newHandle;
    if (msg.usageMetadata) this.usage = msg.usageMetadata;
    if (msg.goAway) { this.emit('goAway', msg.goAway); this.reconnect(true); return; }
    if (msg.toolCall?.functionCalls) this.emit('toolCall', msg.toolCall.functionCalls);
    if (msg.toolCallCancellation) this.emit('toolCancel', msg.toolCallCancellation.ids || []);
    const sc = msg.serverContent;
    if (!sc) return;
    if (sc.interrupted) this.emit('interrupted');
    if (sc.inputTranscription?.text) this.emit('inputText', sc.inputTranscription.text);
    if (sc.outputTranscription?.text) this.emit('outputText', sc.outputTranscription.text);
    for (const p of sc.modelTurn?.parts || []) {
      if (p.inlineData?.data) this.emit('audio', p.inlineData.data, p.inlineData.mimeType);
    }
    if (sc.turnComplete) this.emit('turnComplete');
  }

  async reconnect(graceful = false) {
    if (this.reconnecting || this.closedByUs) return;
    this.reconnecting = true;
    this.ready = false;
    const old = this.ws;
    for (let i = 0; i < this.o.maxReconnects && !this.closedByUs; i++) {
      this.reconnects++;
      try {
        await sleep(graceful ? 0 : 250 * 2 ** i);
        await this.connect();
        if (!this.handle && this.o.contextSeed) this.seedContext();
        try { if (graceful && old && old !== this.ws) old.close(); } catch {}
        this.reconnecting = false;
        this.emit('reconnected', { viaHandle: !!this.handle });
        return;
      } catch (e) { log.warn(`Reconnexion Gemini ${i + 1} échouée:`, e.message); }
    }
    this.reconnecting = false;
    if (!this.closedByUs) this.emit('fatal', new Error('Gemini Live indisponible'));
  }

  seedContext() {
    const text = typeof this.o.contextSeed === 'function' ? this.o.contextSeed() : this.o.contextSeed;
    if (!text) return;
    this.send({ clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: false } });
  }

  send(obj) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  /** Audio PCM16 16 kHz (Buffer). Mis en tampon (≤ 4 s) pendant une reconnexion. */
  sendAudio(buf) {
    if (!this.ready || this.ws?.readyState !== WebSocket.OPEN) {
      this.queue.push(buf); this.queuedBytes += buf.length;
      while (this.queuedBytes > 16000 * 2 * 4 && this.queue.length) this.queuedBytes -= this.queue.shift().length;
      return;
    }
    this.send({ realtimeInput: { audio: { data: buf.toString('base64'), mimeType: 'audio/pcm;rate=16000' } } });
  }

  flush() {
    const q = this.queue; this.queue = []; this.queuedBytes = 0;
    for (const b of q) this.sendAudio(b);
  }

  /** Texte en temps réel (consignes de scène, relance après silence…). */
  sendText(text) {
    this.send({ realtimeInput: { text } });
  }

  sendToolResponse(functionResponses) {
    this.send({ toolResponse: { functionResponses } });
  }

  close() {
    this.closedByUs = true;
    this.ready = false;
    try { this.ws?.close(); } catch {}
    setTimeout(() => { try { this.ws?.terminate(); } catch {} }, 1500).unref();
  }
}
