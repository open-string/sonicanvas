"""Compare real Mac model output with the Windows control model, request by request."""
import argparse
import json
import random
import subprocess

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--oracle", required=True)
parser.add_argument("--dotnet", required=True)
parser.add_argument("--control", required=True)
args = parser.parse_args()
bases = [
    {"kind": "input", "device": {"id": "hw_mic", "name": "Mic"}},
    {"kind": "device", "device": "speaker"},
    {"kind": "soundcard", "device": {"id": "cable", "name": "Cable", "uid": "SonicanvasVA_test"}},
    {"kind": "application", "app": "音频 App"}, {"kind": "system"},
    {"kind": "tone"}, {"kind": "player", "file": "/music/example.wav"},
    {"kind": "midi", "virtual": True}, {"kind": "midiout", "virtual": True},
    {"kind": "midi", "device": {"id": 7, "name": "Piano"}}, {"kind": "seq"},
    {"kind": "mixer"}, {"kind": "filter"}, {"kind": "recorder"},
    {"kind": "plugin", "plugin": {"format": "clap", "path": "p.clap", "id": "synth", "notes": True, "inChannels": 0, "outChannels": 2}},
    {"kind": "plugin", "ref": {"format": "au", "id": "au:aufx:mrev:appl", "pluginId": "aufx:mrev:appl"}},
    {"kind": "plugin", "plugin": {"format": "vst3", "path": "p.vst3", "id": "gain", "inChannels": 2, "outChannels": 2}},
    {"kind": "plugin", "plugin": {"format": "lv2", "path": "p.lv2", "id": "gain"}},
]
requests = [{"op": "node", "spec": b} for b in bases]
patches = [
    {"channels": 1}, {"channels": 64}, {"channels": 0}, {"channels": 65}, {"channels": "2"}, {"channels": 2.6},
    {"volume": 2, "muted": 1, "pinned": 0, "origin": "auto"},
    {"volume": "", "freq": -1, "amp": 2, "on": 1, "x": -2.5, "y": 88},
    {"inputGains": [0.4, 2, -1], "inChannels": 4},
    {"steps": [{"on": True, "note": 999}], "bpm": 20, "division": 2, "gate": 0, "playing": True},
    {"name": "  custom  ", "pluginParams": {"gain": "0.75", "bad": "no"}},
]
requests += [{"op": "node", "spec": {**b, **p}} for b in bases for p in patches]
requests += [{"op": "node", "spec": s} for s in [{}, {"kind": "bogus"}, {"kind": "input"}, {"kind": "application"}, {"kind": "plugin"}]]
rng = random.Random(7139)
for _ in range(200):
    spec = {**rng.choice(bases), "channels": rng.choice([1, 2, 4, 32, 64, "3", -1]),
            "volume": rng.uniform(-2, 3), "freq": rng.uniform(-100, 40000), "amp": rng.uniform(-1, 2)}
    requests.append({"op": "node", "spec": spec})
for ch in [-1, 0, 2, 63, 64, "1", 2.5]:
    requests.append({"op": "edge", "spec": {"from": {"node": "source", "ch": ch}, "to": {"node": "sink", "ch": 0}}})
requests += [{"op": "edge", "spec": {"from": {"node": "a"}, "to": {"node": "b"}, "midi": True}},
             {"op": "edge", "spec": {"from": {"node": "a", "ch": 0}, "to": {"node": "a", "ch": 1}}}]


def run(command, cases):
    result = subprocess.run(command, input="".join(json.dumps(r, ensure_ascii=False) + "\n" for r in cases),
                            capture_output=True, text=True, check=True, timeout=45)
    lines = [json.loads(line) for line in result.stdout.splitlines()]
    assert len(lines) == len(cases), (command, result.stdout, result.stderr)
    return lines


def normalize(value):
    if isinstance(value, dict):
        return {k: normalize(v) for k, v in value.items() if k not in {"createdAt", "updatedAt"} and not (k == "id" and isinstance(v, str) and v.startswith(("nd_", "ed_", "prf_")))}
    if isinstance(value, list):
        return [normalize(v) for v in value]
    return value


expected = run([args.oracle], requests)
actual = run([args.dotnet, args.control, "--contract"], requests)
failures = []
for request, a, b in zip(requests, expected, actual):
    if normalize(a) != normalize(b):
        failures.append({"request": request, "mac": a, "windows": b})
for failure in failures[:8]:
    print(json.dumps(failure, ensure_ascii=False, indent=2))
assert not failures, f"{len(failures)} mismatches across {len(requests)} requests"
ports = [{"op": "ports", "spec": r["data"]} for r in expected if r["ok"] and "kind" in r["data"]]
assert run([args.oracle], ports) == run([args.dotnet, args.control, "--contract"], ports)
print(f"PASS {len(requests)} Mac/Windows factory cases and {len(ports)} port-count cases")
