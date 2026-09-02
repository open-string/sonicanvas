import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** sc-audio 二进制：仓库内 bin/sc-audio（.app 打包保留同目录结构）。 */
const DEFAULT_HELPER = path.resolve(__dirname, '../../bin/sc-audio');

/** 默认扫描目录（与核内 defaultPluginDirs 一致；SONICANVAS_PLUGIN_DIRS 冒号分隔可覆盖）。
 * AU 无目录概念（系统组件枚举），不在此列。 */
export function defaultPluginDirs() {
  if (process.env.SONICANVAS_PLUGIN_DIRS) {
    return process.env.SONICANVAS_PLUGIN_DIRS.split(':').filter(Boolean);
  }
  const home = os.homedir();
  return [
    path.join(home, 'Library/Audio/Plug-Ins/CLAP'),
    '/Library/Audio/Plug-Ins/CLAP',
    path.join(home, 'Library/Audio/Plug-Ins/LV2'),
    '/Library/Audio/Plug-Ins/LV2',
    path.join(home, 'Library/Audio/Plug-Ins/VST3'),
    '/Library/Audio/Plug-Ins/VST3',
    path.join(home, '.sonicanvas/plugins'),
  ];
}

/**
 * PluginCatalog —— CLAP 插件目录服务。
 * 经 sc-audio plugin-scan 子进程扫描（逐 bundle 再 spawn plugin-probe 探测，
 * 第三方插件崩溃只影响探测子进程）；结果带 TTL 缓存、并发去重。
 * 扫描输出插件元数据（含端口声道数与参数表），GUI「添加节点」与节点参数面板共用。
 */
export class PluginCatalog {
  constructor({ helper = DEFAULT_HELPER, dirs, ttlMs = 120000 } = {}) {
    this.helper = helper;
    this.dirs = dirs;
    this.ttlMs = ttlMs;
    this._cache = null; // { plugins, scannedAt }
    this._pending = null; // 并发去重
  }

  /** 列出插件。有缓存即先返回（过期也在后台重扫，stale-while-revalidate）；
   * 仅无缓存或显式 refresh 时阻塞等待扫描。失败返回空表并带 error。 */
  async list({ refresh = false } = {}) {
    if (!refresh && this._cache) {
      if (Date.now() - this._cache.scannedAt >= this.ttlMs) this._rescanBackground();
      return this._cache;
    }
    if (this._pending) return this._pending;
    this._pending = this._scan().finally(() => { this._pending = null; });
    return this._pending;
  }

  _rescanBackground() {
    if (this._pending) return;
    this._pending = this._scan().finally(() => { this._pending = null; });
    this._pending.catch(() => {});
  }

  /** 按 path + pluginId 查找（建节点时回填元数据）。 */
  async find(plugPath, plugId) {
    const { plugins } = await this.list();
    return plugins.find((p) => p.path === plugPath && p.id === plugId) || null;
  }

  async _scan() {
    const dirs = this.dirs || defaultPluginDirs();
    const result = await new Promise((resolve) => {
      const child = spawn(this.helper, ['plugin-scan', ...dirs], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, SONICANVAS_PLUGIN_DIRS: dirs.join(':') },
      });
      let out = '';
      let settled = false;
      const done = (plugins, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve({ plugins, scannedAt: Date.now(), error: error || null });
      };
      // 整体 90s 超时（探测子进程各自 20s；楔死/挂起的系统状态下快速失败）
      const killTimer = setTimeout(() => {
        child.kill('SIGKILL');
        done(this._cache?.plugins || [], 'plugin-scan 超时（90s）');
      }, 90000);
      child.stdout.on('data', (d) => { out += d; });
      child.on('error', (err) => done([], `无法启动 sc-audio plugin-scan: ${err.message}`));
      child.on('close', (code) => {
        if (code !== 0) return done([], `plugin-scan 退出码 ${code}`);
        try {
          const parsed = JSON.parse(out);
          if (!Array.isArray(parsed.plugins)) throw new Error('bad payload');
          done(parsed.plugins, null);
        } catch {
          done([], 'plugin-scan 输出无法解析');
        }
      });
    });
    if (!result.error) this._cache = result;
    return result;
  }
}
