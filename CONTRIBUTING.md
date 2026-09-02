# Contributing to sonicanvas

Thanks for your interest! sonicanvas is a macOS audio routing studio: a Swift audio core + HAL driver underneath, a zero-dependency Node control plane, and a buildless vanilla-JS GUI on top. This page gets you productive quickly.

[中文提示：项目代码注释与提交历史以中文为主，英文 PR/issue 完全欢迎 —— 维护者双语。]

## Getting set up

```bash
git clone https://github.com/xiongyihui/sonicanvas.git
cd sonicanvas
npm run build:native     # compile the Swift audio core (needs Xcode Command Line Tools)
node bin/sonicanvas.js serve # daemon + GUI → http://127.0.0.1:7788
```

There are **zero npm runtime dependencies** — `npm install` is only needed for dev tooling (Playwright).

## Running the tests

```bash
npm test                 # backend suite: hermetic, no audio hardware needed, ~32s
```

Expectations:

- **Without `npm run build:native`**: a batch of tests skip — they exercise the real Swift DSP through `bin/sc-audio graph-selftest` and need the binary. **Skips here are expected, not failures.**
- **With the native build**: only the tests needing third-party plugins (Dragonfly Reverb installed locally) still skip.
- The suite runs against a fake audio helper (`test/fixtures/fake-audio-helper.mjs`), so it never touches your real audio devices.

GUI regression (headless Chromium against a hermetic daemon):

```bash
npm i -D playwright && npx playwright install chromium   # once
npm run test:gui
```

## Repository map

| Path | What |
|---|---|
| `native/sc-audio.swift` | resident audio core: capture, mixing, filters, playback, recording, meters |
| `native/virtual-audio.c` | HAL virtual audio driver (runs inside coreaudiod — highest-risk code in the repo) |
| `native/*_host.swift` | CLAP / AU / LV2 / VST3 plugin hosts |
| `src/core/` | Node control plane: engine (graph model), audiocore (core supervisor), driver, permissions |
| `src/api/` · `src/cli/` | REST+SSE server · CLI |
| `web/` | vanilla-JS GUI (no build step) |
| `test/` | `node --test` suites; hermetic by design |
| `architecture.md` | modules, protocols, data structures — read this first for anything non-trivial |

## Making changes

- **Match the local style.** Comments explain *why*, often with measured evidence; keep that bar.
- **Add or extend a test** for behavior changes. The hermetic harness makes most things testable without hardware — see `test/dsp.test.js` (real Swift DSP via `graph-selftest`) and `test/api.test.js` (fake helper + real server).
- **Audio-thread code is special.** In `driveMix` and anything it calls: no heap allocation, no dictionaries, no locks held across blocking work. In the HAL driver: the IO path takes `gIO_Mutex` only.
- Run `npm test` (and `npm run test:gui` for GUI changes) before opening the PR.

## Reporting bugs

Use the issue templates. For audio glitches, the output of `sonicanvas doctor` and `sonicanvas debug` plus your macOS version and audio device list makes triage far faster.

## Security

See [SECURITY.md](SECURITY.md) — please don't open public issues for vulnerabilities.
