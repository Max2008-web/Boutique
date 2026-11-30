// Conversion audio temps réel : Twilio (µ-law 8 kHz) <-> Gemini Live (PCM16 16 kHz entrée, 24 kHz sortie).

const BIAS = 0x84;
const CLIP = 32635;

const DECODE = new Int16Array(256);
for (let i = 0; i < 256; i++) {
  const u = ~i & 0xff;
  const sign = u & 0x80;
  const exp = (u >> 4) & 7;
  const mant = u & 0x0f;
  const s = (((mant << 3) + BIAS) << exp) - BIAS;
  DECODE[i] = sign ? -s : s;
}

function encodeSample(sample) {
  const sign = (sample >> 8) & 0x80;
  if (sign) sample = -sample;
  if (sample > CLIP) sample = CLIP;
  sample += BIAS;
  let exp = 7;
  for (let mask = 0x4000; (sample & mask) === 0 && exp > 0; exp--, mask >>= 1);
  const mant = (sample >> (exp + 3)) & 0x0f;
  return ~(sign | (exp << 4) | mant) & 0xff;
}
const ENCODE = new Uint8Array(65536);
for (let i = 0; i < 65536; i++) ENCODE[i] = encodeSample(i - 32768);

export function mulawToPcm16(buf) {
  const out = new Int16Array(buf.length);
  for (let i = 0; i < buf.length; i++) out[i] = DECODE[buf[i]];
  return out;
}

export function pcm16ToMulaw(pcm) {
  const out = Buffer.allocUnsafe(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = ENCODE[pcm[i] + 32768];
  return out;
}

export function bufferToInt16(buf) {
  const n = buf.length >> 1;
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(i * 2);
  return out;
}

export function int16ToBuffer(pcm) {
  const out = Buffer.allocUnsafe(pcm.length * 2);
  for (let i = 0; i < pcm.length; i++) out.writeInt16LE(pcm[i], i * 2);
  return out;
}

/** Rééchantillonneur en flux : filtre passe-bas (si décimation) + interpolation linéaire. */
export class Resampler {
  constructor(fromRate, toRate) {
    this.step = fromRate / toRate;
    this.pos = 0;
    this.tail = new Float32Array(0);
    this.taps = null;
    this.hist = null;
    if (toRate < fromRate) {
      const N = 41;
      const fc = (0.45 * toRate) / fromRate;
      const h = new Float32Array(N);
      let sum = 0;
      for (let k = 0; k < N; k++) {
        const x = k - (N - 1) / 2;
        const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
        h[k] = sinc * (0.54 - 0.46 * Math.cos((2 * Math.PI * k) / (N - 1)));
        sum += h[k];
      }
      for (let k = 0; k < N; k++) h[k] /= sum;
      this.taps = h;
      this.hist = new Float32Array(N - 1);
    }
  }

  process(input) {
    let x = Float32Array.from(input);
    if (this.taps) {
      const N = this.taps.length;
      const ext = new Float32Array(this.hist.length + x.length);
      ext.set(this.hist, 0);
      ext.set(x, this.hist.length);
      const y = new Float32Array(x.length);
      for (let n = 0; n < x.length; n++) {
        let acc = 0;
        for (let k = 0; k < N; k++) acc += this.taps[k] * ext[n + N - 1 - k];
        y[n] = acc;
      }
      this.hist = ext.slice(ext.length - (N - 1));
      x = y;
    }
    const buf = new Float32Array(this.tail.length + x.length);
    buf.set(this.tail, 0);
    buf.set(x, this.tail.length);
    const out = [];
    let pos = this.pos;
    while (pos + 1 < buf.length) {
      const i = Math.floor(pos);
      const f = pos - i;
      const v = buf[i] * (1 - f) + buf[i + 1] * f;
      out.push(v > 32767 ? 32767 : v < -32768 ? -32768 : Math.round(v));
      pos += this.step;
    }
    const drop = Math.min(Math.floor(pos), buf.length);
    this.tail = buf.slice(drop);
    this.pos = pos - drop;
    return Int16Array.from(out);
  }
}

/** Twilio (base64 µ-law 8k) -> Buffer PCM16 16 kHz pour Gemini. */
export class TwilioToGemini {
  constructor() { this.rs = new Resampler(8000, 16000); }
  convert(base64Payload) {
    const pcm8 = mulawToPcm16(Buffer.from(base64Payload, 'base64'));
    return int16ToBuffer(this.rs.process(pcm8));
  }
}

/** Gemini (base64 PCM16 24 kHz) -> Buffer µ-law 8k pour Twilio. */
export class GeminiToTwilio {
  constructor(fromRate = 24000) { this.rate = fromRate; this.rs = new Resampler(fromRate, 8000); this.carry = null; }
  convert(base64Pcm) {
    let buf = Buffer.from(base64Pcm, 'base64');
    if (this.carry) { buf = Buffer.concat([this.carry, buf]); this.carry = null; }
    if (buf.length & 1) { this.carry = buf.subarray(buf.length - 1); buf = buf.subarray(0, buf.length - 1); }
    return pcm16ToMulaw(this.rs.process(bufferToInt16(buf)));
  }
}

export const rateFromMime = (mime, d = 24000) => {
  const m = /rate=(\d+)/.exec(mime || '');
  return m ? +m[1] : d;
};
