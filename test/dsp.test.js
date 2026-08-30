import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/* 真实 Swift DSP 密闭测试：bin/ww-audio graph-selftest 在进程内执行节点图
 * （tone 源 → 连线 → mixer/filter/sink），输出各节点 RMS。
 * 不经过任何 JS 音频代码 —— JS 只是控制面。 */

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = join(HERE, '..', 'bin', 'ww-audio');
const HAS_BIN = existsSync(BIN);

function runGraph(graph) {
  const res = spawnSync(BIN, ['graph-selftest'], {
    input: JSON.stringify(graph),
    encoding: 'utf8',
    timeout: 30000, // 高负载（并行套件/打包）下 spawn 偶发超时的余量
  });
  if (res.status !== 0) throw new Error(`graph-selftest exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

const sink = (key, inCh = 2) => ({ key, kind: 'sink', channels: inCh, inChannels: inCh });
const src = (key, freq, amp = 0.5, ch = 2) => ({ key, kind: 'source', channels: ch, tone: { freq, amp } });
const wire = (a, ac, b, bc) => ({ from: { node: a, ch: ac }, to: { node: b, ch: bc } });
// meters 形状：{sources:{key:{rms,ch[]}}, devices:{key:{device:{rms,ch}, output:{rms,ch}}}}
const dev = (m, key, bus) => m.devices?.[key]?.[bus]?.rms ?? 0;
const devCh = (m, key, bus, c) => m.devices?.[key]?.[bus]?.ch?.[c] ?? 0;

test('bin/ww-audio graph-selftest 可用', { skip: !HAS_BIN }, () => {
  const m = runGraph({
    nodes: [src('s'), sink('o')],
    edges: [wire('s', 0, 'o', 0), wire('s', 1, 'o', 1)],
    ticks: 50,
  });
  assert.ok(m.devices && m.sources, 'meters 输出');
});

test('DSP: 源→输出直连有声；音量减半电平减半', { skip: !HAS_BIN }, () => {
  const full = runGraph({
    nodes: [src('s', 3000), { ...sink('o') }],
    edges: [wire('s', 0, 'o', 0), wire('s', 1, 'o', 1)],
  });
  assert.ok(dev(full, 'o', 'output') > 0.1, `out rms=${dev(full, 'o', 'output')}`);

  const gain = (g) =>
    runGraph({
      nodes: [src('s', 3000), { key: 'm', kind: 'mixer', channels: 1, inChannels: 2, gain: g }],
      edges: [wire('s', 0, 'm', 0)],
    });
  const ratio = dev(gain(1), 'm', 'output') / (dev(gain(0.5), 'm', 'output') || 1e-9);
  assert.ok(Math.abs(ratio - 2) < 0.2, `ratio=${ratio.toFixed(2)}`);
});

test('DSP: 双源进同一输入端口求和（≈2×RMS）', { skip: !HAS_BIN }, () => {
  const single = runGraph({
    nodes: [src('a', 3000), { key: 'mix', kind: 'mixer', channels: 2, inChannels: 2 }],
    edges: [wire('a', 0, 'mix', 0), wire('a', 1, 'mix', 1)],
  });
  const both = runGraph({
    nodes: [src('a', 3000), src('b', 3000), { key: 'mix', kind: 'mixer', channels: 2, inChannels: 2 }],
    edges: [wire('a', 0, 'mix', 0), wire('a', 1, 'mix', 1), wire('b', 0, 'mix', 0), wire('b', 1, 'mix', 1)],
  });
  const ratio = dev(both, 'mix', 'device') / (dev(single, 'mix', 'device') || 1e-9);
  assert.ok(Math.abs(ratio - 2) < 0.25, `ratio=${ratio.toFixed(2)}`);
});

test('DSP: mixer inputGains — 每输入端口音量在求和时应用（0.5 衰减 / 0 静音）', { skip: !HAS_BIN }, () => {
  const run = (inputGains) =>
    runGraph({
      nodes: [src('a', 3000), { key: 'mix', kind: 'mixer', channels: 1, inChannels: 2, inputGains }],
      edges: [wire('a', 0, 'mix', 0), wire('a', 1, 'mix', 1)],
    });
  const full = run([]);
  const half = run([0.5, 1]);
  const mutedIn = run([0, 1]);
  const rmsFull = dev(full, 'mix', 'output');
  const rmsHalf = dev(half, 'mix', 'output');
  const rmsMuted = dev(mutedIn, 'mix', 'output');
  // 两路等幅输入：单路 0.5 → 总幅 0.75；单路静音 → 总幅减半
  assert.ok(Math.abs(rmsHalf / (rmsFull || 1e-9) - 0.75) < 0.05,
    `half ratio=${(rmsHalf / (rmsFull || 1e-9)).toFixed(2)}（期望 0.75）`);
  assert.ok(Math.abs(rmsMuted / (rmsFull || 1e-9) - 0.5) < 0.05,
    `muted ratio=${(rmsMuted / (rmsFull || 1e-9)).toFixed(2)}（期望 0.5）`);
});

test('DSP: 声道路由 — 源 ch0 只进目标 ch1', { skip: !HAS_BIN }, () => {
  // sink 双声道；只接 ch0→ch1，则 device RMS 只来自 ch1 —— 用两个单声道 sink 分开度量
  const m = runGraph({
    nodes: [src('s', 3000, 0.5, 2), sink('left', 1), sink('right', 1)],
    edges: [wire('s', 1, 'left', 0), wire('s', 0, 'right', 0)],
  });
  const l = dev(m, 'left', 'device');
  const r = dev(m, 'right', 'device');
  assert.ok(r > 0.1, `源 ch0 到达目标（rms=${r}）`);
  assert.ok(l > 0.1, `源 ch1 到达目标（rms=${l}）`);
  // 反例：只接 ch0 的图，ch1 sink 无声
  const m2 = runGraph({
    nodes: [src('s', 3000, 0.5, 2), sink('left', 1), sink('right', 1)],
    edges: [wire('s', 0, 'right', 0)],
  });
  assert.equal(dev(m2, 'left', 'device'), 0, '未连线的端口保持静音');
});

test('DSP: 低通/高通 biquad 频响', { skip: !HAS_BIN }, () => {
  const base = (filter) =>
    runGraph({
      nodes: [src('s', 4000), { key: 'f', kind: 'filter', channels: 2, inChannels: 2, filter }],
      edges: [wire('s', 0, 'f', 0), wire('s', 1, 'f', 1)],
    });
  const noFilter = base({ type: 'gain', freq: 1000 });
  const low300 = base({ type: 'lowpass', freq: 300 });
  const high12k = base({ type: 'highpass', freq: 12000 });
  const plain = dev(noFilter, 'f', 'output');
  assert.ok(plain > 0.1);
  assert.ok(dev(low300, 'f', 'output') < plain * 0.35, `低通 300Hz 显著抑制 4kHz（${dev(low300, 'f', 'output').toFixed(3)} < ${(plain * 0.35).toFixed(3)}）`);
  assert.ok(dev(high12k, 'f', 'output') < plain * 0.5, `高通 12kHz 显著抑制 4kHz（${dev(high12k, 'f', 'output').toFixed(3)}）`);
});

test('DSP: mute 节点输出为 0（输入总线仍计量）；源 meters 上报', { skip: !HAS_BIN }, () => {
  const m = runGraph({
    nodes: [src('s', 3000), { key: 'mix', kind: 'mixer', channels: 2, inChannels: 2, muted: true }],
    edges: [wire('s', 0, 'mix', 0), wire('s', 1, 'mix', 1)],
  });
  assert.equal(dev(m, 'mix', 'output'), 0, '静音后输出总线为 0');
  assert.ok(dev(m, 'mix', 'device') > 0.1, '输入总线仍显示进入信号');
      assert.ok((m.sources.s?.rms ?? 0) > 0.1, '源 meters 独立于下游静音');
});

test('DSP: meters 每通道 RMS — 只连左通道时右通道电平为 0', { skip: !HAS_BIN }, () => {
  const m = runGraph({
    nodes: [src('s', 3000), sink('o', 2)],
    edges: [wire('s', 0, 'o', 0)], // 只连 ch0
  });
  assert.ok(devCh(m, 'o', 'device', 0) > 0.1, `L 有电平（${devCh(m, 'o', 'device', 0).toFixed(3)}）`);
  assert.equal(devCh(m, 'o', 'device', 1), 0, 'R 未连线 → 电平 0');
  const m2 = runGraph({
    nodes: [src('s', 3000), sink('o', 2)],
    edges: [wire('s', 0, 'o', 0), wire('s', 1, 'o', 1)],
  });
  assert.ok(devCh(m2, 'o', 'device', 0) > 0.1 && devCh(m2, 'o', 'device', 1) > 0.1, '双通道连接 → 两通道都有电平');
});

test('DSP: 混音器→滤波器 级联（处理节点互相连接）', { skip: !HAS_BIN }, () => {
  const m = runGraph({
    nodes: [
      src('a', 3000), src('b', 3000),
      { key: 'mix', kind: 'mixer', channels: 2, inChannels: 2 },
      { key: 'f', kind: 'filter', channels: 2, inChannels: 2, filter: { type: 'lowpass', freq: 400 } },
      sink('o'),
    ],
    edges: [
      wire('a', 0, 'mix', 0), wire('a', 1, 'mix', 1),
      wire('b', 0, 'mix', 0), wire('b', 1, 'mix', 1),
      wire('mix', 0, 'f', 0), wire('mix', 1, 'f', 1),
      wire('f', 0, 'o', 0), wire('f', 1, 'o', 1),
    ],
  });
  assert.ok(dev(m, 'mix', 'output') > 0.15, '混音器热');
  assert.ok(dev(m, 'f', 'output') < dev(m, 'mix', 'output') * 0.4, '低通后显著衰减');
  assert.ok(dev(m, 'o', 'output') < dev(m, 'mix', 'output') * 0.4, '衰减传播到输出');
});

test('DSP: 源电平归一 — 每通道 RMS 与设备侧一致（audit C7）', { skip: !HAS_BIN }, () => {
  // 0.5 幅正弦每通道 RMS = 0.5/√2 ≈ 0.354。旧归一按「帧×通道」计 n，
  // 立体声源每通道被低估 √2 倍（读 0.25）—— 源侧与设备侧看同一信号必须同读数
  const m = runGraph({
    nodes: [src('s', 3000, 0.5, 2), sink('o', 2)],
    edges: [wire('s', 0, 'o', 0), wire('s', 1, 'o', 1)],
  });
  const sq2 = 0.5 / Math.SQRT2;
  const srcCh0 = m.sources.s?.ch?.[0] ?? 0;
  assert.ok(Math.abs(srcCh0 - sq2) < 0.03, `源 ch0 rms=${srcCh0.toFixed(3)}（期望 ≈${sq2.toFixed(3)}）`);
  assert.ok(Math.abs((m.sources.s?.rms ?? 0) - sq2) < 0.03, `源整体 rms=${(m.sources.s?.rms ?? 0).toFixed(3)}`);
  assert.ok(Math.abs(srcCh0 - devCh(m, 'o', 'device', 0)) < 0.02,
    `源/设备同信号同读数（src=${srcCh0.toFixed(3)} dev=${devCh(m, 'o', 'device', 0).toFixed(3)}）`);
});

test('DSP: 源节点静音 — 下游无声但源 meters 仍为增益前电平', { skip: !HAS_BIN }, () => {
  const m = runGraph({
    nodes: [{ ...src('s', 3000), muted: true }, sink('o', 2)],
    edges: [wire('s', 0, 'o', 0), wire('s', 1, 'o', 1)],
    ticks: 50,
  });
  assert.equal(dev(m, 'o', 'device'), 0, '静音源 → 下游输入总线为 0');
  assert.ok((m.sources.s?.rms ?? 0) > 0.1, `源 meters 为增益前电平（rms=${(m.sources.s?.rms ?? 0).toFixed(3)}）`);
});

test('DSP: SEQ 音频时钟驱动 — 步进喂 Apple DLS 合成器出声；停走静音', { skip: !HAS_BIN }, (t) => {
  // 系统自带 DLSMusicDevice（aumu:dls :appl）—— 真核 seq → queueNotes → AU 渲染全链路。
  // 240bpm × 1/16 = 16 步/秒；300 拍 × 480 帧 = 3s，全步开启必然出声。
  const mk = (playing) => ({
    nodes: [
      { key: 'sq', kind: 'seq', channels: 1, inChannels: 0,
        seq: { bpm: 240, division: 4, gate: 0.9, playing, steps: Array.from({ length: 16 }, (_, i) => [1, 60 + (i % 4) * 5]) },
        seqTargets: ['synth'], seqOuts: [] },
      { key: 'synth', kind: 'plugin', channels: 2, inChannels: 0, gain: 1,
        plugin: { format: 'au', path: '', id: 'aumu:dls :appl' } },
      sink('o'),
    ],
    edges: [wire('synth', 0, 'o', 0), wire('synth', 1, 'o', 1)],
    ticks: 300,
  });
  const on = runGraph(mk(true));
  if (on.pluginInstancesCreated === 0 || !on.devices?.synth) {
    t.skip('DLSMusicDevice 不可实例化（系统缺 aumu:dls）');
    return;
  }
  assert.ok(dev(on, 'o', 'output') > 0.005, `SEQ 驱动合成器出声（rms=${dev(on, 'o', 'output').toFixed(4)}）`);
  const off = runGraph(mk(false));
  assert.ok(dev(off, 'o', 'output') < 0.002, `停走静音（rms=${dev(off, 'o', 'output').toFixed(4)}）`);
});

test('DSP: SEQ 专业步字段 — 概率 0 全静音；length 圈外步不发声（真核驱动语义）', { skip: !HAS_BIN }, (t) => {
  // 步载荷 [on, note, vel, ratchet, prob%, tie]：全步开启但 prob=0 → 一个音都不该触发；
  // length=4 且只有第 5 步开启 → 走带永远到不了 → 同样静音。对照组（prob 缺省=100）出声。
  const mk = (steps, extra = {}) => ({
    nodes: [
      { key: 'sq', kind: 'seq', channels: 1, inChannels: 0,
        seq: { bpm: 240, division: 4, gate: 0.9, playing: true, steps, ...extra },
        seqTargets: ['synth'], seqOuts: [] },
      { key: 'synth', kind: 'plugin', channels: 2, inChannels: 0, gain: 1,
        plugin: { format: 'au', path: '', id: 'aumu:dls :appl' } },
      sink('o'),
    ],
    edges: [wire('synth', 0, 'o', 0), wire('synth', 1, 'o', 1)],
    ticks: 300,
  });
  const ctrl = runGraph(mk(Array.from({ length: 16 }, () => [1, 64])));
  if (ctrl.pluginInstancesCreated === 0 || !ctrl.devices?.synth) {
    t.skip('DLSMusicDevice 不可实例化（系统缺 aumu:dls）');
    return;
  }
  assert.ok(dev(ctrl, 'o', 'output') > 0.005, `对照组出声（rms=${dev(ctrl, 'o', 'output').toFixed(4)}）`);
  const p0 = runGraph(mk(Array.from({ length: 16 }, () => [1, 64, 100, 1, 0, 0])));
  assert.ok(dev(p0, 'o', 'output') < 0.002, `概率 0 全静音（rms=${dev(p0, 'o', 'output').toFixed(4)}）`);
  const outRange = runGraph(mk(
    Array.from({ length: 16 }, (_, i) => [i === 4 ? 1 : 0, 64]),
    { length: 4 }));
  assert.ok(dev(outRange, 'o', 'output') < 0.002, `length=4 圈外第 5 步不发声（rms=${dev(outRange, 'o', 'output').toFixed(4)}）`);
});

test('DSP: 延迟补偿（PDC）— 并行路径过报告延迟的节点后在汇合点对齐', { skip: !HAS_BIN }, () => {
  // 100Hz @48k，慢路径 testLatency=240 采样 = 半周期（π 相位）。
  // 无补偿：直连边与延迟边在 mixer 汇合反相对消（rms≈0）；
  // 有补偿：快边被挂 240 帧延迟环对齐 → 同相叠加（≈2× 单路）。
  const run = (lag) => runGraph({
    nodes: [
      src('s', 100, 0.5, 1),
      { key: 'lag', kind: 'filter', channels: 1, inChannels: 1, filter: { type: 'gain' }, testLatency: lag },
      { key: 'mix', kind: 'mixer', channels: 1, inChannels: 2 },
    ],
    edges: [wire('s', 0, 'mix', 0), wire('s', 0, 'lag', 0), wire('lag', 0, 'mix', 1)],
    ticks: 200,
  });
  const single = runGraph({
    nodes: [src('s', 100, 0.5, 1), { key: 'mix', kind: 'mixer', channels: 1, inChannels: 2 }],
    edges: [wire('s', 0, 'mix', 0)],
    ticks: 200,
  });
  const rmsSingle = dev(single, 'mix', 'output');
  const rmsAligned = dev(run(240), 'mix', 'output');
  const ratio = rmsAligned / (rmsSingle || 1e-9);
  // 对齐 = 同相叠加 2×（前 240 帧环内静音摊入 rms，容差放宽）；对消态 ratio ≈ 0
  assert.ok(ratio > 1.7, `PDC 对齐后应约 2× 单路（实测 ratio=${ratio.toFixed(2)} —— 若接近 0 说明补偿未生效、反相对消）`);
});
