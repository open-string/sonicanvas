"""A3：应用捕获隔离。app1(440Hz) 经画布应用节点→滤波器→录音机；app2(880Hz) 同机播放。
验证：只录到 app1；880 不混入；app1 中途被杀后录音正常收尾。"""
import api, json, subprocess, time
from pathlib import Path

PROF = "prf_b15cb16c80"
nodes = json.loads(Path("A1_nodes.json").read_text(encoding="utf-8"))
rec = nodes["rec"]
flt = json.loads(Path("A2_file.json").read_text(encoding="utf-8"))["filter"]
CABLE_PLAY = "{0.0.0.00000000}.{b1ed5224-de3a-42d2-bfae-9c67e5712534}"
EXE = r"C:\Users\<user>\lab\wavway\build\tauri-dist\sc-audio-win.exe"
E = lambda spec: api.call("POST", f"/api/profiles/{PROF}/edges", spec)

# 滤波器切回直通，重新接到录音机（A2 后滤波器悬空；已存在的连线容错跳过）
api.call("PATCH", f"/api/profiles/{PROF}/nodes/{flt}", {"filterType": "gain", "volume": 1.0})
for ch in (0, 1):
    try:
        E({"from": {"node": flt, "ch": ch}, "to": {"node": rec, "ch": ch}})
        print(f"filter:{ch}->rec:{ch} 连接")
    except RuntimeError as ex:
        if "已存在" in str(ex):
            print(f"filter:{ch}->rec:{ch} 已存在")
        else:
            raise

tone1 = subprocess.Popen([EXE, "tone", "--endpoint", CABLE_PLAY, "--frequency", "440", "--gain", "0.2", "--seconds", "40"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
tone2 = subprocess.Popen([EXE, "tone", "--endpoint", CABLE_PLAY, "--frequency", "880", "--gain", "0.2", "--seconds", "40"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
time.sleep(1.5)

apps = api.call("GET", "/api/apps")
apps = apps["apps"] if isinstance(apps, dict) else apps
mine = [a for a in apps if a["executablePath"].lower().endswith("sc-audio-win.exe")]
print("发声中的 sc-audio-win 进程:", [(a["pid"], a["name"]) for a in mine])
target = None
for a in mine:
    # 区分两个进程：探测各自的频率
    probe = api.call("POST", "/api/compatibility/probe", {"pid": a["pid"]}) if False else None
    target = mine  # 两进程都记下，用 pid 顺序对应
pids = [a["pid"] for a in mine]
print("tone1 pid(440) =", tone1.pid, " tone2 pid(880) =", tone2.pid, " 守护报的 pids =", pids)

app1_pid = tone1.pid
app = api.call("POST", f"/api/profiles/{PROF}/nodes",
               {"kind": "application", "name": "tone-440", "pid": app1_pid,
                "platform": "windows", "executablePath": EXE, "x": 360, "y": 700})
print("app node:", app["id"])
for ch in (0, 1):
    E({"from": {"node": app["id"], "ch": ch}, "to": {"node": flt, "ch": ch}})

api.call("POST", "/api/record/start", {"nodeId": rec})
print("recording 18s; t+12s kill tone1(440)")
time.sleep(12)
tone1.kill()
tone1.communicate(timeout=10)
print("tone1 killed at t+12s")
time.sleep(6)
stop = api.call("POST", "/api/record/stop", {"nodeId": rec})
tone2.communicate(timeout=10)
print("wav:", stop["wav"]["file"], "complete=", stop["wav"]["complete"], "error=", stop["wav"].get("error"))
Path("A3_file.json").write_text(json.dumps(
    {"wav": stop["wav"], "appNode": app["id"], "tone1pid": app1_pid, "tone2pid": tone2.pid,
     "daemonPids": pids}, ensure_ascii=False), encoding="utf-8")
