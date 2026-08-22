import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPerms } from '../src/core/perms.js';

/** 假 helper：request-av / tap-permission 各延迟后回 GRANTED（tap-permission 是否真被
 *  执行是本文件的关键观测点）；perm-status 回全授权。 */
function mkPermHelper(dir) {
  const helper = join(dir, 'perm-helper.mjs');
  const log = join(dir, 'calls.log');
  writeFileSync(helper, `
    import { appendFileSync } from 'node:fs';
    const mode = process.argv[2];
    appendFileSync(${JSON.stringify(log)}, mode + '\\n');
    if (mode === 'request-av' || mode === 'tap-permission') {
      await new Promise((r) => setTimeout(r, mode === 'request-av' ? 150 : 50));
      console.log('GRANTED');
    } else if (mode === 'perm-status') {
      console.log(JSON.stringify({ mic: 'authorized', audioCapture: 'authorized' }));
    } else {
      process.exit(2);
    }
  `);
  return { helper, log };
}

test('perms.request：跨 kind 串行不吞请求，同 kind 并发去重', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ww-perms-'));
  try {
    const { helper, log } = mkPermHelper(dir);
    const perms = createPerms([process.execPath, helper]);
    assert.equal(perms.available, true);

    // mic 先发起（慢，150ms）；紧接 audioCapture —— 旧实现直接复用在途 Promise：
    // audioCapture 拿到 mic 的结果且 tap-permission 从未执行（弹窗永不出现）
    const r1 = perms.request('mic');
    const r2 = perms.request('audioCapture');
    const [res1, res2] = await Promise.all([r1, r2]);
    assert.equal(res1.granted, true);
    assert.equal(res2.granted, true);
    const calls = readFileSync(log, 'utf8').split('\n');
    assert.ok(calls.includes('tap-permission'), 'tap-permission 真正执行（串行排队而非被吞）');
    assert.ok(calls.indexOf('tap-permission') > calls.indexOf('request-av'), '先 mic 后 audioCapture（TCC 一次一张弹窗）');

    // 同 kind 并发 → 只跑一次 helper
    writeFileSync(log, '');
    await Promise.all([perms.request('mic'), perms.request('mic')]);
    const n = readFileSync(log, 'utf8').split('\n').filter((l) => l === 'request-av').length;
    assert.equal(n, 1, '同 kind 并发去重为一个 helper 子进程');
  } finally {
    // mkdtempSync 清理交由系统 tmpdir；此处无需 rmSync（helper 进程已退出）
  }
});
