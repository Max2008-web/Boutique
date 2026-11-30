import './_env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { GeminiToTwilio, Resampler, TwilioToGemini, bufferToInt16, int16ToBuffer, mulawToPcm16, pcm16ToMulaw } from '../src/audio.js';

const tone = (freq, rate, n, amp = 8000) => Int16Array.from({ length: n }, (_, i) => Math.round(amp * Math.sin((2 * Math.PI * freq * i) / rate)));
const crossings = (a) => { let c = 0; for (let i = 1; i < a.length; i++) if (a[i - 1] < 0 !== a[i] < 0) c++; return c; };

test('µ-law : aller-retour avec faible distorsion', () => {
  const pcm = tone(440, 8000, 800);
  const back = mulawToPcm16(pcm16ToMulaw(pcm));
  let maxErr = 0;
  for (let i = 0; i < pcm.length; i++) maxErr = Math.max(maxErr, Math.abs(pcm[i] - back[i]) / Math.max(256, Math.abs(pcm[i])));
  assert.ok(maxErr < 0.08, `erreur relative ${maxErr}`);
  assert.equal(pcm16ToMulaw(Int16Array.of(0))[0], 0xff);
});

test('µ-law : valeurs de référence G.711', () => {
  assert.equal(mulawToPcm16(Buffer.from([0xff]))[0], 0);
  assert.equal(mulawToPcm16(Buffer.from([0x00]))[0], -32124);
  assert.equal(mulawToPcm16(Buffer.from([0x80]))[0], 32124);
});

test('8 kHz → 16 kHz double le nombre d\'échantillons et conserve la fréquence', () => {
  const rs = new Resampler(8000, 16000);
  const out = rs.process(tone(500, 8000, 800));
  assert.ok(Math.abs(out.length - 1600) <= 2, `len ${out.length}`);
  assert.ok(Math.abs(crossings(out) - 100) <= 3, `crossings ${crossings(out)}`);
});

test('24 kHz → 8 kHz divise par 3 et conserve la fréquence', () => {
  const out = new Resampler(24000, 8000).process(tone(500, 24000, 2400));
  assert.ok(Math.abs(out.length - 800) <= 3, `len ${out.length}`);
  assert.ok(Math.abs(crossings(out.slice(40)) - 98) <= 4, `crossings ${crossings(out.slice(40))}`); // régime transitoire du filtre ignoré
});

test('24 kHz → 8 kHz atténue les fréquences hors bande (anti-repliement)', () => {
  const rs = new Resampler(24000, 8000);
  const hi = rs.process(tone(9000, 24000, 4800, 10000));
  const rms = Math.sqrt(hi.slice(100).reduce((s, v) => s + v * v, 0) / (hi.length - 100));
  assert.ok(rms < 1200, `rms ${rms}`);
});

test('traitement par morceaux ≈ traitement d\'un bloc (continuité entre trames)', () => {
  const src = tone(700, 24000, 4800);
  const whole = new Resampler(24000, 8000).process(src);
  const rs = new Resampler(24000, 8000); const parts = [];
  for (let i = 0; i < src.length; i += 480) parts.push(...rs.process(src.subarray(i, i + 480)));
  assert.ok(Math.abs(parts.length - whole.length) <= 2);
  let diff = 0; for (let i = 5; i < Math.min(parts.length, whole.length) - 5; i++) diff = Math.max(diff, Math.abs(parts[i] - whole[i]));
  assert.ok(diff < 400, `écart max ${diff}`);
});

test('chaîne complète Twilio→Gemini→Twilio', () => {
  const mu = pcm16ToMulaw(tone(440, 8000, 1600));
  const g = new TwilioToGemini().convert(mu.toString('base64'));
  assert.equal(g.length % 2, 0);
  assert.ok(Math.abs(g.length / 2 - 3200) <= 3);
  const g24 = int16ToBuffer(new Resampler(16000, 24000).process(bufferToInt16(g)));
  const back = new GeminiToTwilio().convert(g24.toString('base64'));
  assert.ok(Math.abs(back.length - 1600) <= 6, `len ${back.length}`);
  assert.ok(Math.abs(crossings(mulawToPcm16(back).slice(40)) - 170) <= 8, `crossings ${crossings(mulawToPcm16(back).slice(40))}`);
});

test('octet impair en fin de trame Gemini est reporté, pas perdu', () => {
  const c = new GeminiToTwilio(24000);
  const buf = int16ToBuffer(tone(400, 24000, 241));
  const a = c.convert(buf.subarray(0, 481).toString('base64'));
  const b = c.convert(buf.subarray(481).toString('base64'));
  assert.ok(a.length + b.length >= 78);
});
