"""F1 长录音分析：格式/时长、每分钟 440Hz 内容连续性、全量样本跳变（咔哒）扫描。"""
import json, sys, wave
import numpy as np

path = sys.argv[1]
with wave.open(path, "rb") as w:
    rate, ch, n = w.getframerate(), w.getnchannels(), w.getnframes()
    pcm = np.frombuffer(w.readframes(n), dtype=np.int16)
mono = pcm[::ch].astype(np.int32)
mins = n / rate / 60
print(f"format: {ch}ch {rate}Hz {n/rate:.1f}s = {mins:.2f} min")

# 每分钟 RMS 与 440Hz 能量（抽 4 个 1 秒窗/分钟）
win = rate
step = rate * 15  # 每 15 秒一个窗
rows = []
for i in range(0, len(mono) - win, step):
    seg = mono[i:i + win].astype(np.float64)
    t = i / rate
    ang = 2 * np.pi * 440 / rate
    ref = np.cos(ang * np.arange(win))
    ref2 = np.sin(ang * np.arange(win))
    amp = 2 * np.hypot(seg @ ref, seg @ ref2) / win / 32768
    rows.append((t, amp))
amps = np.array([a for _, a in rows])
print(f"440Hz 内容: 窗数={len(rows)} 幅度 min={amps.min():.4f} max={amps.max():.4f} 均值={amps.mean():.4f}")
weak = [(round(t, 1), round(a, 4)) for t, a in rows if a < 0.02]
print("幅度 <0.02 的窗:", weak if weak else "无（内容全程连续）")

# 全量跳变扫描
d = np.abs(np.diff(mono))
mx = int(d.max())
big = int((d > 16384).sum())
top_idx = np.argsort(d)[-5:]
print(f"全文件最大样本跳变: {mx} ({20*np.log10(mx/32768):.1f} dBFS); >0.5FS 次数: {big}")
print("top5 跳变位置(s):", sorted(round(int(i)/rate, 2) for i in top_idx))
json.dump({"file": path, "seconds": round(n/rate, 1), "channels": ch, "rate": rate,
           "amp440_min": round(float(amps.min()), 4), "amp440_mean": round(float(amps.mean()), 4),
           "max_jump": mx, "jumps_over_half_fs": big},
          open("F1_analysis.json", "w"), indent=1)
print("F1_analysis.json written")
