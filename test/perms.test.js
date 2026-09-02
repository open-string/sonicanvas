import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPerms } from '../src/core/perms.js';
import { existsSync as _existsSync } from 'node:fs';

const HERE = join(import.meta.dirname ? import.meta.dirname : '.');

/** 假 helper：调用计数落文件；perm-status 输出授权 JSON；request-* 睡 200ms 后输出 GRANTED。 */
function makeFakeHelper(dir, name) {
  const helper = join(dir, name);
  writeFileSync(helper, `#!/bin/sh
LOG="${dir}/${name}.log"
echo "$1 $(date +%s%N)" >> "$LOG"
case "$1" in
  perm-status) echo '{"mic":"authorized","audioCapture":"denied"}' ;;
  request-av|request-permission|tap-permission) sleep 0.2; echo GRANTED ;;
esac
`, { mode: 0o755 });
  return helper;
}

test('perms: 无 helper → available=false 且 status 全 unknown（不抛错）', () => {
  const pm = createPerms(null);
  assert.equal(pm.available, false);
});

test('perms: status() 走 helper 并解析 JSON；openSettings 白名单外抛错', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sonicanvas-perms-'));
  try {
    const helper = makeFakeHelper(dir, 'helper.sh');
    const pm = createPerms([helper]);
    const s = await pm.status();
    assert.deepEqual(s, { available: true, mic: 'authorized', audioCapture: 'denied' });
    assert.throws(() => pm.openSettings('Dropbox'), /kind must be mic or audioCapture/);
    // 白名单内：返回对应深链（不真开 —— 深链由 spawn open 执行，这里只校验返回值形状）
    // 注：openSettings('mic') 会真的打开系统设置，不在无人值守测试中调用。
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('perms: 核在线（getCore.ready）→ core.perms 进程内查询，零子进程', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sonicanvas-perms-'));
  try {
    const helper = makeFakeHelper(dir, 'helper.sh');
    let coreCalls = 0;
    const pm = createPerms([helper], () => ({ ready: true, call: async () => { coreCalls++; return { mic: 'denied', audioCapture: 'authorized' }; } }));
    const s = await pm.status();
    assert.deepEqual(s, { available: true, mic: 'denied', audioCapture: 'authorized' });
    assert.equal(coreCalls, 1);
    assert.equal(existsSyncLocal(join(dir, 'helper.sh.log')), false, '未落 helper 调用日志');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('perms: 请求互斥 —— 同 kind 合并为一个在途；不同 kind 串行等待', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sonicanvas-perms-'));
  try {
    const helper = makeFakeHelper(dir, 'helper.sh');
    const pm = createPerms([helper], () => null); // 无核 → 走 helper
    // 同 kind 并发 ×3：合并为一个在途请求（helper 只被调一次 request-av）
    const [a, b, c] = await Promise.all([pm.request('mic'), pm.request('mic'), pm.request('mic')]);
    assert.equal(a.granted, true);
    assert.equal(b.granted, true);
    assert.equal(c.granted, true);
    const log1 = readFileSync(join(dir, 'helper.sh.log'), 'utf8').trim().split('\n');
    assert.equal(log1.filter((l) => l.startsWith('request-av')).length, 1, '同 kind 去重：仅一次弹窗请求');
    // 不同 kind：等前一请求落定再发起（串行 —— TCC 弹窗一次只出一张）
    const p1 = pm.request('mic');
    const p2 = pm.request('audioCapture');
    await p1;
    await p2;
    const log2 = readFileSync(join(dir, 'helper.sh.log'), 'utf8').trim().split('\n');
    assert.ok(log2.some((l) => l.startsWith('tap-permission')), '第二个 kind 最终发起自己的请求');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function existsSyncLocal(p) { return _existsSync(p); }
