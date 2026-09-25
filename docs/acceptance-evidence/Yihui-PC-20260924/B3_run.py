"""B3 反馈防护：system 节点 → CABLE 输出节点（cab_out）构成设备级回环。
tone880 提供源。录音机记录 system 路径 20s：若防护生效，电平应被切断/抑制而非无限增长。"""
import api, json, subprocess, time
from pathlib import Path

PROF = "prf_b15cb16c80"
nodes = json.loads(Path("A1_nodes.json").read_text(encoding="utf-8"))
tone, mixer, rec = nodes["tone"], nodes["mixer"], nodes["rec"]
sysn, cab_out = "nd_a6813eeaa0", "nd_abec1bb873"

log_len_before = sum(1 for _ in open(Path.home() / "AppData/Local/Sonicanvas/logs/daemon-20260924-141542.log", encoding="utf-8", errors="replace"))

# 回环边：system -> cab_out
for ch in (0, 1):
    try:
        api.call("POST", f"/api/profiles/{PROF}/edges",
                 {"from": {"node": sysn, "ch": ch}, "to": {"node": cab_out, "ch": ch}})
        print(f"loop edge system:{ch} -> cab_out:{ch}")
    except RuntimeError as ex:
        print("edge rejected:", str(ex)[:150])

api.call("PATCH", f"/api/profiles/{PROF}/nodes/{tone}", {"on": True, "amp": 0.25, "freq": 880.0, "muted": False})
time.sleep(1)
api.call("POST", "/api/record/start", {"nodeId": rec})
time.sleep(20)
stop = api.call("POST", "/api/record/stop", {"nodeId": rec})
api.call("PATCH", f"/api/profiles/{PROF}/nodes/{tone}", {"on": False})

# 观察日志新增
logf = Path.home() / "AppData/Local/Sonicanvas/logs/daemon-20260924-141542.log"
lines = logf.read_text(encoding="utf-8", errors="replace").splitlines()[log_len_before:]
print("--- 守护日志新增 ---")
for l in lines:
    print(" ", l[:160])

print("wav:", stop["wav"]["file"], stop["wav"]["complete"])
Path("B3.json").write_text(json.dumps({"wav": stop["wav"]}, ensure_ascii=False), encoding="utf-8")
