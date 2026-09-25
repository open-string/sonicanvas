"""A5：参数拖动平滑性。tone → 滤波器 → 录音机，录制期间依次改参，检测采样级突变（咔哒）。
事件：t4 切频率 440→880；t8 增益 0.25→0.10；t12 低通截止 20000→500；t16 音量 1→0.4；t20 切高通 300。"""
import api, json, time
from pathlib import Path

PROF = "prf_b15cb16c80"
nodes = json.loads(Path("A1_nodes.json").read_text(encoding="utf-8"))
tone, rec = nodes["tone"], nodes["rec"]
flt = json.loads(Path("A2_file.json").read_text(encoding="utf-8"))["filter"]

# tone 直连 filter
for ch in (0, 1):
    try:
        api.call("POST", f"/api/profiles/{PROF}/edges",
                 {"from": {"node": tone, "ch": 0}, "to": {"node": flt, "ch": ch}})
        print(f"tone->{flt}:{ch}")
    except RuntimeError as ex:
        assert "已存在" in str(ex)
# 断开 tone→device 直连边（A1_micpath 遗留，避免扬声器出声干扰用户）
for e in api.call("GET", f"/api/profiles/{PROF}").get("edges", []):
    if e["from"]["node"] == tone and e["to"]["node"] == nodes["spk"]:
        api.call("DELETE", f"/api/profiles/{PROF}/edges/{e['id']}")
        print("removed tone->spk:", e["id"])

P = lambda n, patch: api.call("PATCH", f"/api/profiles/{PROF}/nodes/{n}", patch)
P(tone, {"on": True, "amp": 0.25, "freq": 440.0, "muted": False, "volume": 1.0})
P(flt, {"filterType": "lowpass", "freq": 20000.0, "volume": 1.0})
time.sleep(1)

api.call("POST", "/api/record/start", {"nodeId": rec})
def at(wait, label, node, patch):
    time.sleep(wait)
    P(node, patch)
    print(f"t+{label}")

at(4, "4s  tone freq 440->880",   tone, {"freq": 880.0})
at(4, "8s  tone amp 0.25->0.10",  tone, {"amp": 0.10})
at(4, "12s lowpass 20000->500",   flt,  {"freq": 500.0})
at(4, "16s filter volume 1->0.4", flt,  {"volume": 0.4})
at(4, "20s highpass 300",         flt,  {"filterType": "highpass", "freq": 300.0})
time.sleep(3)
stop = api.call("POST", "/api/record/stop", {"nodeId": rec})
P(tone, {"on": False})
print("wav:", stop["wav"]["file"], stop["wav"]["complete"])
Path("A5.json").write_text(json.dumps({"wav": stop["wav"], "filter": flt}, ensure_ascii=False), encoding="utf-8")
