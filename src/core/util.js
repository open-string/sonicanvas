import { randomBytes } from 'node:crypto';

export function id(prefix) {
  return `${prefix}_${randomBytes(5).toString('hex')}`;
}

export function clamp(v, lo, hi) {
  const n = Number(v);
  if (!Number.isFinite(n)) return lo;
  return Math.min(hi, Math.max(lo, n));
}

/** Generate an interleaved Float32 sine tone buffer. */
export function tone({ freq = 440, ms = 1000, channels = 2, rate = 48000, amp = 0.9 } = {}) {
  const frames = Math.max(1, Math.round((rate * ms) / 1000));
  const data = new Float32Array(frames * channels);
  const w = (2 * Math.PI * freq) / rate;
  for (let f = 0; f < frames; f++) {
    const s = Math.sin(w * f) * amp;
    for (let c = 0; c < channels; c++) data[f * channels + c] = s;
  }
  return { channels, frames, data, rate };
}

/** Per-channel RMS and peak, plus overall RMS. */
export function analyze(buffer) {
  const { channels = 1, frames = 0, data } = buffer || {};
  if (!data || frames === 0 || channels === 0) {
    return { rms: new Array(channels || 1).fill(0), peak: new Array(channels || 1).fill(0), overall: 0 };
  }
  const rms = new Array(channels).fill(0);
  const peak = new Array(channels).fill(0);
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < channels; c++) {
      const s = data[f * channels + c];
      rms[c] += s * s;
      const a = Math.abs(s);
      if (a > peak[c]) peak[c] = a;
    }
  }
  for (let c = 0; c < channels; c++) rms[c] = Math.sqrt(rms[c] / frames);
  const overall = Math.sqrt(rms.reduce((acc, r) => acc + r * r, 0) / channels);
  return { rms, peak, overall };
}

export function dbStr(linear) {
  if (linear <= 0) return '-∞ dB';
  const db = 20 * Math.log10(linear);
  return `${db >= 0 ? '+' : ''}${db.toFixed(1)} dB`;
}

export function nowMs() {
  return Date.now();
}
