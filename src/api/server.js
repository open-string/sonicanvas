import { createServer as httpCreateServer } from 'node:http';
import { readFile, mkdir, readdir, stat } from 'node:fs/promises';
import { readFileSync, copyFileSync } from 'node:fs';
import { join, extname, normalize, dirname, resolve, sep, basename } from 'node:path';
import { RoutingEngine } from '../core/engine.js';
import { AudioCore, defaultHelperCmd } from '../core/audiocore.js';
import { AutoLife } from '../core/autolife.js';
import { listPhysical, listApps, resolveAppBundle } from '../core/physical.js';
import { appIconPng } from '../core/appicons.js';
import { normalizeSoundcards, removeSoundcardNodesByUid } from '../core/soundcards.js';
import { freeSpot } from '../core/placement.js';
import { execFile as pexecFile } from 'node:child_process';
import { promisify as ppromisify } from 'node:util';
const prun = ppromisify(pexecFile);
let appPickBusy = false; // 文件选择对话框单飞守卫

/** 应用选择对话框（单飞：同一时刻最多一个，daemon 宿主进程弹出）。
 *  AppleScript choose file 类型用 UTI；取消返回 null。超时 5 分钟。 */
async function pickAppBundleDialog() {
  const script = 'POSIX path of (choose file of type {"com.apple.application-bundle"} '
    + 'with prompt "选择要添加的应用" default location (POSIX file "/Applications"))';
  try {
    const { stdout } = await prun('osascript', ['-e', script], { timeout: 300_000 });
    const path = stdout.trim();
    return path || null;
  } catch (err) {
    if (/(-128|cancel|取消)/i.test(String(err.stderr || err.message))) return null; // 用户取消
    throw err;
  }
}

/** 音频文件选择对话框（播放器节点）：public.audio 覆盖 CoreAudio 可解码的全部格式。 */
async function pickAudioFileDialog() {
  const script = 'POSIX path of (choose file of type {"public.audio"} with prompt "选择音频文件")';
  try {
    const { stdout } = await prun('osascript', ['-e', script], { timeout: 300_000 });
    const path = stdout.trim();
    return path || null;
  } catch (err) {
    if (/(-128|cancel|取消)/i.test(String(err.stderr || err.message))) return null; // 用户取消
    throw err;
  }
}
import { createPerms } from '../core/perms.js';
import { checkBundledDriver, installBundledDriver } from '../core/driver.js';
import { PluginCatalog } from '../core/plugins.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};

const slug = (name) => 'hw_' + String(name).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_|_$/g, '');

/** 新建/首启 Profile 的默认画布：虚拟声卡 + 信号发生器 + 录音机，连线成演示回路
 *  （tone → 声卡播放侧：其他 App 选 sonicanvas 输入设备即可录到测试音；声卡采集侧 → 录音机）。
 *  驱动不可用（vaCreate 失败）→ 跳过声卡及其连线，其余节点照常（开箱即有可玩内容）。 */
async function seedProfileCanvas({ engine, hardware }, profile) {
  const pid = profile.id;
  let card = null;
  try { card = hardware?.vaCreate ? await hardware.vaCreate({ name: 'Sonicanvas 虚拟声卡', channels: 2 }) : null; } catch { /* 驱动不可用：无卡继续 */ }
  const tone = engine.addNode(pid, { kind: 'tone', pinned: true, ...freeSpot(profile.nodes, 36, 36) });
  const rec = engine.addNode(pid, { kind: 'recorder', pinned: true, ...freeSpot(profile.nodes, 390, 36) });
  if (card) {
    const sc = engine.addNode(pid, {
      kind: 'soundcard',
      device: { id: slug(card.name), name: card.name, uid: card.uid },
      channels: card.channels, pinned: true, ...freeSpot(profile.nodes, 780, 36),
    });
    engine.addEdge(pid, { from: { node: tone.id, ch: 0 }, to: { node: sc.id, ch: 0 } });
    engine.addEdge(pid, { from: { node: sc.id, ch: 0 }, to: { node: rec.id, ch: 0 } });
  }
}

const APP_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

// 最近事件读取钩子：routes 表在模块级定义，由 createApiServer 注入当前 server 的缓冲读取器
let recentEventsHook = () => [];
let pushEventHook = null; // 同上：routes 处产生事件（如插件扫描失败）→ 环形缓冲

/** 用户图变更统一包裹：变更前捕获撤销快照，抛错则回退栈（失败的操作不消耗撤销历史、
 *  也不清空 redo）。600ms 内同 profile 的连续请求合并为一步（Delete 批删 = 一次 ⌘Z）。 */
function withUndo(c, fn, status) {
  const depth = c.engine.undoDepth();
  c.engine.captureUndo(c.params[0]);
  try {
    return ok(fn(), status);
  } catch (err) {
    c.engine.discardUndoAbove(depth);
    throw err;
  }
}

const ROUTES = [
  ['GET', /^\/api\/health$/, (c) => ok({
    ok: true, app: 'sonicanvas', version: 3, appVersion: APP_VERSION,
    profiles: c.engine.profiles.size,
    activeProfileId: c.engine.activeProfileId,
    hardware: !!c.hardware?.started,
  })],
  ['GET', /^\/api\/profiles$/, (c) => ok({ ...c.engine.snapshot(), undoDepth: c.engine.undoDepth(), redoDepth: c.engine.redoDepth() })],
  // 用户偏好（多端同步，随 config.json 持久化；SSE preferences 事件广播）
  ['GET', /^\/api\/preferences$/, (c) => ok(c.engine.getPreferences())],
  ['PUT', /^\/api\/preferences$/, (c) => ok(c.engine.updatePreferences(c.body || {}))],
  // 最近事件（核生命周期/自动节点/驱动安装…环形缓冲，最新在后；SSE event-log 实时追加）
  ['GET', /^\/api\/events\/log$/, () => ok({ events: recentEventsHook() })],
  // GUI 轻量日志上报（doAction 捕获的错误 → daemon stdout/daemon.log，便于离线排查）
  ['POST', /^\/api\/log$/, (c) => {
    const { level = 'error', message = '', stack = '' } = c.body || {};
    const msg = String(message).slice(0, 500).replace(/\s+/g, ' ');
    const st = String(stack || '').split('\n').slice(0, 4).join(' | ');
    console.log(`[gui ${level}] ${msg}${st ? '  ' + st : ''}`);
    return ok({ logged: true });
  }],
  ['POST', /^\/api\/profiles$/, async (c) => {
    const p = c.engine.addProfile(c.body);
    if (c.body?.seed) await seedProfileCanvas(c, p); // seed:true → 新建即带默认画布（声卡/tone/录音）
    return ok(p, 201);
  }],
  ['GET', /^\/api\/profiles\/([^/]+)$/, (c) => ok(c.profile())],
  ['PATCH', /^\/api\/profiles\/([^/]+)$/, (c) => ok(c.engine.updateProfile(c.params[0], c.body))],
  ['DELETE', /^\/api\/profiles\/([^/]+)$/, (c) => ok(c.engine.removeProfile(c.params[0]))],
  ['POST', /^\/api\/profiles\/([^/]+)\/activate$/, (c) => ok(c.engine.activate(c.params[0]))],
  // Profile 导出/导入（JSON 文件分享）：导出为原始 JSON（非 {ok,data} 信封，GUI blob 下载）；
  // 导入重建为新 Profile（id 全部重生成、重名加序号）—— body {profile:{name,nodes,edges}}
  ['GET', /^\/api\/profiles\/([^/]+)\/export$/, (c) => {
    const p = c.profile();
    const payload = { app: 'sonicanvas', exportedAt: new Date().toISOString(), profile: { name: p.name, nodes: p.nodes, edges: p.edges } };
    return { status: 200, body: JSON.stringify(payload, null, 2), headers: { 'Content-Disposition': `attachment; filename="sonicanvas-${slug(p.name)}.json"` } };
  }],
  ['POST', /^\/api\/profiles\/import$/, (c) => ok(c.engine.importProfile((c.body || {}).profile || c.body), 201)],
  // 画布撤销（⌘Z/⇧⌘Z）：最近一次用户图操作（节点/连线增删改/移动/参数）；
  // 自动生命周期与服务端编排不入栈 —— 撤销的永远是用户自己的操作。
  // 响应附带双向栈深 —— GUI 据此置灰 undo/redo 按钮（栈空 = 无可撤销/重做）
  ['POST', /^\/api\/undo$/, (c) => {
    const r = c.engine.undo();
    return ok({ ...r, undoDepth: c.engine.undoDepth(), redoDepth: c.engine.redoDepth() });
  }],
  ['POST', /^\/api\/redo$/, (c) => {
    const r = c.engine.redo();
    return ok({ ...r, undoDepth: c.engine.undoDepth(), redoDepth: c.engine.redoDepth() });
  }],
  ['POST', /^\/api\/profiles\/([^/]+)\/nodes$/, (c) => withUndo(c, () => {
    // kind=block + blockId：从 Block 库实例化（内嵌定义副本 —— 删库不坏图）
    if (c.body?.kind === 'block' && c.body.blockId && !c.body.block) {
      const def = c.engine.getBlockDef(c.body.blockId);
      if (!def) throw new Error(`block not found: ${c.body.blockId}`);
      return c.engine.addNode(c.params[0], { ...c.body, block: def });
    }
    return c.engine.addNode(c.params[0], c.body);
  }, 201)],
  // ---- Block 库（v14）：画布多选存块 / 列表 / 删除 / 导入导出（.scblock）/ 解散 ----
  ['GET', /^\/api\/blocks$/, (c) => ok(c.engine.listBlocks())],
  ['POST', /^\/api\/blocks$/, (c) => {
    const { profileId, nodeIds, name } = c.body || {};
    if (!profileId) throw new Error('profileId is required');
    return ok(c.engine.saveBlockFromSelection(profileId, nodeIds, name), 201);
  }],
  ['DELETE', /^\/api\/blocks\/([^/]+)$/, (c) => ok(c.engine.removeBlock(c.params[0]))],
  ['GET', /^\/api\/blocks\/([^/]+)\/export$/, (c) => {
    const def = c.engine.getBlockDef(c.params[0]);
    if (!def) throw new Error(`block not found: ${c.params[0]}`);
    const payload = { app: 'sonicanvas', kind: 'block', exportedAt: new Date().toISOString(), block: { name: def.name, nodes: def.nodes, edges: def.edges } };
    return { status: 200, body: JSON.stringify(payload, null, 2), headers: { 'Content-Disposition': `attachment; filename="sonicanvas-${slug(def.name)}.scblock"` } };
  }],
  ['POST', /^\/api\/blocks\/import$/, (c) => ok(c.engine.importBlockDef((c.body || {}).block || c.body), 201)],
  ['POST', /^\/api\/profiles\/([^/]+)\/nodes\/([^/]+)\/dissolve$/, (c) => withUndo(c, () => c.engine.dissolveBlock(c.params[0], c.params[1]))],
  ['PATCH', /^\/api\/profiles\/([^/]+)\/nodes\/([^/]+)$/, (c) => withUndo(c, () => c.engine.updateNode(c.params[0], c.params[1], c.body))],
  // MIDI 输入源列表（硬件 CoreMIDI sources；键盘虚拟设备恒可用由 GUI 侧渲染）
  ['GET', /^\/api\/midi$/, async (c) => ok(c.hardware ? await c.hardware.midiList() : { devices: [] })],
  // 键盘虚拟 MIDI 弹奏：{nodeId, note, on, velocity} → 核内按 midi 节点路由到乐器插件
  ['POST', /^\/api\/midi\/keys$/, async (c) => {
    const { nodeId, note, on = true, velocity = 100 } = c.body || {};
    if (!nodeId) throw new Error('nodeId required');
    const profile = c.engine.activeProfile();
    const node = profile?.nodes.find((n) => n.id === nodeId);
    if (!node || node.kind !== 'midi') throw new Error(`midi node not found in active profile: ${nodeId}`);
    if (!c.hardware) throw new Error('audio core not available');
    return ok(await c.hardware.midiNote(nodeId, { on: !!on, note: Number(note), velocity: Number(velocity) }));
  }],
  // 插件原生编辑器开关：{open:true|false} → 核进程弹/收独立原生窗口（卡片照常可用）。
  // 核错误码（no native ui / no gui session / not loaded）原样透传，GUI 侧本地化。
  ['POST', /^\/api\/profiles\/([^/]+)\/nodes\/([^/]+)\/plugin-gui$/, async (c) => {
    const profile = c.profile();
    const id = safeDecode(c.params[1]);
    const node = profile.nodes.find((n) => n.id === id);
    if (!node) throw new Error(`node not found: ${id}`);
    if (node.kind !== 'plugin') throw new Error('not a plugin node');
    if (!c.hardware) throw new Error('audio core not available');
    const open = !(c.body && c.body.open === false);
    return ok(await c.hardware.pluginGui(node.id, open));
  }],
  ['DELETE', /^\/api\/profiles\/([^/]+)\/nodes\/([^/]+)$/, async (c) => {
    await assertNodeDeletable(c);
    return withUndo(c, () => c.engine.removeNode(c.params[0], c.params[1]));
  }],
  ['POST', /^\/api\/profiles\/([^/]+)\/edges$/, (c) => {
    // 技术可行性校验：设备源/目标必须能解析到真实硬件（核内设备表），否则拒绝 ——
    // 不建立永远无声的连线；应用节点不在运行时允许连接（期望流，虚线待命，应用启动即接通）
    if (c.hardware?.ready) {
      const profile = c.engine.resolveProfile(c.params[0]);
      const spec = c.body || {};
      const node = (id) => profile?.nodes.find((n) => n.id === id);
      const from = node(spec.from?.node);
      const to = node(spec.to?.node);
      if (from && (from.kind === 'input' || from.kind === 'system') && !c.hardware.findInput(from.ref?.id, from.ref?.name)) {
        throw new Error(`无法建立音频流：输入设备「${from.ref?.name || from.ref?.id}」不存在（可能已移除）`);
      }
      if (from && from.kind === 'soundcard' && !c.hardware.findCard(from.ref?.id, from.ref?.name, from.ref?.uid)) {
        throw new Error(`无法建立音频流：声卡「${from.ref?.name || from.ref?.id}」不存在（可能已删除）`);
      }
      if (to && to.kind === 'device' && !c.hardware.findOutput(to.ref?.id, to.ref?.name)) {
        throw new Error(`无法建立音频流：输出设备「${to.ref?.name || to.ref?.id}」不存在（可能已移除）`);
      }
      if (to && to.kind === 'soundcard' && !c.hardware.findCard(to.ref?.id, to.ref?.name, to.ref?.uid)) {
        throw new Error(`无法建立音频流：声卡「${to.ref?.name || to.ref?.id}」不存在（可能已删除）`);
      }
    }
    return withUndo(c, () => c.engine.addEdge(c.params[0], c.body), 201);
  }],
  ['PATCH', /^\/api\/profiles\/([^/]+)\/edges\/([^/]+)$/, (c) => withUndo(c, () => c.engine.updateEdge(c.params[0], c.params[1], c.body))],
  ['DELETE', /^\/api\/profiles\/([^/]+)\/edges\/([^/]+)$/, (c) => withUndo(c, () => c.engine.removeEdge(c.params[0], c.params[1]))],
  ['GET', /^\/api\/physical$/, async (c) => ok(await listPhysical({ refresh: c.query.get('refresh') === '1', hardware: c.hardware }))],
  // ---- sonicanvas 虚拟声卡（SonicanvasVirtualAudio HAL 驱动，动态通道数） ----
  ['GET', /^\/api\/vdevices$/, async (c) => {
    if (!c.hardware?.ready) return ok({ driver: false, devices: [] });
    try { return ok({ driver: true, devices: await c.hardware.vaList() }); }
    catch { return ok({ driver: false, devices: [] }); }
  }],
  ['POST', /^\/api\/vdevices$/, async (c) => {
    const { name, channels = 2 } = c.body || {};
    if (!c.hardware?.vaCreate) throw new Error('需要音频核（bin/sc-audio 缺失或未启动）');
    const n = String(name || '').trim();
    if (!n || n.length > 96) throw new Error('name is required（1..96 字符）');
    const ch = Math.round(Number(channels));
    if (!Number.isInteger(ch) || ch < 1 || ch > 64) throw new Error('channels must be an integer between 1 and 64');
    const created = await c.hardware.vaCreate({ name: n, channels: ch });
    // 创建成功 → 默认上画布（生效 Profile 优先；无生效且有唯一 Profile 用之；全无 → 新建不激活）
    let profile = c.engine.activeProfile();
    if (!profile && c.engine.profiles.size === 1) profile = [...c.engine.profiles.values()][0];
    if (!profile) profile = c.engine.addProfile({ name: 'Profile 1' });
    let nodeId = null;
    try {
      const ys = profile.nodes.filter((x) => (x.x ?? -1) >= 780 && (x.x ?? -1) < 1020).map((x) => x.y ?? 0);
      const spot = freeSpot(profile.nodes, 780, ys.length ? Math.max(...ys) + 172 : 36);
      const node = c.engine.addNode(profile.id, {
        kind: 'soundcard',
        device: { id: slug(created.name), name: created.name, uid: created.uid },
        channels: ch,
        x: spot.x, y: spot.y,
      });
      nodeId = node.id;
    } catch { /* 同名节点已存在：不再重复上画布 */ }
    pushEventHook?.(`虚拟声卡已创建：${created.name}（${ch} 通道）`);
    return ok({ ...created, profileId: profile.id, nodeId }, 201);
  }],
  ['PATCH', /^\/api\/vdevices\/([^/]+)$/, async (c) => {
    const uid = c.params[0];
    if (!c.hardware?.vaUpdate) throw new Error('需要音频核（bin/sc-audio 缺失或未启动）');
    const { channels, name } = c.body || {};
    // 通道数变化 = 设备重配置：先静默停掉该设备端点（带活跃 IOProc 重配会死锁 HAL），再改驱动
    const before = (await c.hardware.vaList?.().catch(() => []))?.find?.((d) => d.uid === uid);
    if (channels !== undefined && before?.id != null) await c.hardware.quiesceDevice?.(before.id);
    const updated = await c.hardware.vaUpdate(uid, { channels, name });
    // coreaudiod 对「重配置」不发 devices.changed —— 主动刷新核设备表并广播 ambient；
    // 端点按当前图重建（新通道数）
    await c.hardware.devicesList?.().catch(() => {});
    c.engine.emit('ambient', { kind: 'devices' });
    if (channels !== undefined && updated?.id != null) c.hardware.restartDeviceEndpoints?.(updated.id);
    // 同步画布上的声卡节点（所有 Profile 内同 uid 的节点）
    for (const profile of c.engine.profiles.values()) {
      const node = profile.nodes.find((x) => x.kind === 'soundcard' && x.ref?.uid === uid);
      if (!node) continue;
      const patch = {};
      if (channels !== undefined) patch.channels = channels;
      if (name !== undefined) patch.name = name;
      if (Object.keys(patch).length) {
        try { c.engine.updateNode(profile.id, node.id, patch); } catch { /* 端口裁剪竞态：下一轮同步 */ }
      }
    }
    pushEventHook?.(`虚拟声卡已更新：${updated?.name || uid}${channels !== undefined ? `（${channels} 通道）` : ''}`);
    return ok(updated);
  }],
  ['DELETE', /^\/api\/vdevices\/([^/]+)$/, async (c) => {
    const uid = c.params[0];
    if (!c.hardware?.vaRemove) throw new Error('需要音频核（bin/sc-audio 缺失或未启动）');
    // 删设备前先静默停端点（活跃 IOProc 上拆设备同样会卡 HAL）
    const before = (await c.hardware.vaList?.().catch(() => []))?.find?.((d) => d.uid === uid);
    if (before?.id != null) await c.hardware.quiesceDevice?.(before.id);
    const removed = await c.hardware.vaRemove(uid);
    if (before?.name) pushEventHook?.(`虚拟声卡已删除：${before.name}`);
    removeSoundcardNodesByUid(c.engine, uid);
    return ok(removed);
  }],
  // 多格式插件目录（扫描缓存；?refresh=1 强制重扫 —— 探测在子进程，插件崩溃不影响 daemon）。
  // 响应按偏好过滤：pluginClap/pluginAu/pluginLv2/pluginVst3（布尔，默认全开）
  ['GET', /^\/api\/plugins$/, async (c) => {
    const r = await c.plugins.list({ refresh: c.query.get('refresh') === '1' });
    if (r?.error) {
      // 扫描失败进事件缓冲（与上一条同文案去重 —— GUI 每次重载都会拉一次目录）
      const last = recentEventsHook().at(-1);
      if (last?.msg !== `插件扫描失败: ${r.error}`) pushEventHook?.(`插件扫描失败: ${r.error}`);
    }
    const prefs = c.engine.getPreferences();
    const fmtPref = { clap: prefs.pluginClap, au: prefs.pluginAu, lv2: prefs.pluginLv2, vst3: prefs.pluginVst3 };
    const enabled = Object.entries(fmtPref).filter(([, on]) => on !== false).map(([f]) => f);
    if (enabled.length === 4) return ok(r); // 全开（缺省）—— 原样返回
    return ok({ ...r, plugins: r.plugins.filter((p) => enabled.includes(p.format || 'clap')) });
  }],
  ['GET', /^\/api\/apps$/, async (c) => ok(await listApps(c.hardware))],
  // 应用图标：从 .app bundle 提取 PNG（icon-cache 落盘缓存；解析不到/提不出 → 404，
  // GUI <img> onerror 回退通用图形 —— 404 也给短缓存，抑制画布重渲染的重复请求）
  ['GET', /^\/api\/apps\/icon$/, async (c) => {
    const name = String(c.query.get('name') || '').trim();
    if (!name) throw new Error('name required');
    const apps = await listApps(c.hardware).catch(() => []);
    const png = await appIconPng({ name, apps, cacheDir: join(c.homeDir, 'icon-cache') });
    if (!png) {
      return { status: 404, body: JSON.stringify({ ok: false, error: 'icon not found' }), headers: { 'Cache-Control': 'public, max-age=60' } };
    }
    return {
      status: 200,
      body: await readFile(png),
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' },
    };
  }],
  // 应用选择：body.path 直接解析（测试/CLI）；否则弹原生文件选择对话框（默认 /Applications）
  ['POST', /^\/api\/apps\/pick$/, async (c) => {
    if (c.body?.path) return ok(await resolveAppBundle(c.body.path));
    if (appPickBusy) throw new Error('文件选择窗口已打开，请先完成或取消');
    appPickBusy = true;
    try {
      const path = await pickAppBundleDialog();
      if (!path) return ok({ canceled: true });
      return ok(await resolveAppBundle(path));
    } finally {
      appPickBusy = false;
    }
  }],
  // 播放器节点音频文件选择（与应用选择共用单飞守卫 —— 同时最多一个系统对话框）
  ['POST', /^\/api\/player\/pick$/, async () => {
    if (appPickBusy) throw new Error('文件选择窗口已打开，请先完成或取消');
    appPickBusy = true;
    try {
      const path = await pickAudioFileDialog();
      return ok(path ? { path, name: path.split('/').pop() } : { canceled: true });
    } finally {
      appPickBusy = false;
    }
  }],
  // 权限（TCC）：状态查询 / 发起授权请求（触发系统弹窗）/ 打开系统设置对应隐私面板
  ['GET', /^\/api\/permissions$/, async (c) => ok(await c.perms.status())],
  ['POST', /^\/api\/permissions\/request$/, async (c) => ok(await c.perms.request(c.body?.kind))],
  ['POST', /^\/api\/permissions\/open-settings$/, (c) => ok(c.perms.openSettings(c.body?.kind))],
  ['POST', /^\/api\/devices\/control$/, async (c) => {
    // 系统设备音量/静音统一入口：scope=output 播放侧 / scope=input 录音侧
    //（input mute = 声卡输入静音，对该设备全部录音进程生效）
    const { hwId, scope = 'output', volume, mute } = c.body || {};
    if (!c.hardware?.setDeviceControl) throw new Error('需要音频核（bin/sc-audio 缺失或未启动）');
    if (hwId === undefined) throw new Error('hwId is required');
    if (volume === undefined && mute === undefined) throw new Error('volume or mute is required');
    return ok(await c.hardware.setDeviceControl(Number(hwId), scope === 'input' ? 'input' : 'output', { volume, mute }));
  }],
  // 系统默认输入/输出设备切换（GUI 设备行「设为默认」）
  ['POST', /^\/api\/system\/default$/, async (c) => {
    const { hwId, scope } = c.body || {};
    if (!c.hardware?.setDefaultDevice) throw new Error('需要音频核（bin/sc-audio 缺失或未启动）');
    const id = Number(hwId);
    if (!Number.isInteger(id)) throw new Error('hwId is required');
    if (scope !== 'input' && scope !== 'output') throw new Error('scope must be input or output');
    const dev = (c.hardware.devices || []).find((d) => d.id === id);
    if (!dev || (scope === 'input' ? dev.inputs : dev.outputs) <= 0) throw new Error(`device not found: ${id}`);
    return ok(await c.hardware.setDefaultDevice(id, scope));
  }],
  ['POST', /^\/api\/audio\/tone$/, async (c) => {
    const { profileId, freq = 440, ms = 1500, amp = 0.85 } = c.body || {};
    if (!profileId) throw new Error('profileId is required');
    if (!c.hardware?.tone) throw new Error('tone 需要音频核（bin/sc-audio 缺失或未启动）');
    return ok(await c.hardware.tone(profileId, { freq, ms, amp }));
  }],
  ['GET', /^\/api\/audio\/tap\/([^/]+)$/, (c) => ok(c.engine.tap(c.params[0]))],
  ['GET', /^\/api\/hardware$/, (c) => ok(c.hardware ? c.hardware.status() : { available: false, started: false })],
  ['GET', /^\/api\/system-audio$/, async (c) => ok(await systemAudioStatus(c.engine, c.hardware))],
  ['POST', /^\/api\/system-audio$/, async (c) => {
    const { action = 'on' } = c.body || {};
    if (!c.hardware || !c.hardware.available) throw new Error('hardware helper unavailable');
    if (action === 'on') return ok(await systemAudioOn(c.engine, c.hardware, c.body || {}));
    if (action === 'off') return ok(await systemAudioOff(c.engine, c.hardware));
    throw new Error('action must be on or off');
  }],
  ['POST', /^\/api\/record\/start$/, async (c) => {
    const nodeId = c.body?.nodeId;
    if (!nodeId) throw new Error('nodeId is required（录音机节点）');
    if (!c.hardware?.recordStart) throw new Error('录音需要音频核（bin/sc-audio 缺失或未启动）');
    const r = await c.hardware.recordStart(nodeId);
    const recNode = [...c.engine.profiles.values()].flatMap((p) => p.nodes).find((n) => n.id === nodeId);
    pushEventHook?.(`录音开始：${recNode?.name || recNode?.params?.name || '录音机'}`);
    c.broadcast?.('recordings', c.hardware.recordingStatus ? c.hardware.recordingStatus() : []);
    return ok(r, 201);
  }],
  ['GET', /^\/api\/record\/status$/, (c) => ok(c.hardware?.recordingStatus ? c.hardware.recordingStatus() : [])],
  ['POST', /^\/api\/record\/stop$/, async (c) => {
    const nodeId = c.body?.nodeId;
    if (!nodeId) throw new Error('nodeId is required（录音机节点）');
    if (!c.hardware?.recordStop) throw new Error('录音需要音频核（bin/sc-audio 缺失或未启动）');
    const r = await c.hardware.recordStop(nodeId);
    if (r.wav?.file) {
      const dest = r.wav.file;
      const named = c.body?.file
        ? c.body.file.startsWith('/') ? c.body.file : join(c.homeDir, 'recordings', c.body.file.endsWith('.wav') ? c.body.file : `${c.body.file}.wav`)
        : dest;
      if (named !== dest) {
        await mkdir(dirname(named), { recursive: true });
        copyFileSync(dest, named);
        r.wav.file = named;
      }
      pushEventHook?.(`录音完成：${basename(r.wav.file)} · ${Math.max(1, Math.round((r.wav.ms || 0) / 1000))}s`);
    }
    c.broadcast?.('recordings', c.hardware.recordingStatus ? c.hardware.recordingStatus() : []);
    return ok(r);
  }],
  // 最近录音文件（新→旧；录音保不住路径时的找回入口）
  ['GET', /^\/api\/record\/files$/, async (c) => {
    const dir = join(c.homeDir, 'recordings');
    const out = [];
    try {
      for (const name of await readdir(dir)) {
        if (!name.endsWith('.wav')) continue;
        const file = join(dir, name);
        try {
          const st = await stat(file);
          if (st.isFile()) out.push({ file, name, size: st.size, mtime: st.mtimeMs });
        } catch { /* 竞态删除 */ }
      }
    } catch { /* 目录不存在 = 尚无录音 */ }
    out.sort((a, b) => b.mtime - a.mtime);
    return ok(out.slice(0, 20));
  }],
  // 在 Finder 中定位录音文件（只允许 recordings 目录内，防路径穿越）
  ['POST', /^\/api\/record\/reveal$/, async (c) => {
    const file = String(c.body?.file || '');
    const dir = resolve(join(c.homeDir, 'recordings'));
    const abs = resolve(file);
    if (!abs.startsWith(dir + sep) || !abs.endsWith('.wav')) throw new Error('仅支持定位录音目录内的 WAV 文件');
    try { await stat(abs); } catch { throw new Error('录音文件不存在'); }
    await prun('open', ['-R', abs]);
    return ok({ revealed: abs });
  }],
];

export async function __systemAudioStatus(engine, hardware) {
  return systemAudioStatus(engine, hardware);
}

export async function __systemAudioOff(engine, hardware) {
  return systemAudioOff(engine, hardware);
}

export async function __systemAudioOn(engine, hardware, body) {
  return systemAudioOn(engine, hardware, body);
}

/** 删除保护（偏好 allowDeleteActive=false 默认生效）：正在播放/录音的应用、
 *  使用中的设备节点不可删，防止误删正在工作的路由；开启偏好后放行。
 *  无音频核（配置模式）时无活动信息，直接放行。 */
async function assertNodeDeletable(c) {
  if (c.engine.getPreferences().allowDeleteActive) return;
  const profile = c.engine.resolveProfile(c.params[0]);
  const node = profile && c.engine.resolveNode(profile, c.params[1]);
  if (!node) return; // 交给 removeNode 报 not found
  const hint = '可在设置中开启「允许删除使用中的节点」';
  if (node.kind === 'application' && c.hardware) {
    const apps = await listApps(c.hardware).catch(() => []);
    const info = apps.find((a) => a.name === node.ref?.name);
    if (info?.recording) throw new Error(`「${node.ref?.name}」正在录音，不能删除；${hint}`);
    if (info?.playing) throw new Error(`「${node.ref?.name}」正在播放，不能删除；${hint}`);
  }
  if ((node.kind === 'input' || node.kind === 'device' || node.kind === 'soundcard') && c.hardware?.devices) {
    const phys = await listPhysical({ hardware: c.hardware }).catch(() => null);
    if (node.kind === 'soundcard') {
      const entry = phys ? (phys.cards || []).find((x) => x.uid ? x.uid === node.ref?.uid : x.id === node.ref?.id) : null;
      const dev = entry && c.hardware.devices.find((d) => d.id === entry.hwId);
      if (dev && (dev.runningInput || dev.runningOutput)) {
        throw new Error(`「${node.ref?.name}」正在使用中（${dev.runningInput ? '录音' : '播放'}），不能删除；${hint}`);
      }
    } else {
      const list = phys ? (node.kind === 'input' ? phys.inputs : phys.outputs) : [];
      const entry = list.find((x) => x.id === node.ref?.id);
      const dev = entry && c.hardware.devices.find((d) => d.id === entry.hwId);
      const inUse = dev && (node.kind === 'input' ? dev.runningInput : dev.runningOutput);
      if (inUse) throw new Error(`「${node.ref?.name}」正在使用中（${node.kind === 'input' ? '录音' : '播放'}），不能删除；${hint}`);
    }
  }
}

/** sysroute 环回决策（路径收敛）：① 已有 sonicanvas 虚拟声卡（uid 前缀）优先 ——
 *  findLoopbackDevice 第一优先级；② 没有任何环回卡但自研驱动在场 → 现场创建
 *  专用 2ch 卡「Sonicanvas System Audio」（系统音频完全走自有链路，无需安装 BlackHole，
 *  卡常驻复用，off 不删）；③ 驱动也不在 → 回退传统环回（BlackHole 类）；
 *  仍无 → null（报不支持）。 */
async function ensureSysLoopback(hardware) {
  const existing = hardware.findLoopbackDevice();
  if (existing) return existing;
  if (typeof hardware.vaCreate === 'function') {
    try {
      const list = await hardware.vaList();
      let card = (list || []).find((d) => d.name === 'Sonicanvas System Audio');
      if (!card) card = await hardware.vaCreate({ name: 'Sonicanvas System Audio', channels: 2 });
      if (card) {
        const byUid = (hardware.devices || []).find((d) => d.uid && d.uid === card.uid);
        const ch = Number(card.channels || card.inputs || 2);
        return byUid || { id: card.id, name: card.name || 'Sonicanvas System Audio', inputs: ch, outputs: ch, virtual: true, uid: card.uid };
      }
    } catch { /* 驱动不在（va.list 报错）→ 回退传统环回 */ }
  }
  return hardware.findLoopbackDevice();
}

/** 物理输出兜底设备：非环回形态的首个有输出通道的设备（名称启发式与 physical.js 同源）。
 *  用于 sysroute 的 previous 丢失场景 —— 上个会话异常退出把默认输出留在环回卡时，
 *  不把用户的系统声音困在环回里（静音）。 */
function physicalOutputFallback(hardware) {
  return (hardware.devices || []).find((d) => (d.outputs || 0) > 0
    && !/blackhole|loopback|sonicanvas|weave|aggregate|virtual/i.test(d.name || '')) || null;
}

/** sysroute on：切默认输出到环回 + （可选 profileId）自动接线并激活该 Profile。 */
async function systemAudioOn(engine, hardware, body = {}) {
  const { profileId } = body;
  const loopback = await ensureSysLoopback(hardware);
  if (!loopback) throw new Error('未找到虚拟环回设备：可安装 sonicanvas 自研虚拟声卡驱动（SonicanvasVirtualAudio），或 BlackHole（brew install blackhole-2ch）');
  const prev = await hardware.getSystemDefaultOutput();
  if (!engine.meta.systemAudioPrev && prev && prev.id !== loopback.id) {
    engine.setMeta('systemAudioPrev', prev);
  } else if (!engine.meta.systemAudioPrev && (!prev || prev.id === loopback.id)) {
    // 默认输出已在环回上（上个会话异常退出/被杀残留）→ 记物理兜底，off 时有得恢复
    const fb = physicalOutputFallback(hardware);
    if (fb) engine.setMeta('systemAudioPrev', { id: fb.id, name: fb.name });
  }
  const okSet = await hardware.setSystemDefaultOutput(loopback.id);
  engine.setMeta('systemAudioActive', true);
  engine._changed();
  // 环回设备音量归一：环路的输出侧+输入侧各有一次设备音量（感知曲线），
  // 实测 0.62 时整环衰减 ~24 倍（-27dB）—— sysroute 期间强制 1.0（真实聆听设备不受影响），
  // off 时恢复原值。best-effort：失败不阻断 sysroute。
  let loopbackVolumeNormalized = false;
  try {
    const dev = (hardware.devices || []).find((d) => Number(d.id) === Number(loopback.id));
    if (engine.meta.systemAudioLoopVol === undefined && dev && typeof dev.outVolume === 'number') {
      engine.setMeta('systemAudioLoopVol', dev.outVolume);
    }
    await hardware.setDeviceControl(loopback.id, 'output', { volume: 1 });
    await hardware.setDeviceControl(loopback.id, 'input', { volume: 1 });
    loopbackVolumeNormalized = true;
  } catch { /* 音量不可设的环回设备：跳过 */ }
  let wired = null;
  if (profileId) {
    const profile = engine.resolveProfile(profileId);
    if (!profile) throw new Error(`profile not found: ${profileId}`);
    // 系统音频路由是「要生效的配置」——接线的同时激活该 Profile（全局唯一生效）；
    // 记住此前生效的 Profile，off 时还原（sysroute 不永久改变用户的生效选择）
    if (engine.activeProfileId !== profile.id) {
      engine.setMeta('systemAudioPrevProfileId', engine.activeProfileId ?? null);
      engine.activate(profile.id);
      engine.setMeta('systemAudioProfileId', profile.id);
    }
    // system 源节点（ref 指向环回输入）+ 原输出设备节点 + 直连声道连线
    const sysRef = { id: `${slug(loopback.name)}_in`, name: `${loopback.name} (Input)` };
    let sysNode = profile.nodes.find((n) => n.kind === 'system' && n.ref?.id === sysRef.id);
    if (!sysNode) sysNode = engine.addNode(profile.id, { kind: 'system', ref: sysRef, channels: 2 });
    const prevOut = engine.meta.systemAudioPrev;
    let outNode = null;
    if (prevOut) {
      const outRef = { id: `${slug(prevOut.name)}_out`, name: `${prevOut.name} (Output)` };
      outNode = profile.nodes.find((n) => n.kind === 'device' && n.ref?.id === outRef.id);
      if (!outNode) outNode = engine.addNode(profile.id, { kind: 'device', device: outRef, channels: 2 });
      for (let ch = 0; ch < 2; ch++) {
        try {
          engine.addEdge(profile.id, { from: { node: sysNode.id, ch }, to: { node: outNode.id, ch } });
        } catch {
          /* 已连线等情形 */
        }
      }
    }
    wired = { profileId: profile.id, source: sysNode.id, output: outNode?.id || null };
  }
  if (okSet) pushEventHook?.('系统声音采集已开启');
  return { active: okSet, loopback: { id: loopback.id, name: loopback.name }, previousOutput: engine.meta.systemAudioPrev, wired, loopbackVolumeNormalized };
}

/** sysroute off：默认输出还原 + Profile 生效还原 + 环回音量还原。 */
async function systemAudioOff(engine, hardware) {
  const prev = engine.meta.systemAudioPrev;
  let restored = null;
  let restoredTo = null; // 实际恢复到的设备（prev 缺失走兜底时 ≠ prev）
  if (prev) {
    restored = await hardware.setSystemDefaultOutput(prev.id);
    restoredTo = restored ? prev : null;
  }
  // 兜底：previous 缺失/恢复失败且当前默认仍指向环回卡 → 恢复物理输出
  //（否则用户系统声音被困在环回里 = 全系统静音，观感即「sonicanvas 弄哑了我的电脑」）
  const loop = hardware.findLoopbackDevice?.();
  const current = restored ? null : await hardware.getSystemDefaultOutput().catch(() => null);
  if (!restored && loop && current && current.id === loop.id) {
    const fb = physicalOutputFallback(hardware);
    if (fb && fb.id !== loop.id) {
      restored = await hardware.setSystemDefaultOutput(fb.id);
      restoredTo = fb;
      pushEventHook?.(`默认输出滞留环回卡，已恢复到 ${fb.name}`);
    }
  }
  engine.setMeta('systemAudioActive', false);
  // 恢复 sysroute 前生效的 Profile（仅当当前仍是 sysroute 激活的那个 ——
  // 用户在 sysroute 期间手动切换过则尊重当前选择）
  const prevProfileId = engine.meta.systemAudioPrevProfileId;
  const sysProfileId = engine.meta.systemAudioProfileId;
  if (prevProfileId && sysProfileId && engine.activeProfileId === sysProfileId
      && engine.profiles.has(prevProfileId)) {
    engine.activate(prevProfileId);
  }
  engine.deleteMeta('systemAudioPrevProfileId');
  engine.deleteMeta('systemAudioProfileId');
  // 恢复 sysroute 前记录的环回设备音量（真实聆听设备的音量从未被动过）
  if (engine.meta.systemAudioLoopVol !== undefined) {
    const loop = hardware.findLoopbackDevice?.();
    if (loop) {
      await hardware.setDeviceControl(loop.id, 'output', { volume: engine.meta.systemAudioLoopVol }).catch(() => {});
      await hardware.setDeviceControl(loop.id, 'input', { volume: engine.meta.systemAudioLoopVol }).catch(() => {});
    }
    engine.deleteMeta('systemAudioLoopVol');
  }
  engine._changed();
  pushEventHook?.('系统声音采集已关闭');
  return { active: false, restoredTo };
}

async function systemAudioStatus(engine, hardware) {
  if (!hardware || !hardware.available) return { supported: false, active: false };
  const loopback = hardware.findLoopbackDevice();
  // 无环回卡但自研驱动在场：on 时可现场建卡 —— 也算支持
  let driverAvailable = false;
  if (!loopback && typeof hardware.vaCreate === 'function') {
    driverAvailable = await hardware.vaList().then(() => true).catch(() => false);
  }
  const current = await hardware.getSystemDefaultOutput().catch(() => null);
  return {
    supported: !!loopback || driverAvailable,
    active: !!(engine.meta?.systemAudioActive && current && loopback && current.id === loopback.id),
    loopback: loopback ? { id: loopback.id, name: loopback.name } : null,
    currentDefaultOutput: current,
    previousOutput: engine.meta?.systemAudioPrev || null,
    // 送音模式（应用输入连线存在）：真实默认输入已被切到环回，
    // previousInput = 切换前的原默认输入 —— 录音应用此前的真实来源
    inputFeedActive: !!hardware._defInputOn,
    previousInput: hardware._defInputOn ? hardware._defInputPrev || null : null,
  };
}

/** 统一成功信封：{ok:true, data}。 */
function ok(data, status = 200) {
  return { status, body: JSON.stringify({ ok: true, data }) };
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** 统一失败信封：{ok:false, error}。 */
function fail(err, status) {
  const code = status || (/not found/.test(err.message) ? 404 : 400);
  return { status: code, body: JSON.stringify({ ok: false, error: err.message }) };
}

export function createApiServer({ engine, webRoot, hardware, homeDir, perms, plugins, onEvent = null, recentEvents = () => [], pushEvent = null }) {
  const sseClients = new Set();
  const pluginCatalog = plugins || new PluginCatalog();
  onEvent?.((entry) => broadcast('event-log', entry)); // startServer 的环形缓冲 → SSE 实时推送
  recentEventsHook = recentEvents; // routes 表在模块级：经钩子读取当前 server 的缓冲
  pushEventHook = pushEvent;

  // profiles 快照附带撤销栈深（GUI 置灰 undo/redo 按钮）—— 快照本身不变，只加两个键
  engine.on('profiles', (snapshot) => broadcast('profiles', { ...snapshot, undoDepth: engine.undoDepth(), redoDepth: engine.redoDepth() }));
  engine.on('levels', (levels) => broadcast('levels', levels));
  engine.on('preferences', (prefs) => broadcast('preferences', prefs));
  // 音频系统事件（应用播放/录音状态、设备/默认设备变化）→ GUI 即时刷新
  engine.on('apps', (apps) => broadcast('apps', apps));
  engine.on('ambient', (info) => broadcast('ambient', info));
  // 核侧源/输出端点启动失败 → GUI toast（无声故障不再静默）
  engine.on('source-error', (info) => broadcast('source-error', info));
  // 插件加载失败（降级直通）→ GUI toast + 节点徽标
  engine.on('plugin-status', (info) => broadcast('plugin-status', info));
  // TCC 权限变化（tccd 落库 → mtime 监视 → 重查）→ GUI 红点/chip 事件化更新，零轮询
  engine.on('perms', (pm) => broadcast('perms', pm));
  if (perms?.watch) {
    let lastSent = null;
    perms.watch(async () => {
      try {
        const pm = await perms.status();
        if (JSON.stringify(pm) !== JSON.stringify(lastSent)) {
          lastSent = pm;
          engine.emit('perms', pm);
        }
      } catch { /* 瞬态 */ }
    });
  }

  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) res.write(payload);
  }

  const server = httpCreateServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;

    // 防 Cross-Site 驱动（审计/kimi 一1）：浏览器跨源请求必带 Origin 且 ≠ 本源 → 拒绝。
    // GUI 由本 daemon 同源伺服（Origin == 本源），curl/CLI 无 Origin —— 均不受影响；
    // 恶意网页从此无法读设备/Profile 表，也无法经预检/简单请求驱动音量、录音、TCC 弹窗。
    const origin = req.headers.origin;
    if (origin) {
      const host = req.headers.host || '';
      if (origin !== `http://${host}` && origin !== `https://${host}`) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'cross-origin request rejected' }));
        return;
      }
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    if (path === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ ok: true })}\n\n`);
      sseClients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 15000);
      req.on('close', () => {
        clearInterval(ping);
        sseClients.delete(res);
      });
      return;
    }

    if (path.startsWith('/api/')) {
      let body = null;
      if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT') {
        const chunks = [];
        let size = 0;
        try {
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 10 * 1024 * 1024) throw new Error('body too large');
            chunks.push(chunk);
          }
          body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') : null;
        } catch (err) {
          respond(res, fail(new Error(`invalid JSON body: ${err.message}`)));
          return;
        }
      }
      const ctx = {
        engine,
        broadcast: (event, data) => broadcast(event, data),
        body,
        hardware,
        homeDir,
        perms,
        plugins: pluginCatalog,
        query: url.searchParams,
        params: null,
        profile() {
          const key = safeDecode(this.params[0]);
          const p = engine.resolveProfile(key);
          if (!p) throw new Error(`profile not found: ${key}`);
          return p;
        },
      };
      for (const [method, re, handler] of ROUTES) {
        const m = path.match(re);
        if (m && req.method === method) {
          ctx.params = m.slice(1).map(safeDecode);
          try {
            const result = await handler(ctx);
            respond(res, result);
          } catch (err) {
            respond(res, fail(err));
          }
          return;
        }
      }
      respond(res, fail(new Error(`no route: ${req.method} ${path}`), 404));
      return;
    }

    // static GUI（no-cache：始终回源校验，改版后刷新即生效）
    try {
      const rel = path === '/' ? 'index.html' : normalize(path).replace(/^(\.\.[/\\])+/, '').replace(/^\/+/, '');
      const file = join(webRoot, rel);
      if (!file.startsWith(webRoot)) throw new Error('forbidden');
      const data = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    }
  });

  server.engine = engine;
  server.hardware = hardware || null;
  server.shutdown = async () => {
    for (const res of sseClients) res.end();
    sseClients.clear();
    server.autolife?.stop();
    hardware?.stop();
    engine.stop();
    await new Promise((resolve) => server.close(resolve));
  };
  return server;
}

function respond(res, result) {
  res.writeHead(result.status, { 'Content-Type': 'application/json', ...(result.headers || {}) });
  res.end(result.body);
}

/** Convenience: create engine + server bound to a port. */
/** 驱动安装 + 首启种子的启动编排（独立导出供密闭测试注入 check/install/seed）：
 *  每次启动都比对随包驱动与系统 HAL 目录 —— 缺失或版本更新（主二进制指纹不一致，
 *  check='needs-install'）→ 管理员授权安装/覆盖（异步不阻断 listen；用户取消只跳过
 *  本次，下次启动仍会提示）。absent（开发模式无随包驱动）/ current（已装同版）→ no-op。
 *  全新安装（零 Profile + firstRunSeed）等驱动落定后再播种 —— coreaudiod 刚重启时
 *  常驻核的 HAL 连接需要短暂恢复期；非全新安装不 seed（老用户画布不动）。
 *  曾把安装锁死在首启门里：只要有任何 Profile，驱动就永远不会装/更新 —— 老用户升级
 *  新版驱动、或有旧数据但没装过驱动的场景全部落空。 */
export async function setupBundledDriver({
  appRoot, engine, hardware, firstRunSeed, seedFirstRun, pushEvent = () => {},
  check = checkBundledDriver, install = installBundledDriver, seedDelayMs = 2000,
}) {
  if (!hardware) return { status: 'skipped' };
  const log = (m) => { console.log(`[driver] ${m}`); pushEvent(m); };
  const freshInstall = firstRunSeed && engine.profiles.size === 0;
  const driverCheck = check(appRoot);
  if (driverCheck !== 'needs-install') {
    if (freshInstall) await seedFirstRun();
    return { status: driverCheck };
  }
  const installing = install({ appRoot, logger: log })
    .catch((err) => { console.log(`[driver] ${String(err)}`); pushEvent(`驱动安装失败: ${err.message}`); });
  if (freshInstall) {
    installing.finally(() => { setTimeout(() => seedFirstRun().catch(() => {}), seedDelayMs).unref?.(); });
  }
  return { status: 'install-started' };
}

export async function startServer({ port = 7788, host = '127.0.0.1', home, webRoot, useHardware = true, helperCmd, autolife = true, plugins, firstRunSeed = true }) {
  const engine = new RoutingEngine({ home });
  const root = webRoot || new URL('../../web/', import.meta.url).pathname;
  const cmd = helperCmd || defaultHelperCmd(new URL('../..', import.meta.url).pathname);
  // 最近事件环形缓冲（kimi UX#2：错误恢复引导）—— 核生命周期/自动节点/驱动安装等
  // 值得用户知道的事件；经 SSE 'event-log' 实时推送，设置「关于」页可回看。
  const eventLog = [];
  let emitEvent = null; // createApiServer 就绪后接 SSE 广播
  const pushEvent = (msg) => {
    const entry = { at: Date.now(), msg: String(msg).slice(0, 300) };
    eventLog.push(entry);
    if (eventLog.length > 80) eventLog.shift();
    try { emitEvent?.(entry); } catch { /* 广播失败不影响主流程 */ }
    return entry;
  };
  let hardware = null;
  if (useHardware && cmd) {
    const core = new AudioCore(engine, { helperCmd: cmd, logger: (m) => { console.log(`[audio-core] ${m}`); pushEvent(m); } });
    try {
      const ok = await core.start();
      if (ok) hardware = core;
    } catch (err) {
      core.stop();
    }
  }
  const server = createApiServer({ engine, webRoot: root, hardware, homeDir: home, perms: createPerms(cmd, () => hardware), plugins, onEvent: (fn) => { emitEvent = fn; }, recentEvents: () => [...eventLog], pushEvent });
  // 随包虚拟声卡驱动（仅打包 App）+ 首启种子：
  // 驱动每次启动比对（缺失/版本更新 → 安装，老用户也覆盖）；首启种子只在零 Profile 执行。
  const appRoot = new URL('../../', import.meta.url).pathname;
  const seedFirstRun = async () => {
    if (engine.profiles.size > 0) return; // 等待期间用户已自建 → 不打扰
    try {
      const p = engine.addProfile({ name: 'Profile 1' });
      await seedProfileCanvas({ engine, hardware }, p);
      engine.activate(p.id);
    } catch { /* 种子失败不阻断启动 */ }
  };
  await setupBundledDriver({ appRoot, engine, hardware, firstRunSeed, seedFirstRun, pushEvent });
  // 虚拟声卡归一化：设备表就绪/变化时，把拆分形态的虚拟双向设备节点合并为 soundcard 节点
  if (hardware) {
    const syncCards = () => {
      try { normalizeSoundcards(engine, hardware.devices); } catch { /* 设备表瞬态 */ }
    };
    engine.on('ambient', (info) => { if (info?.kind === 'devices') syncCards(); });
    syncCards();
  }
  // 自动节点生命周期：服务端裁决（需要音频核的实时应用/设备状态；测试可关闭/调宽限）
  if (hardware && autolife) {
    const life = new AutoLife(engine, hardware, {
      logger: (m) => { console.log(`[autolife] ${m}`); pushEvent(m); },
      ...(typeof autolife === 'object' ? autolife : {}),
    });
    life.start();
    server.autolife = life;
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return { server, engine, hardware, port: server.address().port, url: `http://${host}:${server.address().port}` };
}
