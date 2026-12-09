<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-4c8dff?labelColor=1f2633" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/macOS-13%2B-4c8dff?labelColor=1f2633&amp;logo=apple&amp;logoColor=white" alt="macOS 13+">
</p>

<h1 align="center">
  <picture><img src="docs/media/icon.png" width="72" height="72" alt=""></picture><br>
  Sonicanvas
</h1>

<p align="center"><strong>An open-source audio routing studio for macOS.</strong></p>

<p align="center">
  <a href="#download"><strong>Download</strong></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#install" title="macOS install guide">macOS</a> ·
  <a href="#windows-preview" title="Windows preview">Windows</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/canvas-en-dark.png">
    <img src="docs/media/canvas-en-light.png" alt="A Sonicanvas canvas: Music and a USB microphone feed a mixer, which goes through a hall reverb to studio monitors and to a recorder" width="100%">
  </picture>
</p>

<p align="center"><sub>Solid green wires carry live audio; every node has its own volume and real-time meters.</sub></p>

<p align="center">
  <strong>English</strong> ·
  <a href="README.zh.md">简体中文</a>
</p>

Devices, apps, mixers, effects and recorders are nodes on a freeform canvas, and every wire is a channel-level audio path. Multitrack podcast capture, reverb on a live stream, a virtual sound card for OBS, grabbing one app's audio, sending system audio anywhere: rich audio scenarios, wired up in a few drags.

## Download

| Platform | Download | Requirements |
| --- | --- | --- |
| macOS | [Apple silicon](https://github.com/xiongyihui/sonicanvas/releases/download/v1.2.0/Sonicanvas_1.2.0_arm64.dmg) (M1 and later) · [Intel](https://github.com/xiongyihui/sonicanvas/releases/download/v1.2.0/Sonicanvas_1.2.0_x86_64.dmg) | macOS 13+. Per-app capture needs macOS 14.2+. |
| Windows (preview) | [Single-file EXE installer](docs/windows-preview-6-validation.zh.md) | Windows 10 22H2 (build 19045) or Windows 11 x64. Virtual sound cards need a driver test-signing setup. |

> Not sure which Mac you have? Open  → About This Mac. "Chip" means Apple silicon. New releases change the filename, so grab the latest from the [Releases page](https://github.com/xiongyihui/sonicanvas/releases/latest).

The features and guide below describe the macOS version. For Windows, see [Windows preview](#windows-preview).

## Features

- **Per-app audio routing.** Use an app as an audio source and send it to a mixer, effects or an output device. The app keeps its default output and reconnects when it restarts.
- **System audio capture.** One click routes system output through a Sonicanvas virtual device, created automatically. No BlackHole install needed.
- **Virtual sound cards.** Create and delete devices right in the GUI, 2–64 channels each, up to 16 devices. OBS, DAWs and conferencing apps select them directly.
- **Effects.** Apple's 20+ built-in AU effects (reverb, EQ, delay…) work with zero installs. CLAP, LV2 and VST3 are also supported.
- **Built-in processors.** Mixer (per-input faders), filter, WAV recorder and signal generator (test tone).
- **Self-populating canvas.** Apps that play or record, and the devices they touch, appear on their own and step aside when idle. Profiles switch in one click, and ⌘Z undoes everything.
- **Live visualization.** Wires animate with real audio flow, meters show clipping, and muted paths are instantly readable.
- **English and 中文 UI**, with light, dark and system themes.

## Install

Open the DMG and drag Sonicanvas.app into Applications. The bundle is fully self-contained with zero dependencies. Data lives in `~/Library/Application Support/sonicanvas`.

> **Blocked on first open?** The app is ad-hoc signed (not yet notarized).
> - **macOS 15 and later**: open the app once (it gets blocked), then go to System Settings → Privacy & Security → **Open Anyway**.
> - **macOS 13–14**: right-click the app → Open → Open.

First launch takes care of three things:

1. **Installs the bundled virtual audio driver.** macOS asks for an administrator password once. Canceling is fine.
2. **Requests permissions.** Sonicanvas needs **Microphone** and **Screen & System Audio Recording**. Allow each in turn.
3. **Seeds a demo canvas.** A signal generator and a recorder come pre-wired. Press ▶ to hear a test tone.

## Quick start

| Goal | Steps |
| --- | --- |
| Route audio from one app | Choose **Route app audio**, then select an app and connect it to an output device or virtual sound card. |
| Add an effect to a stream | App → Add node · Plugin · AU reverb → output device. Tweak dry/wet in Params. |
| Give OBS a virtual sound card | Create a virtual card (pick channels), wire your mix into its playback side, then select it as an input source in OBS. |

## Canvas cheat sheet

- **Wiring.** Drag from one port to another. Several wires into one input port mix automatically. Feedback loops are rejected.
- **Wire colors.** **Green** wires are your routing: click one to select it, double-click to mute it. **Amber** wires are the system's own sound flow: their route is fixed, and a double-click mutes them. Solid means audio is flowing, dashed means connected and standing by. A dashed card is an unpinned node that hides itself when idle.
- **Shortcuts.** ⌘K command palette · ⌘F find · ⌘D duplicate · ⌘Z / ⇧⌘Z undo/redo · F focus mode · ⌘-scroll zoom · minimap navigation.

## Effect plugins

AU effects enumerate automatically. For CLAP, LV2 and VST3, drop files into `~/Library/Audio/Plug-Ins/<format>` (or `~/.sonicanvas/plugins`), then browse them under Add node · Plugins. Every parameter gets a live slider. Scanning runs in isolated subprocesses, so a crashing plugin can't take anything down. Verified working: the Apple AU set, [Dragonfly Reverb](https://github.com/michaelwillis/dragonfly-reverb), [Airwindows Consolidated](https://github.com/baconpaul/airwin2rack) and more.

## Browser & CLI

Besides the app, daemon mode serves the same canvas to any browser:

```bash
npm run serve            # daemon + GUI → http://127.0.0.1:7788
```

Every feature also has a CLI equivalent. See `sonicanvas --help`.

## Windows preview

The Windows 10 22H2 (build 19045) / Windows 11 x64 preview is on the [codex/windows-preview-5](https://github.com/open-string/sonicanvas/tree/codex/windows-preview-5) branch, branched from `codex/windows-migration`. **User testing of the earlier preview reported working per-app audio capture and most application features on September 16, 2026.** This feedback does not establish Windows 10 acceptance. See the [current branch status](docs/windows-branch-status.zh.md) for the scope of this feedback and the remaining validation.

Virtual sound cards use our **own WaveRT driver**, with no VB-CABLE dependency. **Testing virtual sound cards and original-audio takeover still requires a prepared driver test-signing environment.** The installer includes test-signed driver files but does not install the kernel driver or change Windows boot settings. Follow the [driver test guide](windows/driver/WINDOWS-DRIVER-TEST.md). Copy-mode per-app capture and recording can be tested without the driver.

Preview 6 adds runtime compatibility probing, a protected device management service and a gated production installer build. Windows 10 hardware acceptance and Microsoft driver signing are still required. See [release readiness](docs/windows-release-readiness.zh.md).

Get the [single-file EXE installer](docs/windows-preview-6-validation.zh.md). See also the [Windows test guide](https://github.com/open-string/sonicanvas/blob/codex/windows-preview-5/windows/WINDOWS-TEST-GUIDE.md), the [Preview 5 automated validation record](docs/windows-preview-5-validation.zh.md) and the [parity checklist](windows/parity.md).

## Privacy

Sonicanvas runs fully locally: no telemetry, no accounts, and audio samples never leave your machine. Architecture details are in [architecture.md](architecture.md).

## Known limitations

- Per-app capture covers **app processes** only. Bare CLI tools like `afplay` can't be tapped.
- There is no **audio injection into apps**, because macOS has no API for it. Route through a virtual sound card instead; that path is automated.
- Instrument plugins (MIDI synths) aren't supported yet.
- The app is not notarized yet (ad-hoc signed). Allow it on first open as described in [Install](#install).
- Config files from pre-1.0 versions aren't compatible. Export profiles as JSON from the old version first.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). The short version: `npm test` (hermetic suite), `npm run test:gui` (GUI regression), `npm run build:dmg` (package the DMG). Report security issues as described in [SECURITY.md](SECURITY.md).

[Tests CI](https://github.com/xiongyihui/sonicanvas/actions/workflows/test.yml)

## License

[MIT](LICENSE)
