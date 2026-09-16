"""Run CLI parsing checks on Windows without audio hardware or device mutation."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile

exe = str(Path(sys.argv[1]).resolve())
help_result = subprocess.run([exe, "--help"], capture_output=True, text=True, timeout=10)
assert help_result.returncode == 0 and "capture-process" in help_result.stdout
probe_result=subprocess.run([exe,'diagnose'],capture_output=True,text=True,timeout=20)
assert probe_result.returncode==0,probe_result.stderr
probe=json.loads(probe_result.stdout)
assert probe['versionKnown'] and probe['minimumBuild']==19045 and probe['audioObserved'] is False
assert probe['state'] in ('supported','unavailable','failed'),probe
if probe['state']=='supported':assert probe['hresult']=='0x00000000'
else:assert probe['error']
with tempfile.TemporaryDirectory(prefix="sonicanvas-cli-") as directory:
    output = str(Path(directory) / "must-not-exist.wav")
    cases = [
        ["unknown"],
        ["list", "--out", output],
        ["capture-process", "--pid", "-1", "--out", output],
        ["capture-process", "--pid", "4294967296", "--out", output],
        ["capture-process", "--pid", "12", "--seconds", "0", "--out", output],
        ["capture-process", "--pid", "12", "--seconds", "3601", "--out", output],
        ["capture-process", "--pid", "12", "--pid", "13", "--out", output],
        ["capture-process", "--pid", "12", "--out", ""],
        ["capture-input", "--pid", "12", "--out", output],
        ["tone"],
        ["tone", "--endpoint", "unused", "--gain", "NaN"],
        ["tone", "--endpoint", "unused", "--gain", "0.9"],
        ["tone", "--endpoint", "unused", "--frequency", "0"],
    ]
    for case in cases:
        result = subprocess.run([exe, *case], capture_output=True, text=True, timeout=10)
        assert result.returncode == 1, (case, result.returncode, result.stdout, result.stderr)
        assert json.loads(result.stderr)["ok"] is False, case
        assert not Path(output).exists(), case
print(f"PASS Windows CLI: help and {len(cases)} rejected requests; no audio endpoints opened")
