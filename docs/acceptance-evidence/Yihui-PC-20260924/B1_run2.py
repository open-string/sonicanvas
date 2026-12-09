"""B1 实测（默认输出已为 CABLE Input）：
系统声音节点捕获默认回环：外部 tone440 应录到；画布自身监听 tone880（同设备）不应录到。"""
import api, json, subprocess, time
from pathlib import Path

PROF = "prf_b15cb16c80"
nodes = json.loads(Path("A1_nodes.json").read_text(encoding="utf-8"))
rec, mixer, tone = nodes["rec"], nodes["mixer"], nodes["tone"]
CABLE_RENDER = "{0.0.0.00000000}.{b1ed5224-de3a-42d2-bfae-9c67e5712534}"
EXE = r"C:\Users\<user>\lab\wavway\build\tauri-dist\sc-audio-win.exe"

# 系统声音节点（上次已建 nd_a6813eeaa0 则复用）并连到录音机
sysn = "nd_a6813eeaa0"
have_edges = {e["id"] for e in api.call("GET", f"/api/profiles/{PROF}").get("edges", [])}
for ch in (0, 1):
    spec = {"from": {"node": sysn, "ch": ch}, "to": {"node": rec, "ch": ch}}
    import json as j
    key = None
    try:
        api.call("POST", f"/api/profiles/{PROF}/edges", spec)
        print(f"system:{ch} -> rec:{ch}")
    except RuntimeError as ex:
        assert "已存在" in str(ex)

# 画布自身监听：tone 880 → mixer → CABLE 输出节点（同默认设备）
cab_out = api.call("POST", f"/api/profiles/{PROF}/nodes",
                   {"kind": "device", "name": "CABLE 监听输出", "ref": {"id": CABLE_RENDER}, "x": 700, "y": 40})
api.call("PATCH", f"/api/profiles/{PROF}/nodes/{tone}", {"on": True, "amp": 0.25, "freq": 880.0, "muted": False, "volume": 1.0})
for ch in (0, 1):
    try:
        api.call("POST", f"/api/profiles/{PROF}/edges",
                 {"from": {"node": mixer, "ch": 0}, "to": {"node": cab_out["id"], "ch": ch}})
    except RuntimeError as ex:
        assert "已存在" in str(ex)
print("monitor: tone880 -> mixer -> CABLE render（画布自身进程的输出）")

# 外部进程播 440 到默认设备
ext = subprocess.Popen([EXE, "tone", "--endpoint", CABLE_RENDER, "--frequency", "440",
                        "--gain", "0.2", "--seconds", "25"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1.5)

api.call("POST", "/api/record/start", {"nodeId": rec})
time.sleep(18)
stop = api.call("POST", "/api/record/stop", {"nodeId": rec})
ext.communicate(timeout=15)
api.call("PATCH", f"/api/profiles/{PROF}/nodes/{tone}", {"on": False})
print("wav:", stop["wav"]["file"], stop["wav"]["complete"])
Path("B1.json").write_text(json.dumps({"wav": stop["wav"], "systemNode": sysn,
                                        "cabOut": cab_out["id"]}, ensure_ascii=False), encoding="utf-8")
