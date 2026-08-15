#!/usr/bin/env python3
"""Analyze a captured f32le stereo 48k stream for fidelity issues."""
import struct, sys, math

path = sys.argv[1]
expect_freq = float(sys.argv[2]) if len(sys.argv) > 2 else 440.0
d = open(path, 'rb').read()
n = len(d) // 8  # stereo frames
if n == 0:
    print('EMPTY'); sys.exit(1)
v = struct.unpack('<%df' % (n * 2), d)
mono = v[0::2]

# duration & level
rms = math.sqrt(sum(x * x for x in mono) / n)
peak = max(abs(x) for x in mono)
print(f"时长: {n/48000:.3f}s  RMS={rms:.4f}  peak={peak:.4f}")

# zero-crossing frequency estimate (use middle 80%)
a, b = int(n*0.1), int(n*0.9)
crossings = sum(1 for i in range(a+1, b) if mono[i-1] < 0 <= mono[i])
secs = (b - a) / 48000
freq = crossings / secs if secs > 0 else 0
print(f"频率: {freq:.1f} Hz (期望 {expect_freq})  误差 {abs(freq-expect_freq)/expect_freq*100:.2f}%")

# discontinuity (click) detection: sample-to-sample jump far beyond sine slope
max_slope = peak * 2 * math.pi * freq / 48000
thresh = max(max_slope * 6, 0.15)
clicks = 0
first = []
for i in range(1, n):
    jump = abs(mono[i] - mono[i-1])
    if jump > thresh:
        clicks += 1
        if len(first) < 5: first.append(f"{i/48000:.2f}s(jump={jump:.3f})")
print(f"爆音/跳变: {clicks} 次 {' '.join(first)}")

# silent-gap detection: runs of ~zero longer than 3ms
gap, gaps, run = 0, 0, 0
for x in mono:
    if abs(x) < 1e-4:
        run += 1
        if run == 144: gaps += 1  # 3ms @48k
    else:
        run = 0
print(f"静音断缝(>3ms): {gaps} 次")

ok = abs(freq - expect_freq) / expect_freq < 0.02 and rms > 0.1 and clicks < 10 and gaps < 5
print("结论:", "✓ 保真度良好" if ok else "✗ 存在失真/中断")
sys.exit(0 if ok else 2)
