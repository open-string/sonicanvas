"""A1 补测：混音器输入口增益（GUI 推子同款增量 inputGain:{port,volume}）实时生效。"""
import api, json, time
from pathlib import Path

PROF = "prf_b15cb16c80"
nodes = json.loads(Path("A1_nodes.json").read_text(encoding="utf-8"))
tone, mixer, rec = nodes["tone"], nodes["mixer"], nodes["rec"]
P = lambda n, patch: api.call("PATCH", f"/api/profiles/{PROF}/nodes/{n}", patch)

P(tone, {"on": True, "amp": 0.25, "freq": 440.0, "muted": False, "volume": 1.0})
P(mixer, {"inputGain": {"port": 1, "volume": 1.0}})
time.sleep(1)
api.call("POST", "/api/record/start", {"nodeId": rec})
time.sleep(5)
P(mixer, {"inputGain": {"port": 1, "volume": 0.25}})
print("t+5s mixer inputGain port1 -> 0.25")
time.sleep(5)
P(mixer, {"inputGain": {"port": 1, "volume": 0.0}})
print("t+10s mixer inputGain port1 -> 0.0")
time.sleep(4)
stop = api.call("POST", "/api/record/stop", {"nodeId": rec})
print("wav:", stop["wav"]["file"], stop["wav"]["complete"])
P(tone, {"on": False})
Path("A1_mixgain_file.json").write_text(json.dumps(stop["wav"], ensure_ascii=False), encoding="utf-8")
