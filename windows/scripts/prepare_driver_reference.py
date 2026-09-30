#!/usr/bin/env python3
"""Fetch only hash-pinned SysVAD reference files; never build/install a driver."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import subprocess
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args()
    driver = Path(__file__).resolve().parents[1] / "driver"
    lock = json.loads((driver / "reference.lock.json").read_text())
    commit = lock["commit"]
    if len(commit) != 40 or any(c not in "0123456789abcdef" for c in commit):
        raise ValueError("reference commit must be a full lowercase SHA")
    root = driver / ".reference" / commit
    for entry in lock["files"]:
        relative = PurePosixPath(entry["path"])
        if relative.is_absolute() or ".." in relative.parts or "\\" in entry["path"]:
            raise ValueError("unsafe reference path")
        if str(relative) != "LICENSE" and not str(relative).startswith("audio/sysvad/"):
            raise ValueError("path outside SysVAD reference allowlist")
        target = root.joinpath(*relative.parts)
        if target.exists():
            data = target.read_bytes()
        elif args.verify_only:
            raise FileNotFoundError(target)
        else:
            url = f"https://raw.githubusercontent.com/microsoft/Windows-driver-samples/{commit}/{relative}"
            data = subprocess.check_output([
                "curl", "--proto", "=https", "--proto-redir", "=https", "--fail", "--location",
                "--silent", "--show-error", "--max-time", "60", url,
            ], timeout=65)
        if hashlib.sha256(data).hexdigest() != entry["sha256"]:
            raise ValueError(f"SHA-256 mismatch: {relative}; refusing to overwrite")
        if not target.exists():
            target.parent.mkdir(parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as temporary:
                temporary.write(data)
                temporary_path = Path(temporary.name)
            temporary_path.replace(target)
        print(f"verified {relative}")
    print(f"Reference only: {root}")
    print("No Sonicanvas .sys or audio endpoint was built or installed.")


if __name__ == "__main__":
    main()
