import { writeFileSync, readFileSync } from 'node:fs';

/** Write a 16-bit PCM WAV file from interleaved Float32 samples. */
export function writeWav(file, { channels, rate = 48000, frames, data }) {
  const nFrames = frames ?? Math.floor(data.length / channels);
  const bytesPerSample = 2;
  const dataSize = nFrames * channels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * channels * bytesPerSample, 28);
  buf.writeUInt16LE(channels * bytesPerSample, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  let off = 44;
  const max = Math.min(nFrames * channels, data.length);
  for (let i = 0; i < max; i++) {
    const s = Math.max(-1, Math.min(1, data[i]));
    buf.writeInt16LE(Math.round(s * 32767), off);
    off += 2;
  }
  writeFileSync(file, buf);
  return { file, channels, rate, frames: nFrames, ms: Math.round((nFrames / rate) * 1000) };
}

/** Parse a WAV header (16-bit PCM or float32) — returns {channels, rate, frames, data: Float32Array}. */
export function readWav(file) {
  const buf = readFileSync(file);
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('not a WAV file');
  }
  let off = 12;
  let channels = 0, rate = 0, bits = 0, fmt = 1, dataOff = 0, dataLen = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'fmt ') {
      fmt = buf.readUInt16LE(off + 8);
      channels = buf.readUInt16LE(off + 10);
      rate = buf.readUInt32LE(off + 12);
      bits = buf.readUInt16LE(off + 22);
    } else if (id === 'data') {
      dataOff = off + 8;
      dataLen = Math.min(size, buf.length - dataOff);
      break;
    }
    off += 8 + size + (size % 2);
  }
  if (!channels || !dataLen) throw new Error('bad WAV');
  const bytesPerSample = bits / 8;
  const frames = Math.floor(dataLen / (channels * bytesPerSample));
  const data = new Float32Array(frames * channels);
  for (let i = 0; i < data.length; i++) {
    if (fmt === 3) data[i] = buf.readFloatLE(dataOff + i * 4);
    else data[i] = buf.readInt16LE(dataOff + i * 2) / 32768;
  }
  return { channels, rate, frames, data };
}
