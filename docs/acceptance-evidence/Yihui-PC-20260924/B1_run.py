"""B1：系统声音捕获 + 排除自身。
默认输出切到 CABLE Input（私有默认设备 ABI，兼作 B2 前置）；
系统声音节点捕获默认设备回环：外部 tone440 应录到；画布自身监听 tone880（同设备）不应录到。"""
import api, json, subprocess, time
from pathlib import Path

PROF = "prf_b15cb16c80"
nodes = json.loads(Path("A1_nodes.json").read_text(encoding="utf-8"))
rec, mixer, spk = nodes["rec"], nodes["mixer"], nodes["spk"]
tone = nodes["tone"]
CABLE_RENDER = "{0.0.0.00000000}.{b1ed5224-de3a-42d2-bfae-9c67e5712534}"   # CABLE Input (render)
CABLE_HWID = "{0.0.0.00000000}.{b1ed5224-de3a-42d2-bfae-9c67e5712534}"
EXE = r"C:\Users\<user>\lab\wavway\build\tauri-dist\sc-audio-win.exe"

# 1) 清理录音机旧连线
for e in api.call("GET", f"/api/profiles/{PROF}").get("edges", []):
    if e["to"]["node"] == rec:
        api.call("DELETE", f"/api/profiles/{PROF}/edges/{e['id']}")
        print("removed edge:", e["id"])

# 2) 系统声音节点
sysn = api.call("POST", f"/api/profiles/{PROF}/nodes",
                {"kind": "system", "name": "系统声音", "x": 360, "y": 900})
print("system node:", sysn["id"], sysn.get("params"))
for ch in (0, 1):
    api.call("POST", f"/api/profiles/{PROF}/edges",
             {"from": {"node": sysn["id"], "ch": ch}, "to": {"node": rec, "ch": ch}})

# 3) 切默认输出 → CABLE Input（私有 ABI）
r = api.call("POST", "/api/system/default", {"hwId": CABLE_HWID, "scope": "output"})
print("set default:", json.dumps(r, ensure_ascii=False)[:200])
time.sleep(1)
phys = api.call("GET", "/api/physical")
for o in phys["outputs"]:
    print("output:", o["name"], "default=", o.get("default"))

# 4) 画布自身监听：tone 880 → mixer → CABLE 输出节点
#    spk 节点改绑 CABLE render（device 节点换 ref）——直接新建，避免弄乱 A1 证据
cab_out = api.call("POST", f"/api/profiles/{PROF}/nodes",
                   {"kind": "device", "name": "CABLE 监听输出", "ref": {"id": CABLE_RENDER}, "x": 700, "y": 40})
api.call("PATCH", f"/api/profiles/{PROF}/nodes/{tone}", {"on": True, "amp": 0.25, "freq": 880.0, "muted": False, "volume": 1.0})
api.call("PATCH", f"/api/profiles/{PROF}/nodes/{mixer}", {"inputGains": [1.0, 1.0]})
# tone 已连 mixer:1（A1 边仍在），mixer 需连到 cab_out
for ch in (0, 1):
    try:
        api.call("POST", f"/api/profiles/{PROF}/edges",
                 {"from": {"node": mixer, "ch": 0}, "to": {"node": cab_out["id"], "ch": ch}})
    except RuntimeError as ex:
        assert "已存在" in str(ex)
print("monitor path: tone880 -> mixer -> CABLE render")

# 5) 外部进程播 440 到 CABLE render（系统声音）
ext = subprocess.Popen([EXE, "tone", "--endpoint", CABLE_RENDER, "--frequency", "440",
                        "--gain", "0.2", "--seconds", "20"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1.5)

# 6) 录 14s（外部 tone 覆盖 t0..t14 大部分）
api.call("POST", "/api/record/start", {"nodeId": rec})
time.sleep(14)
stop = api.call("POST", "/api/record/stop", {"nodeId": rec})
ext.communicate(timeout=10)
api.call("PATCH", f"/api/profiles/{PROF}/nodes/{tone}", {"on": False})
print("wav:", stop["wav"]["file"], stop["wav"]["complete"])
Path("B1.json").write_text(json.dumps({"wav": stop["wav"], "systemNode": sysn["id"],
                                        "cabOut": cab_out["id"]}, ensure_ascii=False), encoding="utf-8")
