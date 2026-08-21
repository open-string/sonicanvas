import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';

/** Tiny atomic JSON store for profile configuration（v4 图模型）。 */
export class Store {
  constructor(home) {
    this.home = home;
    this.file = join(home, 'config.json');
  }

  /** 读 config.json：缺失/损坏返回 null（调用方按全新环境处理）。 */
  load() {
    try {
      if (!existsSync(this.file)) return null;
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  save(state) {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, this.file);
  }
}
