/* 内联 SVG 图标集（15px 基准，stroke currentColor —— 颜色随上下文）。 */

const I = (d) =>
  `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;

export const ICON = {
  mic: I('<path d="M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z"/><path d="M6 11a6 6 0 0 0 12 0"/><path d="M12 17v4"/>'),
  app: I('<rect x="3.5" y="3.5" width="17" height="17" rx="4.5"/><path d="M8.5 15.5l2.8-3.2 2 2.2 2.2-2.6"/><path d="M8.2 8.4h.01M12 8.4h.01M15.8 8.4h.01" stroke-width="2.6"/>'),
  wave: I('<path d="M3 12h2.2l2-5.5 3 11 3-8.5 1.6 3h5"/>'),
  speaker: I('<path d="M4 9.5v5h3.5L13 19V5L7.5 9.5H4z" fill="currentColor" stroke="none"/><path d="M16.5 8.5a5 5 0 0 1 0 7"/><path d="M19 6a8.2 8.2 0 0 1 0 12"/>'),
  speakerOff: I('<path d="M4 9.5v5h3.5L13 19V5L7.5 9.5H4z" fill="currentColor" stroke="none"/><path d="M16.5 9.5l5 5M21.5 9.5l-5 5"/>'),
  plus: I('<path d="M12 5v14M5 12h14"/>'),
  trash: I('<path d="M4 7h16M9.5 7V4.8h5V7M6.5 7l1 13h9l1-13"/><path d="M10 11v5.5M14 11v5.5"/>'),
  rec: I('<circle cx="12" cy="12" r="6" fill="currentColor" stroke="none"/>'),
  stop: I('<rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none"/>'),
  check: I('<path d="M4.5 12.5l5 5L19.5 7"/>'),
  warn: I('<path d="M12 4L2.8 19.5h18.4L12 4z"/><path d="M12 10.2v4.3"/><path d="M12 17.4h.01" stroke-width="2.6"/>'),
  x: I('<path d="M5.5 5.5l13 13M18.5 5.5l-13 13"/>'),
  chev: I('<path d="M9 5.5l6.5 6.5L9 18.5"/>'),
  chevDown: I('<path d="M5.5 9l6.5 6.5L18.5 9"/>'),
  pencil: I('<path d="M4.5 19.5l.9-3.6L15.9 5.4a1.8 1.8 0 0 1 2.6 0l.1.1a1.8 1.8 0 0 1 0 2.6L8.1 18.6l-3.6.9z"/>'),
  shield: I('<path d="M12 3.5l7 2.6v5.2c0 4.6-3 7.6-7 9.2-4-1.6-7-4.6-7-9.2V6.1l7-2.6z"/><path d="M8.8 12l2.2 2.2 4.2-4.4"/>'),
  // pin / pinOff 改编自 Lucide 的 pin 图标（ISC 许可，声明见 web/third-party-notices.html）
  pin: I('<path d="M12 16.5V21"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6.5h1.5a1.75 1.75 0 0 0 0-3.5h-9a1.75 1.75 0 0 0 0 3.5H9z"/>'),
  pinOff: I('<path d="M12 16.5V21"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6.5h1.5a1.75 1.75 0 0 0 0-3.5h-9a1.75 1.75 0 0 0 0 3.5H9z"/><path d="M4 4l16 16" stroke-width="2.2"/>'),
  gear: I('<circle cx="12" cy="12" r="3"/><path d="M12 4.8v2M12 17.2v2M4.8 12h2M17.2 12h2M6.9 6.9l1.4 1.4M15.7 15.7l1.4 1.4M17.1 6.9l-1.4 1.4M8.3 15.7l-1.4 1.4"/>'),
  star: I('<path d="M12 4.5l2.3 4.7 5.2.8-3.8 3.7.9 5.2L12 16.4l-4.6 2.4.9-5.2-3.8-3.7 5.2-.8z"/>'),
  globe: I('<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.5 2.3 3.8 5.2 3.8 8.5S14.5 18.2 12 20.5c-2.5-2.3-3.8-5.2-3.8-8.5S9.5 5.8 12 3.5z"/>'),
  cast: I('<path d="M4 8V6a1.5 1.5 0 0 1 1.5-1.5h13A1.5 1.5 0 0 1 20 6v8a1.5 1.5 0 0 1-1.5 1.5H13"/><path d="M4 12v4a1.5 1.5 0 0 0 1.5 1.5"/><circle cx="7" cy="17.5" r="1.3" fill="currentColor" stroke="none"/><path d="M9.5 17.5h4"/>'),
  flow: I('<circle cx="5.5" cy="12" r="2.3"/><circle cx="18.5" cy="5.5" r="2.3"/><circle cx="18.5" cy="18.5" r="2.3"/><path d="M7.8 12h4.4c1.5 0 1.7-6.5 4-6.5M7.8 12h4.4c1.5 0 1.7 6.5 4 6.5"/>'),
  filter: I('<path d="M4 5h16l-6.2 7.4v5.1L10.2 20v-7.6L4 5z"/>'),
  folder: I('<path d="M3.5 7A1.5 1.5 0 0 1 5 5.5h3.6a1.5 1.5 0 0 1 1.1.5l1 1.2H19A1.5 1.5 0 0 1 20.5 8.7v8A1.5 1.5 0 0 1 19 18.2H5a1.5 1.5 0 0 1-1.5-1.5z"/>'),
  knobs: I('<path d="M6 4v6.5"/><circle cx="6" cy="13.5" r="2.6"/><path d="M12 4v2.5"/><circle cx="12" cy="9.5" r="2.6"/><path d="M18 4v10.5"/><circle cx="18" cy="17.5" r="2.6"/><path d="M6 20v-1M12 20v-4.5"/>'),
  undo: I('<path d="M8 5.5L3.5 10 8 14.5"/><path d="M4 10h9a6 6 0 0 1 0 12h-2"/>'),
  redo: I('<path d="M16 5.5L20.5 10 16 14.5"/><path d="M20 10h-9a6 6 0 0 0 0 12h2"/>'),
  download: I('<path d="M12 4v10.5"/><path d="M7.5 10.5L12 15l4.5-4.5"/><path d="M4.5 19.5h15"/>'),
  copy: I('<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/>'),
  upload: I('<path d="M12 15V4.5"/><path d="M7.5 9L12 4.5 16.5 9"/><path d="M4.5 19.5h15"/>'),
  fit: I('<path d="M8.5 3.5H5.5a2 2 0 0 0-2 2v3M15.5 3.5h3a2 2 0 0 1 2 2v3M8.5 20.5H5.5a2 2 0 0 1-2-2v-3M15.5 20.5h3a2 2 0 0 0 2-2v-3"/><rect x="8.7" y="9.2" width="6.6" height="5.6" rx="1.4"/>'),
  layout: I('<rect x="3.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.8"/>'),
  keyboard: I('<rect x="2.5" y="6" width="19" height="12" rx="2.5"/><path d="M6 10h.01M9.3 10h.01M12.6 10h.01M15.9 10h.01M6 13.5h.01M17.9 13.5h.01M8.5 13.5h7" stroke-width="2.1"/>'),
  win: I('<rect x="3.5" y="4.5" width="17" height="15" rx="2.2"/><path d="M3.5 9h17"/><path d="M6.3 6.8h.01M9 6.8h.01" stroke-width="2.3"/>'),
  play: I('<path d="M8 5.2v13.6L19 12z" fill="currentColor" stroke="none"/>'),
  piano: I('<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M9 19.5v-15M15 19.5v-15"/><path d="M9 4.5v7.5M15 4.5v7.5" stroke-width="3"/>'),
  seq: I('<rect x="3" y="4" width="4" height="4" rx="1" fill="currentColor" stroke="none"/><rect x="10" y="4" width="4" height="4" rx="1"/><rect x="17" y="4" width="4" height="4" rx="1" fill="currentColor" stroke="none"/><rect x="3" y="11" width="4" height="4" rx="1"/><rect x="10" y="11" width="4" height="4" rx="1" fill="currentColor" stroke="none"/><rect x="17" y="11" width="4" height="4" rx="1"/><path d="M3.5 19.5h17" stroke-width="2.2"/>'),
  block: I('<rect x="4" y="10.5" width="16" height="9" rx="2"/><path d="M8 10.5V7a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v3.5"/><path d="M4 14.5h16"/>'),
  crosshair: I('<circle cx="12" cy="12" r="7.5"/><path d="M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4"/>'),
  dots: I('<circle cx="5" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.7" fill="currentColor" stroke="none"/>'),
  split: I('<path d="M2.5 12H8"/><path d="M8 12c4.5 0 3.5-8 9-8h4.5"/><path d="M8 12c4.5 0 3.5-3.3 9-3.3h4.5"/><path d="M8 12c4.5 0 3.5 3.3 9 3.3h4.5"/><path d="M8 12c4.5 0 3.5 8 9 8h4.5"/>'),
};

export const kindIcon = {
  input: ICON.mic,
  application: ICON.app,
  system: ICON.globe,
  tone: ICON.wave,
  midi: ICON.piano,
  player: ICON.play,
  seq: ICON.seq,
  midiout: ICON.cast,
  mixer: ICON.flow,
  filter: ICON.filter,
  recorder: ICON.rec,
  separator: ICON.split,
  plugin: ICON.knobs,
  block: ICON.block,
  device: ICON.speaker,
};

/** 图标按需缩放（替换基准 15px 属性）。 */
export const tiny = (icon, n = 12) => icon.replace('width="15"', `width="${n}"`).replace('height="15"', `height="${n}"`);
