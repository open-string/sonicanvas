import { id, clamp } from './util.js';

export const MAX_CHANNELS = 64;
export const SOURCE_KINDS = ['input', 'application', 'virtual-device'];

/**
 * Virtual audio device — a container of sources
 * (input devices / applications / other virtual devices) mixed into a
 * multi-channel stream, plus hardware outputs and a monitor path.
 */
export function createDevice({ name, channels = 2 } = {}) {
  const n = String(name || '').trim();
  if (!n) throw new Error('device name is required');
  const ch = Math.round(Number(channels));
  if (!Number.isInteger(ch) || ch < 1 || ch > MAX_CHANNELS) {
    throw new Error(`channels must be an integer between 1 and ${MAX_CHANNELS}`);
  }
  return {
    id: id('vd'),
    name: n,
    channels: ch,
    enabled: true,
    sources: [],
    outputs: [],
    monitor: { deviceId: null, volume: 1, muted: false },
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

export function createSource(spec) {
  const kind = spec.kind;
  if (!SOURCE_KINDS.includes(kind)) throw new Error(`source kind must be one of ${SOURCE_KINDS.join(', ')}`);
  let ref;
  if (kind === 'input') {
    const dev = spec.device || spec.input;
    if (!dev) throw new Error('input source requires a device (id or name)');
    ref = typeof dev === 'string' ? { id: dev, name: spec.name || dev } : { id: dev.id, name: dev.name };
  } else if (kind === 'application') {
    const app = spec.app || spec.name;
    if (!app) throw new Error('application source requires an app name');
    ref = { id: `app:${app}`, name: app };
    if (spec.pid !== undefined && spec.pid !== null) ref.pid = Number(spec.pid);
    if (spec.muteOriginal !== undefined) ref.muteOriginal = !!spec.muteOriginal;
  } else {
    const vd = spec.virtualDevice || spec.virtual || spec.device;
    if (!vd) throw new Error('virtual-device source requires a device id');
    ref = typeof vd === 'string' ? { id: vd, name: spec.name || vd } : { id: vd.id, name: vd.name };
  }
  const channels = clamp(spec.channels ?? 2, 1, MAX_CHANNELS);
  const src = {
    id: id('src'),
    kind,
    ref,
    channels: Math.round(channels),
    volume: clamp(spec.volume ?? 1, 0, 1),
    muted: !!spec.muted,
    mono: !!spec.mono,
    passThru: spec.passThru === undefined ? true : !!spec.passThru,
    channelMap: normalizeChannelMap(spec.channelMap, channels),
  };
  return src;
}

export function createOutput(spec) {
  const dev = spec.device || spec.output;
  if (!dev) throw new Error('output requires a device (id or name)');
  const ref = typeof dev === 'string' ? { id: dev, name: spec.name || dev } : { id: dev.id, name: dev.name };
  return {
    id: id('out'),
    ref,
    volume: clamp(spec.volume ?? 1, 0, 1),
    muted: !!spec.muted,
  };
}

/** channelMap: array (len = source.channels) of device-channel indexes, -1 = unconnected. */
export function normalizeChannelMap(map, sourceChannels) {
  if (!Array.isArray(map) || map.length === 0) return null; // null = identity mapping
  const out = [];
  for (let i = 0; i < sourceChannels; i++) {
    const v = map[i];
    out.push(Number.isInteger(v) ? v : -1);
  }
  return out;
}

export function effectiveMap(source, deviceChannels) {
  const base =
    source.channelMap && source.channelMap.length
      ? source.channelMap
      : identityMap(source.channels, deviceChannels);
  if (source.mono) {
    const uniq = [...new Set(base.filter((v) => v >= 0 && v < deviceChannels))];
    return uniq.length ? uniq : [0];
  }
  const out = [];
  for (let c = 0; c < source.channels; c++) {
    const v = base[c];
    out.push(v >= 0 && v < deviceChannels ? v : -1);
  }
  return out;
}

function identityMap(sourceChannels, deviceChannels) {
  const out = [];
  for (let c = 0; c < sourceChannels; c++) out.push(c < deviceChannels ? c : -1);
  return out;
}

export function validateSourcePatch(source, patch, deviceChannels) {
  const merged = { ...source, ...patch };
  if (patch.channelMap !== undefined) {
    merged.channelMap = normalizeChannelMap(patch.channelMap, merged.channels);
  }
  if (patch.volume !== undefined) merged.volume = clamp(patch.volume, 0, 1);
  if (patch.channels !== undefined) {
    merged.channels = Math.round(clamp(patch.channels, 1, MAX_CHANNELS));
  }
  return merged;
}
