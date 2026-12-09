#!/usr/bin/env node
/* third-party-notices — 生成 web/third-party-notices.html（随 macOS .app 与 Windows 安装包分发，
 * 应用内「关于 → 开源许可」读取同一文件）。
 *
 * 两部分：
 *   1. COMPONENTS：手工维护的随包组件（vendored 源码、派生代码、图标）。新增 vendored 代码时在此登记。
 *   2. Windows 应用的 Rust 依赖：cargo-about 按 scripts/third-party/about.toml 生成（x86_64-pc-windows-msvc，
 *      不含构建与开发依赖）。
 *
 * 用法：node scripts/third-party-notices.mjs           重新生成
 *      node scripts/third-party-notices.mjs --check   与已提交文件比对，不一致时退出码 1
 * 依赖：cargo-about（cargo install cargo-about --locked --features cli）。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'web', 'third-party-notices.html');
const read = (p) => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n').trim();

const COMPONENTS = [
  {
    name: 'Apple “Creating an Audio Server Driver Plug-in” sample code',
    use: 'Object model, property dispatch and zero-timestamp scaffolding of the virtual audio driver (native/virtual-audio.c)',
    platforms: 'macOS', license: 'MIT-style (Apple)', file: 'scripts/third-party/apple-sample-code-LICENSE.txt',
  },
  {
    name: 'ggml',
    use: 'Inference runtime of the separator node (native/sprime/ggml_custom, with custom Metal kernels)',
    platforms: 'macOS', license: 'MIT', file: 'native/sprime/ggml_custom/LICENSE',
  },
  {
    name: 'CLAP',
    use: 'CLAP plugin hosting headers',
    platforms: 'macOS, Windows', license: 'MIT', file: 'windows/vendor/notices/CLAP-MIT.txt',
  },
  {
    name: 'VST 3 SDK interfaces (Steinberg)',
    use: 'VST3 plugin hosting interface definitions',
    platforms: 'Windows', license: 'MIT', file: 'windows/vendor/vst3/pluginterfaces/LICENSE.txt',
  },
  {
    name: 'LV2',
    use: 'LV2 plugin hosting headers',
    platforms: 'Windows', license: 'ISC', file: 'windows/vendor/lv2/COPYING',
  },
  {
    name: 'Serd',
    use: 'Turtle parser for LV2 plugin metadata',
    platforms: 'Windows', license: 'ISC', file: 'windows/vendor/serd/COPYING',
  },
  {
    name: 'JSON for Modern C++ (nlohmann/json)',
    use: 'JSON handling in the Windows audio core',
    platforms: 'Windows', license: 'MIT', file: 'windows/vendor/nlohmann/LICENSE.MIT',
  },
  {
    name: 'EarTrumpet',
    use: 'Per-app audio endpoint interface definitions',
    platforms: 'Windows', license: 'MIT (with excluded entities)', file: 'windows/vendor/notices/EarTrumpet-MIT.txt',
  },
  {
    name: 'Windows MIDI Services',
    use: 'Virtual MIDI device support',
    platforms: 'Windows', license: 'MIT', file: 'windows/vendor/notices/Windows-MIDI-Services-MIT.txt',
  },
  {
    name: 'Lucide',
    use: 'The pin / unpin icons in the user interface are adapted from Lucide',
    platforms: 'macOS, Windows', license: 'ISC', file: 'scripts/third-party/lucide-LICENSE.txt',
  },
];

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function cargoAbout() {
  const bin = [join(homedir(), '.cargo', 'bin', 'cargo-about'), 'cargo-about'].find((b) => b === 'cargo-about' || existsSync(b));
  try {
    return execFileSync(bin, [
      'generate', '-c', join(ROOT, 'scripts/third-party/about.toml'), join(ROOT, 'scripts/third-party/about.hbs'),
    ], { cwd: join(ROOT, 'windows', 'shell-rs'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  } catch (e) {
    console.error(`cargo-about 运行失败：${e.stderr || e.message}\n安装：cargo install cargo-about --locked --features cli`);
    process.exit(2);
  }
}

function build() {
  const comps = COMPONENTS.map((c, i) => `
<section class="lic" id="c${i + 1}">
  <h3>${esc(c.name)}</h3>
  <p class="meta">${esc(c.use)} · <b>${esc(c.platforms)}</b> · ${esc(c.license)}</p>
  <pre>${esc(read(c.file))}</pre>
</section>`).join('\n');
  const rust = cargoAbout().trim();
  const crateCount = new Set([...rust.matchAll(/<span>([^<]+)<\/span>/g)].map((m) => m[1])).size;
  return `<!DOCTYPE html>
<!-- 由 scripts/third-party-notices.mjs 生成，勿手改。 -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sonicanvas — Third-party notices</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 13px/1.5 -apple-system, "Segoe UI", sans-serif; margin: 0 auto; max-width: 860px; padding: 24px; }
  h1 { font-size: 20px; } h2 { font-size: 16px; margin-top: 32px; } h3 { font-size: 14px; margin: 0 0 4px; }
  .lic { border-top: 1px solid rgba(127,127,127,.3); padding: 14px 0; }
  .meta, .used-by { margin: 0 0 8px; opacity: .8; }
  .used-by span { display: inline-block; margin-right: 10px; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 12px; }
  pre { white-space: pre-wrap; font: 11.5px/1.45 ui-monospace, Menlo, Consolas, monospace; background: rgba(127,127,127,.1); padding: 10px; border-radius: 6px; margin: 0; }
</style>
</head>
<body>
<main>
<h1>Third-party notices</h1>
<p>Sonicanvas is released under the MIT License. It includes the third-party software listed below, each under its own license.
Sonicanvas 以 MIT 许可发布，并包含下列第三方软件，各自适用其许可证。</p>

<h2>Components</h2>
${comps}

<h2>Rust crates in the Windows app (${crateCount})</h2>
<p>Generated by cargo-about for the x86_64-pc-windows-msvc release build. The source code of every crate, including the
Mozilla Public License 2.0 crates, is available from <code>https://crates.io/crates/&lt;name&gt;/&lt;version&gt;</code>.</p>
${rust}
</main>
</body>
</html>
`;
}

const html = build();
if (process.argv.includes('--check')) {
  const current = existsSync(OUT) ? readFileSync(OUT, 'utf8') : '';
  if (current !== html) {
    console.error('web/third-party-notices.html 已过期：运行 node scripts/third-party-notices.mjs 重新生成');
    process.exit(1);
  }
  console.log('third-party notices up to date');
} else {
  writeFileSync(OUT, html);
  console.log(`wrote ${OUT} (${(html.length / 1024).toFixed(0)} KiB)`);
}
