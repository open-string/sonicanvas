import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';

/** Tiny atomic JSON store for device configuration. */
export class Store {
  constructor(home) {
    this.home = home;
    this.file = join(home, 'config.json');
  }

  load() {
    try {
      if (!existsSync(this.file)) return { version: 1, devices: [] };
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!parsed || !Array.isArray(parsed.devices)) return { version: 1, devices: [] };
      return parsed;
    } catch (err) {
      return { version: 1, devices: [] };
    }
  }

  save(state) {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2));
    renameSync(tmp, this.file);
  }
}
