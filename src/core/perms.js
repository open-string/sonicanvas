import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';

/**
 * 权限（TCC）查询与请求 —— 一次性 `sc-audio` 子进程，不依赖常驻核生命周期。
 *
 *  mic          麦克风（kTCCServiceMicrophone，AVFoundation 查询/请求）
 *  audioCapture 系统音频录制（kTCCServiceAudioCapture，按应用捕获 Process Tap 所需；
 *               系统设置 → 隐私与安全性 → 屏幕与系统音频录制）
 *
 * 授权提示归责于 daemon 的宿主进程（Terminal / Sonicanvas.app —— 从 .app 启动时即应用本体）。
 */

const REQUEST_TIMEOUT_MS = 620_000; // TCC 弹窗等用户点击（tap-permission 轮询 600s + 余量）

/** 系统设置深链（macOS 13+ System Settings；仅白名单，防任意 open） */
const SETTINGS_URLS = {
  mic: 'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_Microphone',
  audioCapture: 'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture',
};

function runHelper(helperCmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const proc = spawn(helperCmd[0], [...helperCmd.slice(1), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      if (!settled) { settled = true; reject(new Error('helper timeout')); }
    }, timeoutMs);
    proc.stdout.on('data', (d) => (out += d));
    proc.stderr.on('data', (d) => {
      err += d;
      process.stderr.write(`[perms] ${d}`); // helper 进度（弹窗等待/失败原因）进 daemon.log
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code === 0) resolve(out.trim());
      else reject(new Error(err.trim().split('\n').pop() || `helper ${args[0]} exited ${code}`));
    });
    proc.on('error', (e) => {
      clearTimeout(timer);
      if (!settled) { settled = true; reject(e); }
    });
  });
}

const UNKNOWN = { available: false, mic: 'unknown', audioCapture: 'unknown' };

/* TCC 数据库（授权落库时 tccd 会写）。fs.watch / O_EVTONLY vnode 事件源均被 macOS
 * 隐私保护拒绝（实测 EPERM，需全盘访问），Apple 也无公开的 TCC 变更通知 —— 唯一
 * 免费信号是 stat() mtime（纯 syscall）。监视器每 2s 两个 stat，只在 mtime 真实
 * 变化时才做一次状态查询（核在线 = 核内 core.perms，零子进程）。 */
const TCC_DB_PATHS = [
  '/Library/Application Support/com.apple.TCC/TCC.db',
  `${homedir()}/Library/Application Support/com.apple.TCC/TCC.db`,
];

function tccDbMtimes() {
  const out = [];
  for (const p of TCC_DB_PATHS) {
    try { out.push(statSync(p).mtimeMs); } catch { out.push(0); }
  }
  return out.join(',');
}

/**
 * @param getCore () => AudioCore|null —— 常驻核访问器（在线时 status 走核内查询，零 spawn）
 */
export function createPerms(helperCmd, getCore = () => null) {
  const available = !!(helperCmd && existsSync(helperCmd[0]));
  let inflight = null; // 请求互斥：同 kind 去重；不同 kind 串行（TCC 弹窗一次只出一张）
  return {
    available,

    /** 无弹窗状态查询：{available, mic, audioCapture} ∈ authorized|denied|restricted|notDetermined。
     *  常驻核在线 → core.perms 进程内查询（零子进程）；否则回退一次性 helper。 */
    async status() {
      if (!available) return { ...UNKNOWN };
      const core = getCore && getCore();
      if (core && core.ready) {
        try {
          const s = await core.call('core.perms', {}, 3000);
          return { available: true, mic: s.mic || 'unknown', audioCapture: s.audioCapture || 'unknown' };
        } catch { /* 核忙/刚重启 —— 回退 helper */ }
      }
      try {
        const out = await runHelper(helperCmd, ['perm-status'], 4000);
        const s = JSON.parse(out.split('\n').pop());
        return {
          available: true,
          mic: s.mic || 'unknown',
          audioCapture: s.audioCapture || 'unknown',
        };
      } catch {
        return { available: true, mic: 'unknown', audioCapture: 'unknown' };
      }
    },

    /** TCC 库 mtime 监视（准事件）：变更（防抖 1s）→ onChange。返回停止函数。 */
    watch(onChange, intervalMs = 2000) {
      let last = tccDbMtimes();
      let timer = null;
      const tick = () => {
        const now = tccDbMtimes();
        if (now !== last) {
          last = now;
          clearTimeout(timer);
          timer = setTimeout(onChange, 1000); // tccd 落库防抖
          timer.unref?.();
        }
      };
      const iv = setInterval(tick, intervalMs);
      iv.unref?.();
      return () => { clearInterval(iv); clearTimeout(timer); };
    },

    /** 发起授权请求（触发 TCC 弹窗，阻塞至用户应答/超时）：{granted, mic, audioCapture}。
     *  mic 双通道：AVFoundation（request-av，标准弹窗）失败且未落「拒绝」记录时 —— 归责宿主
     *  （如 Terminal）曾被拒会导致系统秒拒且不弹窗 —— 回退 CoreAudio 直开输入设备
     *  （request-permission，另一条 TCC 归责路径，实测可弹窗成功）。
     *  helper 退出码≠0（被拒/超时）不抛错：返回 granted=false + 最新状态，让 GUI 走引导分支。 */
    async request(kind) {
      if (!available) throw new Error('需要音频核（bin/sc-audio 缺失或未启动）');
      if (kind !== 'mic' && kind !== 'audioCapture') throw new Error('kind must be mic or audioCapture');
      // 同 kind 重复请求合并为一个；不同 kind 等在途请求落定再发起（此前直接复用在途
      // Promise —— mic 等待期间到达的 audioCapture 请求会拿到 mic 的结果且从不触发弹窗）
      while (inflight) {
        if (inflight.kind === kind) return inflight.promise;
        await inflight.promise.catch(() => {});
      }
      const promise = (async () => {
        const tryHelper = async (args, timeoutMs) => {
          try {
            const out = await runHelper(helperCmd, args, timeoutMs);
            return /GRANTED|AUTHORIZED/.test(out);
          } catch {
            return false; // helper 非零退出 = 未授予（含归责宿主秒拒、超时）
          }
        };
        try {
          let granted = await tryHelper(kind === 'mic' ? ['request-av'] : ['tap-permission'], REQUEST_TIMEOUT_MS);
          if (kind === 'mic' && !granted) {
            const mid = await this.status();
            if (mid.mic !== 'denied' && mid.mic !== 'restricted' && mid.mic !== 'authorized') {
              granted = await tryHelper(['request-permission'], 200_000); // 120s 轮询 + 余量
            }
          }
          const status = await this.status();
          return { granted, ...status };
        } finally {
          if (inflight?.promise === promise) inflight = null;
        }
      })();
      inflight = { kind, promise };
      return promise;
    },

    /** 打开系统设置对应隐私面板（白名单两种），供"已被拒绝"时的引导。 */
    openSettings(kind) {
      const url = SETTINGS_URLS[kind];
      if (!url) throw new Error('kind must be mic or audioCapture');
      const proc = spawn('open', [url], { stdio: 'ignore' });
      proc.on('error', () => {});
      return { ok: true, url };
    },
  };
}
