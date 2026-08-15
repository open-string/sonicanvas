import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';

/** Tiny atomic JSON store for profile configuration (v2: profiles graph). */
export class Store {
  constructor(home) {
    this.home = home;
    this.file = join(home, 'config.json');
  }

  load() {
    try {
      if (!existsSync(this.file)) return { version: 2, profiles: [], meta: {} };
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!parsed) return { version: 2, profiles: [], meta: {} };
      if (Array.isArray(parsed.profiles)) return parsed; // v2
      if (Array.isArray(parsed.devices)) return parsed; // v1 — engine migrates
      return { version: 2, profiles: [], meta: {} };
    } catch (err) {
      return { version: 2, profiles: [], meta: {} };
    }
  }

  save(state) {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, this.file);
  }
}
