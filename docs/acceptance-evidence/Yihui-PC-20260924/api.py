"""守护进程控制面 API 助手（验收专用）。用法: import api / python api.py GET /api/health"""
import json
import urllib.request

BASE = "http://127.0.0.1:51265"


def call(method, path, body=None):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=300) as r:
            payload = json.loads(r.read())
    except urllib.error.HTTPError as e:
        detail = e.read().decode(errors="replace")
        raise RuntimeError(f"HTTP {e.code} {method} {path}: {detail}") from None
    if not payload.get("ok", True):
        raise RuntimeError(f"{method} {path}: {payload}")
    return payload.get("data", payload)


if __name__ == "__main__":
    import sys
    method = sys.argv[1] if len(sys.argv) > 1 else "GET"
    path = sys.argv[2] if len(sys.argv) > 2 else "/api/health"
    body = json.loads(sys.argv[3]) if len(sys.argv) > 3 else None
    print(json.dumps(call(method, path, body), ensure_ascii=False, indent=2))
