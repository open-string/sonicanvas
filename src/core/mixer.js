import { effectiveMap } from './model.js';

/**
 * Accumulate one source's audio into a device bus (interleaved Float32).
 *
 * Semantics:
 *  - gain = muted ? 0 : volume
 *  - mono averages all input channels into one signal, routed to every
 *    connected device channel from the channel map
 *  - otherwise source channel c routes to device channel map[c] (-1 = dropped)
 *  - buffers run at 32-bit float headroom, no hard clipping (CoreAudio-style)
 */
export function mixSourceIntoBus(bus, deviceChannels, frames, source, input) {
  if (!input || input.frames === 0 || !input.data) return;
  const gain = source.muted ? 0 : source.volume;
  if (gain === 0) return;
  const map = effectiveMap(source, deviceChannels);
  const inCh = input.channels || 1;

  if (source.mono) {
    for (const dc of map) {
      for (let f = 0; f < frames; f++) {
        let s = 0;
        for (let c = 0; c < inCh; c++) s += input.data[f * inCh + c];
        bus[f * deviceChannels + dc] += (s / inCh) * gain;
      }
    }
    return;
  }

  for (let c = 0; c < map.length; c++) {
    const dc = map[c];
    if (dc < 0) continue;
    const srcCh = Math.min(c, inCh - 1);
    const base = srcCh;
    for (let f = 0; f < frames; f++) {
      bus[f * deviceChannels + dc] += input.data[f * inCh + base] * gain;
    }
  }
}

export function makeBus(deviceChannels, frames) {
  return new Float32Array(frames * deviceChannels);
}

export function applyGain(bus, channels, frames, gain) {
  if (gain === 1) return bus;
  for (let i = 0; i < bus.length; i++) bus[i] *= gain;
  return bus;
}
