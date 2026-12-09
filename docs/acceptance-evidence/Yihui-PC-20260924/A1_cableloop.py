"""A1 外部线材回路：外部 tone 进程 → CABLE 输入端；画布 CABLE 输出端(input 节点) → 混音器 → 录音机。
录音中出现 440Hz 即证明 真实输入设备信号 → 混音器 → 录音机 链路工作。"""
import api, json, subprocess, time
from pathlib import Path

PROF = "prf_b15cb16c80"
nodes = json.loads(Path("A1_nodes.json").read_text(encoding="utf-8"))
mixer, rec = nodes["mixer"], nodes["rec"]
CABLE_IN = "{0.0.1.00000000}.{7636d2e9-14fd-4c38-83da-4c806c0f1245}"   # CABLE Output (capture)
CABLE_PLAY = "{0.0.0.00000000}.{b1ed5224-de3a-42d2-bfae-9c67e5712534}" # CABLE Input (render)
P = lambda n, patch: api.call("PATCH", f"/api/profiles/{PROF}/nodes/{n}", patch)

n = api.call("POST", f"/api/profiles/{PROF}/nodes",
             {"kind": "input", "name": "CABLE 输入", "ref": {"id": CABLE_IN}, "x": 40, "y": 460})
cable = n["id"]
api.call("PATCH", f"/api/profiles/{PROF}/nodes/{cable}", {"volume": 1.0})
api.call("POST", f"/api/profiles/{PROF}/edges", {"from": {"node": cable, "ch": 0}, "to": {"node": mixer, "ch": 0}})
api.call("PATCH", f"/api/profiles/{PROF}/nodes/{mixer}", {"inputGain": {"port": 0, "volume": 1.0}})
print("cable input node:", cable)

# tone 直连仍指向 spk（上一脚本建立的边保留：不影响，spk 无声源时静默）
# 关掉画布 tone，避免混入
P(nodes["tone"], {"on": False, "muted": True})

tone_proc = subprocess.Popen([
    r"C:\Users\<user>\lab\wavway\build\tauri-dist\sc-audio-win.exe", "tone",
    "--endpoint", CABLE_PLAY, "--frequency", "440", "--gain", "0.2", "--seconds", "12"],
    stdout=subprocess.PIPE, stderr=subprocess.PIPE)
time.sleep(1)
assert tone_proc.poll() is None, "tone 进程未启动"

api.call("POST", "/api/record/start", {"nodeId": rec})
time.sleep(10)
stop = api.call("POST", "/api/record/stop", {"nodeId": rec})
tone_proc.communicate(timeout=10)
print("wav:", stop["wav"]["file"], stop["wav"]["complete"])
Path("A1_cableloop_file.json").write_text(json.dumps(stop["wav"], ensure_ascii=False), encoding="utf-8")
