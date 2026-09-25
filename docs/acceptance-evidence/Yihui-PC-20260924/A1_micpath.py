"""A1 麦克风路径证明：tone 直连输出、混音器 tone 输入增益=0，
录音中的 440Hz 只能来自 扬声器→空气→麦克风 的物理回路。"""
import api, json, time
from pathlib import Path

PROF = "prf_b15cb16c80"
nodes = json.loads(Path("A1_nodes.json").read_text(encoding="utf-8"))
tone, mixer, rec, spk = nodes["tone"], nodes["mixer"], nodes["rec"], nodes["spk"]
P = lambda n, patch: api.call("PATCH", f"/api/profiles/{PROF}/nodes/{n}", patch)
E = lambda spec: api.call("POST", f"/api/profiles/{PROF}/edges", spec)

# tone 直连输出（两条 L/R），绕开混音器
for ch in (0, 1):
    try:
        E({"from": {"node": tone, "ch": 0}, "to": {"node": spk, "ch": ch}})
        print(f"tone直连spk:{ch} ok")
    except RuntimeError as e:
        print(f"tone直连spk:{ch}: {e}")
# 混音器上切掉 tone 输入（port1），只留麦克风
P(mixer, {"inputGain": {"port": 1, "volume": 0.0}})
P(tone, {"on": True, "amp": 0.85, "freq": 440.0, "muted": False, "volume": 1.0})
time.sleep(1)

api.call("POST", "/api/record/start", {"nodeId": rec})
time.sleep(10)
stop = api.call("POST", "/api/record/stop", {"nodeId": rec})
print("wav:", stop["wav"]["file"], stop["wav"]["complete"])
P(tone, {"on": False, "amp": 0.25})
Path("A1_micpath_file.json").write_text(json.dumps(stop["wav"], ensure_ascii=False), encoding="utf-8")
