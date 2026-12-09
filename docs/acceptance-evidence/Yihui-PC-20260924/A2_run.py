"""A2：cable-in → 滤波器 → 录音机。滤波器前 8s=直通(gain)，中途切 Low-pass 500Hz。
外部两个 tone 进程（440Hz + 2000Hz）同时播进 CABLE。验证滤波效果与 48kHz/2ch。"""
import api, json, subprocess, time
from pathlib import Path

PROF = "prf_b15cb16c80"
nodes = json.loads(Path("A1_nodes.json").read_text(encoding="utf-8"))
cable, mixer, rec = nodes["cable"] if "cable" in nodes else "nd_3e8a46a307", nodes["mixer"], nodes["rec"]
CABLE_PLAY = "{0.0.0.00000000}.{b1ed5224-de3a-42d2-bfae-9c67e5712534}"
E = lambda spec: api.call("POST", f"/api/profiles/{PROF}/edges", spec)

# 重接录音机：混音器 → 录音机 换成 滤波器 → 录音机
for e in api.call("GET", f"/api/profiles/{PROF}").get("edges", []):
    if e["to"]["node"] == rec:
        api.call("DELETE", f"/api/profiles/{PROF}/edges/{e['id']}")
        print("removed edge to rec:", e["id"])

flt = api.call("POST", f"/api/profiles/{PROF}/nodes",
               {"kind": "filter", "name": "低通 500", "x": 360, "y": 460})
print("filter node:", flt["id"], flt.get("params", {}))
for ch in (0, 1):
    E({"from": {"node": cable, "ch": ch}, "to": {"node": flt["id"], "ch": ch}})  # filter inChannels=2?
E({"from": {"node": flt["id"], "ch": 0}, "to": {"node": rec, "ch": 0}})
E({"from": {"node": flt["id"], "ch": 1}, "to": {"node": rec, "ch": 1}})

P = lambda n, patch: api.call("PATCH", f"/api/profiles/{PROF}/nodes/{n}", patch)
P(flt["id"], {"filterType": "gain"})  # 先直通

tones = [subprocess.Popen([
    r"C:\Users\<user>\lab\wavway\build\tauri-dist\sc-audio-win.exe", "tone",
    "--endpoint", CABLE_PLAY, "--frequency", str(f), "--gain", "0.2", "--seconds", "30"],
    stdout=subprocess.PIPE, stderr=subprocess.PIPE) for f in (440, 2000)]
time.sleep(1)
assert all(p.poll() is None for p in tones), "tone 进程未启动"

api.call("POST", "/api/record/start", {"nodeId": rec})
time.sleep(8)
P(flt["id"], {"filterType": "lowpass", "freq": 500.0})
print("t+8s filterType -> lowpass 500Hz")
time.sleep(12)
stop = api.call("POST", "/api/record/stop", {"nodeId": rec})
for p in tones:
    p.communicate(timeout=10)
print("wav:", stop["wav"]["file"], stop["wav"]["complete"])
Path("A2_file.json").write_text(json.dumps(
    {"wav": stop["wav"], "filter": flt["id"]}, ensure_ascii=False), encoding="utf-8")
