"""A3 干净隔离实验：
1. 断开 CABLE→filter，录音机只听 filter；filter 只接被捕获应用节点。
2. 起 tone880（目标应用），以守护进程上报 pid 绑定应用节点。
3. 录音 12s：t+4s 起第二个进程 tone440（未绑定）——验证不混入。
4. t+8s 杀掉 tone880——验证捕获源退出后录音正常收尾。
"""
import api, json, subprocess, time
from pathlib import Path

PROF = "prf_b15cb16c80"
nodes = json.loads(Path("A1_nodes.json").read_text(encoding="utf-8"))
rec, cable = nodes["rec"], "nd_3e8a46a307"
flt = json.loads(Path("A2_file.json").read_text(encoding="utf-8"))["filter"]
CABLE_PLAY = "{0.0.0.00000000}.{b1ed5224-de3a-42d2-bfae-9c67e5712534}"
EXE = r"C:\Users\<user>\lab\wavway\build\tauri-dist\sc-audio-win.exe"

# 清理旧连线：cable→filter、旧 app→filter
for e in api.call("GET", f"/api/profiles/{PROF}").get("edges", []):
    if e["from"]["node"] in (cable, "nd_83ad7f5773") and e["to"]["node"] == flt:
        api.call("DELETE", f"/api/profiles/{PROF}/edges/{e['id']}")
        print("removed:", e["id"])
try:
    api.call("DELETE", f"/api/profiles/{PROF}/nodes/nd_83ad7f5773")  # 旧 app 节点（绑定已死 pid）
    print("removed stale app node")
except RuntimeError as ex:
    if "404" not in str(ex):
        raise

api.call("PATCH", f"/api/profiles/{PROF}/nodes/{flt}", {"filterType": "gain", "volume": 1.0})

tone880 = subprocess.Popen([EXE, "tone", "--endpoint", CABLE_PLAY, "--frequency", "880",
                            "--gain", "0.2", "--seconds", "30"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
daemon_pid = None
for i in range(20):  # 最多等 10s：会话枚举有滞后
    time.sleep(0.5)
    apps = api.call("GET", "/api/apps")
    apps = apps["apps"] if isinstance(apps, dict) else apps
    mine = [a for a in apps if a.get("name") == "sc-audio-win"]
    if any(a["pid"] == tone880.pid for a in mine):
        daemon_pid = tone880.pid
        print(f"daemon 在 {0.5*(i+1)}s 后确认 pid {daemon_pid}")
        break
if daemon_pid is None:
    print(f"python tone880 pid={tone880.pid} alive={tone880.poll() is None}")
    print("daemon sees:", [(a['pid'], a.get('sessionPids')) for a in mine])
    tone880.kill()
    raise SystemExit("守护进程未枚举到 tone 进程 —— 记录现象后终止")

app = api.call("POST", f"/api/profiles/{PROF}/nodes",
               {"kind": "application", "name": "tone880", "pid": daemon_pid,
                "platform": "windows", "executablePath": EXE, "x": 360, "y": 700})
print("app node:", app["id"], "bound pid:", daemon_pid)
for ch in (0, 1):
    try:
        api.call("POST", f"/api/profiles/{PROF}/edges",
                 {"from": {"node": app["id"], "ch": ch}, "to": {"node": flt, "ch": ch}})
    except RuntimeError as ex:
        assert "已存在" in str(ex)

api.call("POST", "/api/record/start", {"nodeId": rec})
time.sleep(4)
tone440 = subprocess.Popen([EXE, "tone", "--endpoint", CABLE_PLAY, "--frequency", "440",
                            "--gain", "0.2", "--seconds", "30"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
print(f"t+4s 干扰进程 tone440 pid={tone440.pid} 启动")
time.sleep(4)
tone880.kill(); tone880.wait()
print("t+8s 目标进程 tone880 被 kill")
time.sleep(4)
stop = api.call("POST", "/api/record/stop", {"nodeId": rec})
tone440.kill(); tone440.wait()
print("wav:", stop["wav"]["file"], "complete=", stop["wav"]["complete"], "error=", stop["wav"].get("error"))
Path("A3_iso.json").write_text(json.dumps(
    {"wav": stop["wav"], "appNode": app["id"], "daemonPid": daemon_pid,
     "pythonPid880": tone880.pid, "pythonPid440": tone440.pid}, ensure_ascii=False), encoding="utf-8")
