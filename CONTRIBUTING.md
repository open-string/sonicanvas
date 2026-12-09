# Contributing to sonicanvas

Thanks for your interest! sonicanvas is a macOS audio routing studio: a Swift audio core + HAL driver underneath, a zero-dependency Node control plane, and a buildless vanilla-JS GUI on top. This page gets you productive quickly.

[中文提示：项目代码注释与提交历史以中文为主，英文 PR/issue 完全欢迎 —— 维护者双语。]

## Getting set up

```bash
git clone https://github.com/open-string/sonicanvas.git
cd sonicanvas
npm run build:native     # compile the Swift audio core (needs Xcode Command Line Tools)
npm run build:control    # compile the Swift control plane (sonicanvasd + CLI)
npm run serve            # daemon + GUI → http://127.0.0.1:17788
```

There are **zero npm runtime dependencies — the app is fully native Swift** (control plane + audio core + shell). `npm` is only a task runner; `npm install` is needed for dev tooling (Playwright, node stub helper).

## Running the tests

```bash
npm test                 # control-plane suite (Swift) + web i18n checks; hermetic, no audio hardware needed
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
| `native/control/` | Native Swift control plane (SPM): SonicanvasKit library (engine, audiocore, autolife, driver, permissions, HTTP/SSE) + `sonicanvasd` daemon + `sonicanvas` CLI + the test runner |
| `web/` | vanilla-JS GUI (no build step) |
| `test/` | i18n checks (`node --test`) + `fixtures/fake-audio-helper.mjs` (hermetic audio-core stub used by the Swift suite & GUI regression) |
| `architecture.md` | modules, protocols, data structures — read this first for anything non-trivial |

## Making changes

- **Match the local style.** Comments explain *why*, often with measured evidence; keep that bar.
- **Add or extend a test** for behavior changes. The hermetic harness makes most things testable without hardware — see `test/dsp.test.js` (real Swift DSP via `graph-selftest`) and `test/api.test.js` (fake helper + real server).
- **Audio-thread code is special.** In `driveMix` and anything it calls: no heap allocation, no dictionaries, no locks held across blocking work. In the HAL driver: the IO path takes `gIO_Mutex` only.
- Run `npm test` (and `npm run test:gui` for GUI changes) before opening the PR.
- **Third-party code needs a notice.** When you add or update a Rust dependency, vendor a library, or adapt code or icons from another project, register it in `scripts/third-party-notices.mjs` (if it is not a Rust crate) and run `node scripts/third-party-notices.mjs`. It regenerates `web/third-party-notices.html`, which both installers ship and the app shows under Settings → About. `--check` verifies the committed file is current. The script needs `cargo install cargo-about --locked --features cli`.
- **Record where code comes from.** If you derive code from another project, keep its copyright and license notice and say so in the file header. Do not copy code from GPL or other copyleft projects into MIT-licensed files.

## Reporting bugs

Use the issue templates. For audio glitches, the output of `sonicanvas doctor` and `sonicanvas debug` plus your macOS version and audio device list makes triage far faster.

## Security

See [SECURITY.md](SECURITY.md) — please don't open public issues for vulnerabilities.
