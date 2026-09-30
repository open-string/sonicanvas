"""WAV 验证：格式（声道/采样率/位宽）+ 每秒窗内指定频率幅度（dBFS）。"""
import array, json, math, sys, wave

def amplitude(pcm, rate, freq):
    angle = 2 * math.pi * freq / rate
    real = sum(s * math.cos(angle * i) for i, s in enumerate(pcm))
    imag = sum(s * math.sin(angle * i) for i, s in enumerate(pcm))
    return 2 * math.hypot(real, imag) / len(pcm) / 32768

def analyze(path, freq=440.0):
    with wave.open(path, "rb") as w:
        fmt = {"channels": w.getnchannels(), "rate": w.getframerate(),
               "sampwidth": w.getsampwidth(), "frames": w.getnframes(),
               "seconds": round(w.getnframes() / w.getframerate(), 2)}
        rate = w.getframerate()
        ch = w.getnchannels()
        pcm = array.array("h", w.readframes(w.getnframes()))
    mono = pcm[::ch]
    win = rate
    per_sec = []
    for i in range(0, len(mono) - win + 1, win):
        seg = mono[i:i + win]
        a = amplitude(seg, rate, freq)
        rms = math.sqrt(sum(float(s) ** 2 for s in seg) / len(seg)) / 32768
        per_sec.append({"t": i // rate, "amp440": round(a, 5),
                        "rms": round(rms, 5),
                        "db440": round(20 * math.log10(a), 1) if a > 0 else -99})
    return {"file": path, "format": fmt, "perSecond": per_sec}

if __name__ == "__main__":
    out = analyze(sys.argv[1], float(sys.argv[2]) if len(sys.argv) > 2 else 440.0)
    print(json.dumps(out, ensure_ascii=False, indent=2))
