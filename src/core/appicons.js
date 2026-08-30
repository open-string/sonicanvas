/* 应用图标提取（GET /api/apps/icon?name=…）。
 *
 * 解析（应用名 → .app 路径）：
 *   1. 运行中进程表的 bundle 路径（核内 NSRunningApplication，最可靠）；
 *   2. 应用目录按名直查 `<dir>/<name>.app`（未运行应用的常见形态）；
 *   3. 应用目录浅扫描按包名匹配（60s 缓存；不逐包读 plist —— 可执行名≠包名的
 *      未运行应用解析不到，应用一旦运行由 1 兜住）。
 *
 * 提取（.app → PNG）：
 *   1. Info.plist CFBundleIconFile 的 .icns 经 iconutil 转 iconset 取 ~256px（确定性、
 *      无 QuickLook 依赖 —— 无头环境可用，CI 可测）；
 *   2. qlmanage 缩略图兜底（Assets.car-only 应用）。qlmanage 在无头环境可能挂死 ——
 *      强杀超时（SIGKILL），失败即放弃。
 *
 * 结果落盘缓存（cacheDir，键 = bundle 路径 + mtime 哈希）；同键请求单飞。
 * 找不到 / 提不出 → null（GUI <img> onerror 回退通用图形）。 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readdir, stat, copyFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { tmpdir, homedir } from 'node:os';
import { createHash } from 'node:crypto';

const run = promisify(execFile);

const APP_DIRS = [
  '/Applications',
  '/Applications/Utilities',
  '/System/Applications',
  '/System/Applications/Utilities',
  join(homedir(), 'Applications'),
];

let scanCache = { ts: 0, map: null }; // 小写包名（去 .app）→ bundle 路径
const SCAN_TTL = 60_000;

async function scanAppDirs() {
  if (scanCache.map && Date.now() - scanCache.ts < SCAN_TTL) return scanCache.map;
  const map = new Map();
  for (const dir of APP_DIRS) {
    const entries = await readdir(dir).catch(() => []);
    for (const e of entries) {
      if (!e.endsWith('.app')) continue;
      const key = e.slice(0, -4).toLowerCase();
      if (!map.has(key)) map.set(key, join(dir, e));
    }
  }
  scanCache = { ts: Date.now(), map };
  return map;
}

/** 应用名 → .app 路径（解析失败 null）。name 含路径分隔符一律拒绝（防穿越）。 */
async function resolveBundleFor(name, apps) {
  const fromTable = (apps || []).find((a) => a.name === name && a.bundle);
  if (fromTable && existsSync(fromTable.bundle)) return fromTable.bundle;
  if (!name || name.includes('/') || name.includes('..')) return null;
  for (const dir of APP_DIRS) {
    const p = join(dir, `${name}.app`);
    if (existsSync(p)) return p;
  }
  return (await scanAppDirs()).get(name.toLowerCase()) || null;
}

/** .app 内的 .icns 路径（CFBundleIconFile 可能不带后缀；缺键时试常见默认名）。 */
async function findIcns(appPath) {
  let iconName = null;
  try {
    const { stdout } = await run('plutil', ['-extract', 'CFBundleIconFile', 'raw', '-o', '-', join(appPath, 'Contents', 'Info.plist')], { timeout: 2000 });
    iconName = stdout.trim() || null;
  } catch { /* 缺键 / 无 Info.plist */ }
  const cands = [];
  if (iconName && !iconName.includes('/')) cands.push(iconName.endsWith('.icns') ? iconName : `${iconName}.icns`);
  cands.push('AppIcon.icns', 'app.icns', 'icon.icns');
  for (const c of cands) {
    const p = join(appPath, 'Contents', 'Resources', c);
    if (existsSync(p)) return p;
  }
  return null;
}

/** iconset 文件里选最接近 256px 的（@2x 记倍数；同距优先 ≥256）。 */
function pickIconsetPng(files) {
  let best = null;
  for (const f of files) {
    const m = f.match(/^icon_(\d+)x\d+(@2x)?\.png$/);
    if (!m) continue;
    const size = Number(m[1]) * (m[2] ? 2 : 1);
    const score = Math.abs(size - 256) - (size >= 256 ? 0.5 : 0);
    if (!best || score < best.score) best = { f, score };
  }
  return best?.f || null;
}

async function extractPng(appPath, outPng) {
  const tmp = await mkdtemp(join(tmpdir(), 'wwicon-'));
  try {
    const icns = await findIcns(appPath);
    if (icns) {
      const setDir = join(tmp, 'x.iconset');
      try {
        await run('iconutil', ['-c', 'iconset', icns, '-o', setDir], { timeout: 5000 });
        const pick = pickIconsetPng(await readdir(setDir).catch(() => []));
        if (pick) {
          await copyFile(join(setDir, pick), outPng);
          return true;
        }
      } catch { /* 损坏 icns 等：落到 qlmanage */ }
    }
    try {
      await run('qlmanage', ['-t', '-s', '256', '-o', tmp, appPath], { timeout: 5000, killSignal: 'SIGKILL' });
      const produced = join(tmp, `${basename(appPath)}.png`);
      if (existsSync(produced)) {
        await copyFile(produced, outPng);
        return true;
      }
    } catch { /* 超时/无 QuickLook：放弃 */ }
    return false;
  } finally {
    rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}

const inflight = new Map(); // 缓存键 → Promise<string|null>

/** 主入口：应用名 → 缓存 PNG 路径（null = 解析/提取失败）。 */
export async function appIconPng({ name, apps, cacheDir }) {
  const bundle = await resolveBundleFor(String(name || '').trim(), apps);
  if (!bundle) return null;
  const st = await stat(bundle).catch(() => null);
  if (!st?.isDirectory()) return null;
  const key = createHash('sha1').update(`${bundle}:${Math.floor(st.mtimeMs)}`).digest('hex');
  const out = join(cacheDir, `${key}.png`);
  if (existsSync(out)) return out;
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    await mkdir(cacheDir, { recursive: true });
    return (await extractPng(bundle, out)) ? out : null;
  })().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
