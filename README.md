# Sonicanvas

![platform](https://img.shields.io/badge/platform-macOS%2013%2B-000000?logo=apple&logoColor=white)
![license](https://img.shields.io/badge/license-MIT-green)
[![tests](https://github.com/xiongyihui/sonicanvas/actions/workflows/test.yml/badge.svg)](https://github.com/xiongyihui/sonicanvas/actions/workflows/test.yml)
![ui](https://img.shields.io/badge/UI-English%20%7C%20%E4%B8%AD%E6%96%87-blue)

**An open-source audio routing studio for macOS**: devices, apps, mixers, effects, and recorders are nodes on a freeform canvas; every wire is a channel-level audio path. Multitrack podcast capture, reverb on a live stream, a virtual sound card for OBS, grabbing one app's audio, sending system audio anywhere — rich audio scenarios, wired up in a few drags.

[中文文档 →](README.zh.md)

## Windows preview

The Windows 10 22H2 (build 19045) / Windows 11 x64 preview is available on [codex/windows-preview-5](https://github.com/open-string/sonicanvas/tree/codex/windows-preview-5), branched from `codex/windows-migration`. **User testing of the earlier preview reported working per-app audio capture and most application features on September 16, 2026.** This feedback does not establish Windows 10 acceptance. See the [current branch status](docs/windows-branch-status.zh.md) for the scope of this feedback and the remaining validation.

Windows now integrates **VB-CABLE by VB-Audio** for virtual audio. Its official basic package and branded installer are included; existing installations are reused. No driver test-signing environment is required. VB-CABLE is proprietary software with separate licensing and donation links. As VB-Audio requires: VB-CABLE comes from www.vb-cable.com. VB-CABLE is a donationware, all participations are welcome. See the [integration and licensing guide](windows/vbcable/README.zh.md).

The custom WaveRT driver has been extracted into the independent [sonicanvas-windows-driver](https://github.com/open-string/sonicanvas-windows-driver) project. The basic VB-CABLE edition provides one cable; original-sound takeover and processed output must use separate cables. Dynamic device creation is no longer part of the Windows application. Preview 8 retains the shared .NET/MIDI runtime size optimization. App publisher signing and real Windows 10/11 audio acceptance remain release requirements.

Get the [Preview 8 single-file EXE installer and validation report](docs/windows-preview-8-validation.zh.md). See the [Windows test guide](windows/WINDOWS-TEST-GUIDE.md) and [parity checklist](windows/parity.md). The feature overview below describes the macOS version.

![Canvas](docs/canvas-en-light.png)
*Solid green wires carry live audio; every node has its own volume and real-time meters*

## What it does

- **Per-app capture** — grab one app's audio (calls, browsers, music players…) while it keeps playing normally and other apps stay untouched; re-attaches automatically when the app restarts
- **System audio capture** — one click routes system output through a sonicanvas virtual device, created automatically — no BlackHole install needed
- **Virtual sound cards** — create and delete devices right in the GUI, 2–64 channels each, up to 16 devices; OBS, DAWs, and conferencing apps select them directly
- **Effects** — Apple's 20+ built-in AU effects (reverb, EQ, delay…) with zero installs; CLAP / LV2 / VST3 also supported
- **Built-in processors** — mixer (per-input faders), filter, WAV recorder, signal generator (test tone)
- **Self-populating canvas** — apps that play or record and the devices they touch appear on their own and step aside when idle; profiles switch in one click; undo everything with ⌘Z
- **Live visualization** — wires animate with real audio flow, meters show clipping, muted paths are instantly readable
- **English / 中文 UI, light / dark / system theme**

## Requirements

- macOS 13+ (per-app capture needs macOS 14.2+)
- Two system permissions, prompted on first launch: **Microphone** and **Screen & System Audio Recording**

## Install

Download the DMG from [GitHub Releases](https://github.com/xiongyihui/sonicanvas/releases/latest) — pick the one for your Mac:

| Download | Machine |
|---|---|
| [`Sonicanvas_1.1.0_arm64.dmg`](https://github.com/xiongyihui/sonicanvas/releases/latest/download/Sonicanvas_1.1.0_arm64.dmg) | Apple silicon (M1 and later) |
| [`Sonicanvas_1.1.0_x86_64.dmg`](https://github.com/xiongyihui/sonicanvas/releases/latest/download/Sonicanvas_1.1.0_x86_64.dmg) | Intel |

> Not sure which:  → About This Mac — "Chip" means Apple silicon. New releases change the filename; grab the latest from the [Releases page](https://github.com/xiongyihui/sonicanvas/releases/latest).

Open the DMG and drag Sonicanvas.app into Applications. The bundle is fully self-contained with zero dependencies; data lives in `~/Library/Application Support/sonicanvas`.

> **Blocked on first open?** The app is ad-hoc signed (not yet notarized):
> - **macOS 15 and later**: open the app once (it gets blocked) → System Settings → Privacy & Security → **Open Anyway**
> - **macOS 13–14**: right-click the app → Open → Open

First launch takes care of three things: **installing the bundled virtual audio driver** (one admin-password prompt; cancel is fine), **requesting permissions** (allow each in turn), and **seeding a demo canvas** (signal generator + recorder, pre-wired — press ▶ to hear a test tone).

## Quick start

| Goal | Steps |
|---|---|
| Record just one app | The playing app appears on the canvas automatically → wire its port to a Recorder → hit REC |
| Add an effect to a stream | App → Add node · Plugin · AU reverb → output device; tweak dry/wet in Params |
| Give OBS a virtual sound card | Create a virtual card (pick channels) → wire your mix into its playback side → select it as an input source in OBS |

## Canvas cheat sheet

- **Wiring** — drag from one port to another; multiple wires into one input port mix automatically; feedback loops are rejected
- **Wire colors** — **green** = wires you drew (click to mute/unmute); **red** = real system paths (not deletable, click to switch); solid = audio flowing, dashed = idle
- **Shortcuts** — ⌘K command palette · ⌘F find · ⌘D duplicate · ⌘Z / ⇧⌘Z undo/redo · F focus mode · ⌘-scroll zoom · minimap navigation

## Effect plugins

AU effects enumerate automatically. For CLAP / LV2 / VST3, drop files into `~/Library/Audio/Plug-Ins/<format>` (or `~/.sonicanvas/plugins`), then browse them under Add node · Plugins — every parameter gets a live slider. Scanning runs in isolated subprocesses, so a crashing plugin can't take anything down. Verified working: the Apple AU set, [Dragonfly Reverb](https://github.com/michaelwillis/dragonfly-reverb), [Airwindows Consolidated](https://github.com/baconpaul/airwin2rack), and more.

## Browser & CLI

Besides the app, daemon mode serves the same canvas to any browser:

```bash
npm run serve            # daemon + GUI → http://127.0.0.1:7788
```

Every feature also has a CLI equivalent — see `sonicanvas --help`.

## Privacy

Fully local: no telemetry, no accounts, and audio samples never leave your machine. Architecture details in [architecture.md](architecture.md).

## Known limitations

- Per-app capture covers **app processes** only: bare CLI tools like `afplay` can't be tapped
- No **audio injection into apps** (macOS has no API for it): route through a virtual sound card instead — the path is automated
- Instrument plugins (MIDI synths) aren't supported yet
- The app is not notarized yet (ad-hoc signed); allow it on first open as described above
- Config files from pre-1.0 versions aren't compatible: export profiles as JSON from the old version first

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). The short version: `npm test` (hermetic suite), `npm run test:gui` (GUI regression), `npm run build:dmg` (package the DMG).

## License

[MIT](LICENSE)
