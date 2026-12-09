"""F4 第二轮：SSE 监听 + 应用重启。观察节点 error 从「waiting」恢复。"""
import api, json, subprocess, threading, time, urllib.request
from pathlib import Path

PROF = "prf_b15cb16c80"
EXE = r"C:\Users\<user>\lab\wavway\build\tauri-dist\sc-audio-win.exe"
CABLE_RENDER = "{0.0.0.00000000}.{b1ed5224-de3a-42d2-bfae-9c67e5712534}"

sse_lines = []
stop_sse = False
def sse_reader():
    r = urllib.request.urlopen("http://127.0.0.1:54256/api/events", timeout=60)
    for raw in r:
        line = raw.decode(errors="replace").strip()
        if line:
            sse_lines.append(line)
        if stop_sse:
            break
threading.Thread(target=sse_reader, daemon=True).start()
time.sleep(0.5)

app1 = subprocess.Popen([EXE, "tone", "--endpoint", CABLE_RENDER, "--frequency", "660",
                         "--gain", "0.1", "--seconds", "300"], stdout=subprocess.DEVNULL)
pid = None
for _ in range(20):
    time.sleep(0.5)
    apps = api.call("GET", "/api/apps")
    apps = apps["apps"] if isinstance(apps, dict) else apps
    if app1.pid in [a["pid"] for a in apps if a.get("name") == "sc-audio-win"]:
        pid = app1.pid
        break
node = api.call("POST", f"/api/profiles/{PROF}/nodes",
                {"kind": "application", "name": "tone-restart", "pid": pid,
                 "platform": "windows", "executablePath": EXE, "x": 40, "y": 1140})
print("app node:", node["id"], "pid:", pid)
time.sleep(3)
sse_lines.clear()

app1.kill(); app1.wait()
time.sleep(3)
killed_events = list(sse_lines)
sse_lines.clear()
print("--- 杀进程后的 SSE 节点事件 ---")
for l in killed_events:
    if node["id"] in l:
        print(" ", l[:220])

app2 = subprocess.Popen([EXE, "tone", "--endpoint", CABLE_RENDER, "--frequency", "660",
                         "--gain", "0.1", "--seconds", "120"], stdout=subprocess.DEVNULL)
print("重启 pid:", app2.pid)
deadline = time.time() + 40
rebound = False
while time.time() < deadline:
    hits = [l for l in sse_lines if node["id"] in l]
    cleared = [l for l in hits if "waiting" not in l and "exited" not in l]
    if cleared:
        rebound = True
        print("--- 重启后节点事件（恢复）---")
        for l in cleared[-6:]:
            print(" ", l[:220])
        break
    time.sleep(1)
if not rebound:
    print("--- 40 秒内未观察到恢复事件；最后节点事件 ---")
    hits = [l for l in sse_lines if node["id"] in l]
    for l in hits[-6:]:
        print(" ", l[:220])
try:
    api.call("DELETE", f"/api/profiles/{PROF}/nodes/{node['id']}")
except RuntimeError:
    pass
app2.kill(); app2.wait()
stop_sse = True
Path("F4_round2.json").write_text(json.dumps(
    {"killed_events": [l[:200] for l in killed_events if node["id"] in l][:5], "rebound": rebound},
    ensure_ascii=False), encoding="utf-8")
