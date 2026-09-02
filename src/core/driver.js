import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * SonicanvasVirtualAudio HAL 驱动自动安装（仅打包 App 生效）。
 *
 * 驱动 bundle 随 .app 分发（Contents/Resources/app/SonicanvasVirtualAudio.driver，
 * scripts/build-dmg.sh 构建时打入）。daemon 启动时与系统 HAL 目录
 * （/Library/Audio/Plug-Ins/HAL）比对：缺失或版本不一致 → osascript 管理员授权
 * 复制 + 重启 coreaudiod（macOS 音频驱动的标准安装路径，BlackHole 等同款体验）。
 *
 * 终端开发模式（源码树内无驱动 bundle）恒为 absent/no-op；用户取消授权只跳过本次，
 * 下次启动仍会提示（驱动是虚拟声卡的唯一入口，没有其它安装通道）。
 *
 * 状态：absent（无随包驱动）/ current（已装且版本一致）/ needs-install（需安装）/
 *       installed（本次装好）/ canceled（用户取消管理员授权）/ failed（安装命令失败）。
 */

export const HAL_DRIVER_DIR = '/Library/Audio/Plug-Ins/HAL';
export const DRIVER_NAME = 'SonicanvasVirtualAudio.driver';

/** 随包驱动位置：appRoot = 控制面源码树根（.app 内为 Resources/app，开发模式为仓库根）。 */
export function bundledDriverPath(appRoot) {
  return join(appRoot, DRIVER_NAME);
}

/** 驱动版本指纹：主二进制 sha256（Info.plist 含构建时间戳，不适合作比对基准）。 */
export function driverDigest(bundlePath) {
  const bin = join(bundlePath, 'Contents/MacOS/SonicanvasVirtualAudio');
  return createHash('sha256').update(readFileSync(bin)).digest('hex');
}

/** 同步检查（不弹窗不安装）：absent / current / needs-install。
 *  调用方据此决定是否阻断启动 —— absent/current 无需任何异步等待。 */
export function checkBundledDriver(appRoot, halDir = HAL_DRIVER_DIR) {
  const bundled = bundledDriverPath(appRoot);
  if (!existsSync(bundled)) return 'absent';
  const installed = join(halDir, DRIVER_NAME);
  try {
    if (existsSync(installed) && driverDigest(installed) === driverDigest(bundled)) return 'current';
  } catch { /* 已装驱动读不了（残缺/权限）→ 走重装覆盖 */ }
  return 'needs-install';
}

const shq = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;

function defaultRun(cmd, args) {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    proc.stderr.on('data', (d) => (err += d));
    proc.on('close', (code) => resolve({ code, err: err.trim() }));
    proc.on('error', (e) => resolve({ code: 1, err: String(e) }));
  });
}

/** 安装（幂等）：absent/current 直接返回；needs-install → 管理员授权复制 + 重启 coreaudiod。
 *  halDir/run 可注入（密闭测试）。@returns {Promise<{status: string, error?: string}>} */
export async function installBundledDriver({ appRoot, halDir = HAL_DRIVER_DIR, logger = () => {}, run = defaultRun } = {}) {
  const check = checkBundledDriver(appRoot, halDir);
  if (check !== 'needs-install') return { status: check };
  const bundled = bundledDriverPath(appRoot);
  const installed = join(halDir, DRIVER_NAME);
  logger(`安装虚拟声卡驱动 → ${halDir}（需要管理员权限）`);
  const shell = `rm -rf ${shq(installed)} && cp -R ${shq(bundled)} ${shq(halDir + '/')} && (killall coreaudiod || true)`;
  const script = `do shell script ${JSON.stringify(shell)} with administrator privileges with prompt ${JSON.stringify('sonicanvas：安装虚拟声卡驱动')}`;
  const { code, err } = await run('/usr/bin/osascript', ['-e', script]);
  if (code === 0) {
    logger('虚拟声卡驱动已安装，coreaudiod 已重启');
    return { status: 'installed' };
  }
  const canceled = /-128|canceled|取消/i.test(err);
  logger(canceled ? '用户取消了驱动安装' : `驱动安装失败：${err || `exit ${code}`}`);
  return { status: canceled ? 'canceled' : 'failed', error: err || `exit ${code}` };
}
