import { mkdirSync, readFileSync, renameSync, existsSync, openSync, writeSync, fsyncSync, closeSync } from 'node:fs';
import { join, dirname } from 'node:path';

/** Tiny atomic JSON store for profile configuration（v4 图模型）。 */
export class Store {
  constructor(home) {
    this.home = home;
    this.file = join(home, 'config.json');
  }

  /** 读 config.json：缺失返回 null（全新环境）；存在但损坏（半写/位翻转/手改坏）时
   *  改名 `.corrupt.<时间戳>` 备份并抛错 —— 静默按全新环境处理会在下一次 save 时
   *  无声覆盖用户全部 Profile（与「版本不符」同款响亮失败 + 指引）。 */
  load() {
    if (!existsSync(this.file)) return null;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      parsed = undefined;
    }
    if (parsed && typeof parsed === 'object') return parsed;
    const backup = `${this.file}.corrupt.${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      renameSync(this.file, backup);
    } catch {
      /* 备份失败也照样抛错 —— 绝不静默清空 */
    }
    throw new Error(`配置文件损坏（JSON 解析失败）：${this.file} —— 原文件已备份为 ${backup}；修复后改回原名可恢复，或删除后重新配置`);
  }

  save(state) {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    // 临时文件先 fsync 再 rename：否则断电时 rename 可先于数据落盘，两个文件一起丢
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, JSON.stringify(state, null, 2));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.file);
  }
}
