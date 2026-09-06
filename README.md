# sonicanvas

![platform](https://img.shields.io/badge/platform-macOS%2013%2B-000000?logo=apple&logoColor=white)
![license](https://img.shields.io/badge/license-MIT-green)
[![tests](https://github.com/xiongyihui/sonicanvas/actions/workflows/test.yml/badge.svg)](https://github.com/xiongyihui/sonicanvas/actions/workflows/test.yml)
![ui](https://img.shields.io/badge/UI-English%20%7C%20%E4%B8%AD%E6%96%87-blue)

**An open-source audio routing studio for macOS** — the missing free alternative to Loopback. Devices, apps, mixers, effects, and recorders are nodes on a freeform canvas; every wire is a channel-level audio path. Record a single app, drop a reverb on a live stream, hand OBS a virtual sound card, send system audio anywhere — it's all a few drags.

[中文文档 →](README.zh.md)

![Canvas](docs/canvas-en-light.png)
*The canvas: solid green wires carry live audio; every node has its own volume and real-time meters*

## What it does

**Routing & capture**

- **Per-app capture** — grab one app's audio (calls, browsers, music players…) while it keeps playing normally and other apps stay untouched; re-attaches automatically when the app restarts
- **System audio capture** — one click routes system output through a sonicanvas virtual device (created automatically — no BlackHole install needed; existing loopback devices like BlackHole work as a fallback)
- **Virtual sound cards** — a built-in HAL driver; create/delete devices right in the GUI, 2–64 channels each, up to 16 devices. OBS, DAWs, and conferencing apps can select them directly as input/output
- **Channel-level wiring** — one port per channel; multiple wires into the same input port mix automatically; feedback loops are rejected
- **Default-device switching** — "Set as default" on any physical device row switches the macOS default input/output without a trip to System Settings
- **Effects** — Apple's 20+ built-in AU effects (reverb, EQ, delay…) work with zero installs; CLAP / LV2 / VST3 third-party formats also supported
- **Built-in processors** — mixer (per-input faders), filter (low/high-pass, gain), WAV recorder, signal generator (20 Hz–20 kHz test tone)
- **Recording awareness** — apps that are recording show a REC badge along with their true system capture source

**Canvas & workflow**

- **Self-populating canvas** — apps that are playing/recording, the devices involved, and the default output appear automatically and step aside when activity stops; drawing a wire adopts a node permanently
- **Profiles** — one routing graph per scenario, switchable in one click (one active globally); export as JSON to share, import to rebuild
- **Undo everything** — ⌘Z / ⇧⌘Z across node/wire adds, deletes, moves, and parameter changes
- **Fast editing** — marquee multi-select, ⌘D duplicate, ⌘F search-and-center, ⌘-scroll zoom, minimap navigation
- **⌘K command palette & F focus mode** — every action searchable in one panel; F hides all chrome for a canvas-only view
- **Live visualization** — meters with clip indication, wires animate with real audio flow, muted paths are instantly readable
- **English / 中文 UI, light / dark / system theme**

**Two front doors**

- **Sonicanvas.app** — a native window (Chrome-style unified toolbar; Profiles, preferences, and zoom in the menu bar); the DMG is self-contained with zero dependencies
- **Browser / CLI** — the daemon serves `http://127.0.0.1:7788` for any browser, and every feature has a CLI equivalent

## How it compares

|  | sonicanvas | [Loopback](https://rogueamoeba.com/loopback/) | [Audio Hijack](https://rogueamoeba.com/audiohijack/) | [BlackHole](https://github.com/ExistentialAudio/BlackHole) | [eqMac](https://eqmac.app) |
|---|---|---|---|---|---|
| Price | **Free, MIT** | $99 | $64 | Free | Free (Pro paid) |
| Open source | **Yes** | No | No | Yes (driver only) | Partially |
| Routing UI | Node canvas | Node UI | Session blocks | None (driver only) | None |
| Per-app capture | Yes (macOS 14.2+) | Yes | Yes | No | No |
| Virtual devices from GUI | Yes (2–64 ch × 16) | Yes | No | Fixed at install | No |
| Effects | AU / CLAP / LV2 / VST3 | No | AU + built-ins | No | Built-in EQ |
| Recording | Per-node WAV | No | Yes (many formats) | No | No |
| Notarized | **Not yet** (ad-hoc signed) | Yes | Yes | Yes | Yes |

Honest caveats: sonicanvas is young — no notarization yet (see install notes below), no instrument/MIDI plugins, and no injecting audio *into* other apps (macOS has no API for it; a virtual device is the workaround, which sonicanvas automates).

## Requirements

- macOS 13+ (**per-app capture** needs macOS 14.2+)
- Two system permissions, prompted on first launch: **Microphone** (capturing input devices) and **Screen & System Audio Recording** (per-app / system capture)

## Install

### Sonicanvas.app (recommended)

Download the DMG (~42 MB) from [GitHub Releases](https://github.com/xiongyihui/sonicanvas/releases/latest) — pick the one for your Mac:

| Download | Machine |
|---|---|
| [`Sonicanvas_1.0.0_arm64.dmg`](https://github.com/xiongyihui/sonicanvas/releases/latest/download/Sonicanvas_1.0.0_arm64.dmg) | Apple silicon (M1 and later) |
| [`Sonicanvas_1.0.0_x86_64.dmg`](https://github.com/xiongyihui/sonicanvas/releases/latest/download/Sonicanvas_1.0.0_x86_64.dmg) | Intel |

> Not sure which:  → About This Mac — "Chip" means Apple silicon, "Processor" means Intel. After a version bump the filename changes; grab the latest from the [Releases page](https://github.com/xiongyihui/sonicanvas/releases/latest).

Open the DMG and drag Sonicanvas.app into Applications. The bundle is fully native (Swift control plane + audio core + WebKit GUI shell) and self-contained; data lives in `~/Library/Application Support/sonicanvas`.

> **Gatekeeper note** — the app is ad-hoc signed (not yet notarized), so the first launch is blocked:
> - **macOS 15 (Sequoia) and later**: open the app once (it will be blocked) → System Settings → Privacy & Security → scroll down to *"Sonicanvas.app was blocked…"* → **Open Anyway** → confirm. Right-click → Open no longer bypasses Gatekeeper on macOS 15.
> - **macOS 13–14**: right-click the app → Open → Open.

<details>
<summary>Build the DMG yourself</summary>

```bash
npm run build:dmg        # → dist/Sonicanvas_<version>_<arch>.dmg (~42 MB)
```
</details>

### Run from a terminal

```bash
git clone https://github.com/xiongyihui/sonicanvas.git
cd sonicanvas
npm run build:native     # compile the Swift audio core (needs Xcode Command Line Tools)
npm run build:control    # compile the Swift control plane (sonicanvasd + CLI)
npm run serve            # daemon + GUI → http://127.0.0.1:7788
```

In terminal mode the permissions belong to your terminal app: `./bin/sc-audio request-av` prompts for Microphone, `./bin/sc-audio tap-permission` for System Audio Recording.

### Virtual audio driver (bundled, auto-installed)

The DMG ships the HAL driver and **installs it automatically on first launch of Sonicanvas.app** — one admin-password prompt, then the driver lands in `/Library/Audio/Plug-Ins/HAL`, coreaudiod restarts, and virtual sound cards are ready. Version mismatches after upgrades reinstall automatically.

Running from source has no bundled driver; install it manually if you want virtual devices:

```bash
scripts/build-driver.sh
sudo cp -R build/SonicanvasVirtualAudio.driver /Library/Audio/Plug-Ins/HAL/
sudo killall coreaudiod
```

Without the driver, system audio capture falls back to BlackHole-style loopback devices; everything else works regardless.

## Quick start

Three things happen on first launch:

1. **Driver install** — one admin-password prompt for the bundled virtual audio driver (cancel is fine; it retries next launch)
2. **Permissions** — Microphone and System Audio Recording prompts appear in sequence; denied items get a deep link into System Settings
3. **Demo canvas** — a fresh install seeds "Profile 1": virtual sound card + signal generator + recorder, pre-wired (signal generator + recorder if the driver isn't installed). Press ▶ on the generator and pick the sonicanvas card as input in any other app to hear the test tone; the card's capture side feeds the recorder, so REC works immediately

Three typical recipes:

| Goal | Steps |
|---|---|
| Record just one app | The playing app appears on the canvas automatically → wire its port to a Recorder → hit REC |
| Add an effect to a stream | App → Add node · Plugin · AU reverb → output device; tweak dry/wet in the node's Params panel |
| Give OBS a virtual sound card | Add node → Device → New virtual card (pick channels) → wire your mix into the card's playback side → select it as an input source in OBS |

## Core concepts

### Profiles

A complete routing graph. Exactly one is **active** globally (top-bar toggle / Profiles menu); inactive ones stay editable and switch in place. Profiles export as JSON; importing rebuilds the graph with fresh IDs, so shared files never collide with your own setup.

### Nodes

| Category | Examples | Notes |
|---|---|---|
| Devices | microphone, speakers, virtual cards | Volume/mute **sync both ways** with System Settings (the "System" badge); virtual cards are bidirectional nodes — left ports = playback in, right ports = capture out, metered independently |
| Apps | Safari, Music, Zoom | Tracked by app name (not PID), so restarts re-attach; the "default output" toggle mutes/unmutes the app's normal speaker path |
| Processors / plugins | mixer, filter, recorder, tone, AU/CLAP/LV2/VST3 | Add as many of a kind as you like; plugin instances survive graph edits and parameter tweaks — reverb tails don't cut out |

### Wires: read the audio at a glance

| Look | Meaning |
|---|---|
| Green / red | **Green** = wires you drew; **red** = real system paths (an app's default output, system recording chains) — not deletable, click to toggle |
| Solid / dashed | Solid = audio flowing; dashed = connected, idle |
| Faded | Muted (click the wire to restore) |

Multiple wires into one input port = mixing (summation). Click a green wire to mute/unmute; hover for a Disconnect button.

### The self-populating canvas

Apps that play or record, the devices they touch, and the default output **appear on their own** (dashed border = automatic) and leave when activity stops. Draw one wire to adopt a node permanently. Manually deleted nodes get a 60-second cool-down so they don't pop back immediately.

## Canvas cheat sheet

| Action | How |
|---|---|
| Connect | drag between ports, or click one port then the other |
| Mute a stream | click its wire (click again to restore) |
| Delete a wire | hover → Disconnect, or select + Delete |
| Select / multi-select | click; Shift/⌘ adds; drag on empty canvas for marquee; Delete removes the batch |
| Move nodes | drag the header; arrow keys nudge 1 px (Shift = 10 px); multi-selections move together |
| Duplicate | ⌘D (processors/plugins copy with their parameters) |
| Find | ⌘F (filter by name → centers and selects) |
| Command palette | ⌘K (every action, fuzzy-filtered) |
| Focus mode | F (hide all chrome; F/Esc to exit) |
| Undo / redo | ⌘Z / ⇧⌘Z |
| Zoom | ⌘-scroll (anchored at the pointer) / ⌘+ ⌘− ⌘0 |
| Navigate | minimap in the corner (appears when nodes leave the viewport) |
| Rename | double-click the node title |

## Effect plugins (AU / CLAP / LV2 / VST3)

- **AU** — system components enumerate automatically; Apple's effects need zero installs
- **CLAP** → `~/Library/Audio/Plug-Ins/CLAP`
- **LV2** → `~/Library/Audio/Plug-Ins/LV2`
- **VST3** → `~/Library/Audio/Plug-Ins/VST3`
- or drop everything in `~/.sonicanvas/plugins`

Add node → Plugins tab browses by format (with search and rescan); click to place. The node's Params panel gives every parameter a slider with live effect. Scanning runs in isolated subprocesses, so a crashing plugin can't take down the scan; instrument plugins (MIDI synths) aren't supported yet. Formats can be toggled wholesale in Settings.

Verified working: the entire Apple AU set (AUMatrixReverb, AUGraphicEQ, AUDelay…), [Dragonfly Reverb](https://github.com/michaelwillis/dragonfly-reverb) (CLAP/LV2/VST3), [Airwindows Consolidated](https://github.com/baconpaul/airwin2rack), and more.

## CLI cheat sheet

```
sonicanvas serve [--port 7788] [--no-open]      start daemon + GUI
sonicanvas status                               daemon health + profile overview
sonicanvas profile list|create|rename|on|off|rm profile management (on/off = activate)
sonicanvas node add|set|rm|list                 node ops (--app/--mixer/--filter/--recorder/--tone/--to …)
sonicanvas connect|disconnect <p> <a[:ch]> <b[:ch]>   channel-level wiring (omit :ch to auto-align)
sonicanvas sysroute <profile> [--off]           capture system audio (auto card + wiring + activate)
sonicanvas graph [profile]                      current audio topology (with capture/playback attribution)
sonicanvas physical | apps | plugins | hardware devices / apps / plugins / core state
sonicanvas debug tone|tap|record …              test tone / per-node meters / recording triage
sonicanvas doctor                               end-to-end self-check
```

`<profile>` accepts an id, prefix, or fuzzy name; `:ch` is a 1-based channel; every command takes `--json`. Default endpoint `http://127.0.0.1:7788` (override with `SONICANVAS_URL`).

## Privacy & architecture

Fully local, zero telemetry. Audio samples never leave the Swift core process:

```
Sonicanvas.app / browser GUI / CLI ──REST + SSE── native Swift control plane `sonicanvasd` (config · validation · persistence)
                                              │ JSON-lines protocol
                                              ▼
                              sc-audio core (resident Swift process)
                              capture · mix · filter · playback · record · meters
```

Deep dives: [architecture.md](architecture.md) (modules · protocols · data structures) | [audio-dev.md](docs/audio-dev.md) (development field notes) | [feedback.md](docs/feedback.md) (evolution log)

## Known limitations

- Per-app capture covers **app processes** only: bare CLI tools like `afplay` can't be tapped
- No **audio injection into apps** (macOS has no per-process injection API): to feed a recording app, route through a virtual sound card — sonicanvas rejects such direct wires with a pointer to the workaround
- Instrument plugins (MIDI synths with no audio input) aren't supported yet
- Ad-hoc signing means every rebuild looks like a new app to macOS and re-prompts permissions; proper distribution needs Developer ID + notarization
- Config files from pre-1.0 versions aren't compatible: export profiles as JSON from the old version, import in the new one

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). The short version:

```bash
npm test              # control-plane suite (Swift, hermetic) + web i18n checks — no audio hardware needed
npm run build:native  # compile the Swift core (un-skips the DSP tests)
npm run test:gui      # Playwright GUI regression (headless; npm i -D playwright first)
npm run build:dmg     # package Sonicanvas.app → DMG (driver included)
```

Zero npm runtime dependencies; the GUI is buildless vanilla JavaScript.

## License

[MIT](LICENSE)
