"""A1 建图（幂等）：内置麦克风 → 混音器 → 板载输出；tone → 混音器第二路；混音器 → 录音机。"""
import api, json

PROF = "prf_b15cb16c80"
MIC = "{0.0.1.00000000}.{ee870483-7083-40e6-b3e2-968f020d152b}"   # Realtek Microphone Array
SPK = "{0.0.0.00000000}.{e4d5a8d4-5b1d-498a-9ebf-73d85d184b44}"   # Realtek Speakers

api.call("POST", f"/api/profiles/{PROF}/activate")

# 清理旧节点（幂等重跑）
for n in api.call("GET", f"/api/profiles/{PROF}").get("nodes", []):
    api.call("DELETE", f"/api/profiles/{PROF}/nodes/{n['id']}")
    print(f"cleaned {n['id']} ({n.get('kind')})")

nodes = {}
def add(key, spec):
    n = api.call("POST", f"/api/profiles/{PROF}/nodes", spec)
    nodes[key] = n["id"]
    print(f"add {key}: {n['id']} kind={n.get('kind')} ch={n.get('channels')}/{n.get('inChannels')}")
    return n

add("mic",   {"kind": "input", "name": "内置麦克风", "ref": {"id": MIC}, "x": 40, "y": 40})
add("tone",  {"kind": "tone", "name": "测试音 440", "x": 40, "y": 320})
add("mixer", {"kind": "mixer", "name": "混音器", "x": 360, "y": 160})
add("spk",   {"kind": "device", "name": "板载输出", "ref": {"id": SPK}, "x": 700, "y": 40})
add("rec",   {"kind": "recorder", "name": "录音机", "x": 700, "y": 320})

# 混音器需要两路输入
api.call("PATCH", f"/api/profiles/{PROF}/nodes/{nodes['mixer']}", {"inChannels": 2})

def edge(a, ach, b, bch):
    try:
        e = api.call("POST", f"/api/profiles/{PROF}/edges",
                     {"from": {"node": nodes[a], "ch": ach}, "to": {"node": nodes[b], "ch": bch}})
        print(f"edge {a}:{ach} -> {b}:{bch}: {e.get('id')}")
    except RuntimeError as ex:
        if "已存在" not in str(ex):
            raise
        print(f"edge {a}:{ach} -> {b}:{bch}: 已存在（跳过）")

edge("mic", 0, "mixer", 0)
edge("tone", 0, "mixer", 1)
# 混音器 mono 输出扇出到立体声目标的所有输入声道（与 web 端 connectAll 行为一致）
edge("mixer", 0, "spk", 0)
edge("mixer", 0, "spk", 1)
edge("mixer", 0, "rec", 0)
edge("mixer", 0, "rec", 1)

with open("A1_nodes.json", "w", encoding="utf-8") as f:
    json.dump(nodes, f, ensure_ascii=False, indent=2)
print(json.dumps(nodes, ensure_ascii=False))
