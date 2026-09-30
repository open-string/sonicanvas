"""A1 实测：30 秒录音期间实时调 tone 音量/混音器输入增益/静音，验证推子实时跟随与两路混合。"""
import api, json, time
from pathlib import Path

PROF = "prf_b15cb16c80"
nodes = json.loads(Path("A1_nodes.json").read_text(encoding="utf-8"))
tone, mixer, rec = nodes["tone"], nodes["mixer"], nodes["rec"]
P = lambda n, patch: api.call("PATCH", f"/api/profiles/{PROF}/nodes/{n}", patch)

# 初始：tone 开、amp 0.25（礼貌音量），混音器两路增益 1.0
P(tone, {"on": True, "amp": 0.25, "freq": 440.0, "muted": False, "volume": 1.0})
P(mixer, {"inputGains": [1.0, 1.0], "muted": False})
time.sleep(1)

result = api.call("POST", "/api/record/start", {"nodeId": rec})
print("record start:", json.dumps(result, ensure_ascii=False)[:200])

def at(t, label, fn):
    time.sleep(t)
    fn()
    print(f"t+{label}")

at(8,  "8s  tone volume 1.0->0.35", lambda: P(tone, {"volume": 0.35}))
at(8,  "16s mixer inputGains[1] 1.0->0.25", lambda: P(mixer, {"inputGains": [1.0, 0.25]}))
at(8,  "24s tone muted", lambda: P(tone, {"muted": True}))
at(4,  "28s tone unmute", lambda: P(tone, {"muted": False}))
time.sleep(2)

stop = api.call("POST", "/api/record/stop", {"nodeId": rec})
print("record stop:", json.dumps(stop, ensure_ascii=False)[:200])
P(tone, {"on": False})
Path("A1_stop.json").write_text(json.dumps(stop, ensure_ascii=False), encoding="utf-8")
