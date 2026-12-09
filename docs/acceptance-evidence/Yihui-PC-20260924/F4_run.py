"""F4：应用重启 AutoLife。应用节点绑定 tone 进程 → 杀掉 → 节点等待 → 重启同路径进程 → 节点重连。
证据：events/log 时间线。"""
import api, json, subprocess, time
from pathlib import Path

PROF = "prf_b15cb16c80"
EXE = r"C:\Users\<user>\lab\wavway\build\tauri-dist\sc-audio-win.exe"
CABLE_RENDER = "{0.0.0.00000000}.{b1ed5224-de3a-42d2-bfae-9c67e5712534}"

def daemon_pids():
    apps = api.call("GET", "/api/apps")
    apps = apps["apps"] if isinstance(apps, dict) else apps
    return [a["pid"] for a in apps if a.get("name") == "sc-audio-win"]

def events_since(n):
    ev = api.call("GET", "/api/events/log")
    items = ev if isinstance(ev, list) else ev.get("events", ev.get("items", []))
    return items[n:]

base_events = api.call("GET", "/api/events/log")
base_count = len(base_events if isinstance(base_events, list) else base_events.get("events", []))

# 1) 起应用，等守护确认
app1 = subprocess.Popen([EXE, "tone", "--endpoint", CABLE_RENDER, "--frequency", "660",
                         "--gain", "0.1", "--seconds", "300"], stdout=subprocess.DEVNULL)
pid = None
for _ in range(20):
    time.sleep(0.5)
    if app1.pid in daemon_pids():
        pid = app1.pid
        break
print("应用1 pid:", pid, "守护已确认")
assert pid

# 2) 建应用节点
node = api.call("POST", f"/api/profiles/{PROF}/nodes",
                {"kind": "application", "name": "tone-660", "pid": pid,
                 "platform": "windows", "executablePath": EXE, "x": 40, "y": 1140})
print("app node:", node["id"])

# 3) 杀进程 → 节点进入等待
time.sleep(2)
app1.kill(); app1.wait()
time.sleep(3)
for e in events_since(base_count):
    print("  event:", e.get("message", "")[:110])
base_count = len(api.call("GET", "/api/events/log").get("events", []))

# 4) 重启同路径应用 → 节点应重连
app2 = subprocess.Popen([EXE, "tone", "--endpoint", CABLE_RENDER, "--frequency", "660",
                         "--gain", "0.1", "--seconds", "120"], stdout=subprocess.DEVNULL)
pid2 = None
for _ in range(20):
    time.sleep(0.5)
    if app2.pid in daemon_pids():
        pid2 = app2.pid
        break
print("应用2 pid:", pid2)
time.sleep(4)
print("--- 重启后事件 ---")
for e in events_since(base_count):
    print("  event:", e.get("message", "")[:110])
# 节点当前 pid/状态
p = api.call("GET", f"/api/profiles/{PROF}")
for n in p["nodes"]:
    if n["id"] == node["id"]:
        print("节点当前 pid:", n.get("pid"), "state:", n.get("state"), json.dumps({k: n.get(k) for k in ('error', 'attention')}, ensure_ascii=False))
app2.kill(); app2.wait()
Path("F4_node.json").write_text(json.dumps({"node": node["id"], "pid1": pid, "pid2": pid2}, ensure_ascii=False), encoding="utf-8")
