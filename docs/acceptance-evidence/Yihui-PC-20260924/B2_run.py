"""B2 原声接管（外部线材降级）+ C 章降级路径：
soundcard 节点绑定 VB-CABLE 卡 → 混音器 port2（mic/tone 口静音）→ 物理输出 + 录音机。
顺序A：tone440 先播再验证路由；顺序B：接管中再开 tone880。"""
import api, json, subprocess, time
from pathlib import Path

PROF = "prf_b15cb16c80"
nodes = json.loads(Path("A1_nodes.json").read_text(encoding="utf-8"))
mixer, rec = nodes["mixer"], nodes["rec"]
EXE = r"C:\Users\<user>\lab\wavway\build\tauri-dist\sc-audio-win.exe"
CABLE_RENDER = "{0.0.0.00000000}.{b1ed5224-de3a-42d2-bfae-9c67e5712534}"
CABLE_CARD = "ext:{0.0.0.00000000}.{b1ed5224-de3a-42d2-bfae-9c67e5712534}"

# 录音机改接混音器
for e in api.call("GET", f"/api/profiles/{PROF}").get("edges", []):
    if e["to"]["node"] == rec:
        api.call("DELETE", f"/api/profiles/{PROF}/edges/{e['id']}")
for ch in (0, 1):
    try:
        api.call("POST", f"/api/profiles/{PROF}/edges",
                 {"from": {"node": mixer, "ch": 0}, "to": {"node": rec, "ch": ch}})
    except RuntimeError as ex:
        assert "已存在" in str(ex)

# 混音器：3 输入；静音 mic(0)、tone(1)，soundcard 接 port2
api.call("PATCH", f"/api/profiles/{PROF}/nodes/{mixer}", {"inChannels": 3})
api.call("PATCH", f"/api/profiles/{PROF}/nodes/{mixer}", {"inputGain": {"port": 0, "volume": 0.0}})
api.call("PATCH", f"/api/profiles/{PROF}/nodes/{mixer}", {"inputGain": {"port": 1, "volume": 0.0}})
api.call("PATCH", f"/api/profiles/{PROF}/nodes/{mixer}", {"inputGain": {"port": 2, "volume": 1.0}})

# soundcard 节点绑定 CABLE 卡（C 章降级：外部线材 → 虚拟声卡节点）
cable_card = next(c for c in api.call("GET", "/api/physical")["cards"] if c["uid"] == CABLE_CARD)
sc = api.call("POST", f"/api/profiles/{PROF}/nodes",
              {"kind": "soundcard", "name": cable_card["name"], "device": cable_card, "x": 40, "y": 900})
print("soundcard node:", sc["id"], sc.get("ref", {}).get("name"), "ch=", sc.get("channels"))
api.call("PATCH", f"/api/profiles/{PROF}/nodes/{sc['id']}", {"volume": 1.0})
for ch in (0, 1):
    try:
        api.call("POST", f"/api/profiles/{PROF}/edges",
                 {"from": {"node": sc["id"], "ch": ch}, "to": {"node": mixer, "ch": ch}})
        print(f"soundcard:{ch} -> mixer:{ch}")
    except RuntimeError as ex:
        assert "已存在" in str(ex)

# 顺序A：应用先播（440 已在默认设备上），录音开始验证经画布路由
t440 = subprocess.Popen([EXE, "tone", "--endpoint", CABLE_RENDER, "--frequency", "440",
                         "--gain", "0.2", "--seconds", "45"], stdout=subprocess.DEVNULL)
time.sleep(2)
api.call("POST", "/api/record/start", {"nodeId": rec})
time.sleep(8)

# 顺序B：接管中再开新应用（880）
t880 = subprocess.Popen([EXE, "tone", "--endpoint", CABLE_RENDER, "--frequency", "880",
                         "--gain", "0.2", "--seconds", "30"], stdout=subprocess.DEVNULL)
print("t+8s 顺序B：新应用 tone880 启动")
time.sleep(10)
stop = api.call("POST", "/api/record/stop", {"nodeId": rec})
t440.kill(); t880.kill()
t440.wait(); t880.wait()
print("wav:", stop["wav"]["file"], stop["wav"]["complete"])
Path("B2.json").write_text(json.dumps({"wav": stop["wav"], "soundcard": sc["id"]}, ensure_ascii=False), encoding="utf-8")
