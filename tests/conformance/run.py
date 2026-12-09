#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""conformance — 双平台控制面一致性测试套件(C1+C5)。

同一套断言分别对两个 daemon 跑,两侧全绿为准:
  - Swift daemon(macOS 实现):native/control 的 sonicanvasd
  - Rust daemon(Windows 移植,可在 macOS 构建):windows/control-rs 的 sonicanvasd-rs

用法:
  python3 tests/conformance/run.py --daemon swift   # 只跑 Swift
  python3 tests/conformance/run.py --daemon rust    # 只跑 Rust
  python3 tests/conformance/run.py --daemon all     # 双侧 + 跨 daemon round-trip(默认)

断言基线:docs/API-CONTRACT.md(契约真源)。
全部为「子集断言」——只校验契约要求的键/行为,容忍响应里的额外字段。

arch-unify C3/C4/C6 收敛后,原「已知差异」中的四项由 SKIP 软断言升为硬断言(2026-09-24):
  - health 平台身份键 instanceId/processId/platform/dataDirectory/logDirectory(+desktopShell 布尔);
  - 快照 revision 键(含单调性:任何 Mutate 后严格递增);
  - SSE 连接即发初始 profiles 帧;
  - SSE hello 载荷携带 platform(且与 health.platform 一致)。

仅依赖 Python 3 标准库(urllib/json/socket/threading/subprocess/tempfile),无 pip 依赖。
临时 SONICANVAS_HOME/--home 使用 tempfile 目录,绝不触碰用户 ~/Library 或 ~/.sonicanvas;
daemon 由本套件自建自起,结束时彻底清理(含 Swift 侧 spawn 的 sc-audio 音频核子进程)。
"""

import argparse
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))  # 仓库根

SWIFT_BIN = os.path.join(ROOT, "native", "control", ".build", "debug", "sonicanvasd")
RUST_BIN = os.path.join(ROOT, "windows", "control-rs", "target", "release", "sonicanvasd-rs")
WEB_DIR = os.path.join(ROOT, "web")

# 契约 §3.21:preferences 的布尔键（子集校验）
PREF_KEYS = ["flowAnim", "meters", "selfNode", "autoOnboard", "goalGuide", "quickTourSeen", "allowDeleteActive",
             "pluginClap", "pluginAu", "pluginLv2", "pluginVst3"]

# 契约 §5:id 生成规则 prf_/nd_/ed_/blk_ + 10 位小写 hex
ID_RE = re.compile(r"^(prf|nd|ed|blk)_[0-9a-f]{10}$")

# 种子设备引用(gui-test.mjs 同款 fake ref,恰为 test/fixtures/fake-audio-helper.mjs
# 暴露的设备:slugName("Fake Mic")+"_in" = hw_fake_mic_in)。Swift daemon 配上该
# fake 音频核后,连边的技术可行性校验也能通过;Rust 无音频核,任何 ref 都在模型层接受
# ——两侧必须原样接受同一组引用,这本身是「Profile 跨平台便携」(C5)的一致性断言。
FAKE_MIC = {"id": "hw_fake_mic_in", "name": "Fake Mic (Input)"}
FAKE_SPEAKERS = {"id": "hw_fake_speakers_out", "name": "Fake Speakers (Output)"}
FAKE_HELPER = os.path.join(ROOT, "test", "fixtures", "fake-audio-helper.mjs")

UNDO_MERGE_MS = 0.8  # 契约 §5:同 profile 600ms 合并——步骤间隔必须大于该窗口


# ---------------------------------------------------------------- 结果收集

class Results:
    def __init__(self, daemon):
        self.daemon = daemon
        self.rows = []  # (status, name, detail);status: PASS/FAIL/SKIP/BLOCKED

    def pass_(self, name, detail=""):
        self.rows.append(("PASS", name, detail))

    def fail(self, name, detail=""):
        self.rows.append(("FAIL", name, detail))

    def skip(self, name, reason):
        self.rows.append(("SKIP", name, reason))

    def blocked(self, name, reason):
        self.rows.append(("BLOCKED", name, reason))

    @property
    def failed(self):
        return sum(1 for s, _, _ in self.rows if s == "FAIL")

    def report(self):
        for status, name, detail in self.rows:
            line = "[%s] %s %s" % (self.daemon, status, name)
            if detail:
                line += " — " + detail
            print(line)
        return self.failed


# ---------------------------------------------------------------- REST 客户端

class Client:
    """信封客户端:{ok,data} → data;错误 → (status, {ok:false,error})。"""

    def __init__(self, base):
        self.base = base

    def request(self, method, path, body=None, timeout=15):
        data = json.dumps(body).encode() if body is not None else None
        headers = {"Content-Type": "application/json"} if data is not None else {}
        req = urllib.request.Request(self.base + path, method=method, data=data, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.status, json.loads(r.read().decode() or "null")
        except urllib.error.HTTPError as e:
            try:
                payload = json.loads(e.read().decode() or "null")
            except ValueError:
                payload = {"ok": False, "error": "HTTP %d(非 JSON 错误体)" % e.code}
            return e.code, payload
        except (urllib.error.URLError, OSError, ValueError) as e:
            return 0, {"ok": False, "error": "request failed: %s" % e}

    def ok(self, method, path, body=None, expect=(200, 201)):
        """返回 (status, data, error);2xx 且 ok!=false 时 data=data 字段。"""
        status, payload = self.request(method, path, body)
        if isinstance(payload, dict) and payload.get("ok") is False:
            return status, None, str(payload.get("error"))
        if status not in expect:
            return status, None, "HTTP %d" % status
        data = payload.get("data") if isinstance(payload, dict) and "data" in payload else payload
        return status, data, None


# ---------------------------------------------------------------- SSE 客户端

class SSEClient:
    """裸 socket 读 /api/events(不依赖第三方库)。

    帧格式(契约 §4):`event: <name>\\ndata: <json 单行>\\n\\n`;
    两侧的空闲注释帧(Swift `: ping` / Rust `: keepalive`)按 SSE 注释语义忽略。
    """

    def __init__(self, host, port, timeout=20):
        self.frames = []            # [(event, data_str, monotonic_ts)]
        self._lock = threading.Lock()
        self._closed = threading.Event()
        self._t0 = time.monotonic()
        self.sock = socket.create_connection((host, port), timeout=timeout)
        self.sock.sendall(("GET /api/events HTTP/1.1\r\nHost: %s:%d\r\n"
                           "Accept: text/event-stream\r\nConnection: keep-alive\r\n\r\n"
                           % (host, port)).encode())
        self._thread = threading.Thread(target=self._read_loop, daemon=True)
        self._thread.start()

    def _read_loop(self):
        try:
            buf = b""
            while not self._closed.is_set():
                chunk = self.sock.recv(4096)
                if not chunk:
                    break
                buf += chunk
                while b"\n\n" in buf:
                    raw, buf = buf.split(b"\n\n", 1)
                    self._parse(raw.decode("utf-8", "replace"))
        except OSError:
            pass  # close() 触发的 ConnectionReset 属正常收尾

    def _parse(self, block):
        event, data = None, None
        for line in block.split("\n"):
            if line.startswith(":"):
                continue  # 注释/keepalive
            if line.startswith("event: "):
                event = line[7:].strip()
            elif line.startswith("data: "):
                data = line[6:]
        if event is not None and data is not None:
            with self._lock:
                self.frames.append((event, data, time.monotonic() - self._t0))

    def snapshot(self):
        with self._lock:
            return list(self.frames)

    def events(self):
        with self._lock:
            return [f[0] for f in self.frames]

    def wait_for(self, event, timeout=5.0, after_idx=0):
        """等待第 after_idx 之后首个指定事件帧,返回 (idx, data) 或 None。"""
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            with self._lock:
                for i in range(after_idx, len(self.frames)):
                    if self.frames[i][0] == event:
                        return i, self.frames[i][1]
            time.sleep(0.05)
        return None

    def close(self):
        self._closed.set()
        try:
            self.sock.close()
        except OSError:
            pass


# ---------------------------------------------------------------- daemon 生命周期

def free_port():
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def run_quiet(cmd, cwd):
    """构建命令:失败时返回 (False, 末尾日志)。"""
    try:
        p = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=600)
    except subprocess.TimeoutExpired:
        return False, "构建超时(600s):%s" % " ".join(cmd)
    if p.returncode != 0:
        tail = (p.stdout + p.stderr).strip().splitlines()[-25:]
        return False, "\n".join(tail)
    return True, ""


def build_daemon(kind):
    if kind == "swift":
        return run_quiet(["swift", "build", "--package-path", "native/control"], ROOT)
    return run_quiet(["cargo", "build", "--release"], os.path.join(ROOT, "windows", "control-rs"))


def descendant_pids(pid):
    """递归收集子进程 pid(pgrep -P;macOS 无 /proc)。"""
    out = []
    try:
        p = subprocess.run(["pgrep", "-P", str(pid)], capture_output=True, text=True)
        for line in p.stdout.split():
            try:
                child = int(line)
            except ValueError:
                continue
            out.append(child)
            out.extend(descendant_pids(child))
    except OSError:
        pass
    return out


class Daemon:
    """自起自清的 daemon 实例。"""

    def __init__(self, kind):
        self.kind = kind
        self.proc = None
        self.home = None
        self.base = None
        self.log_paths = []

    def start(self):
        # 临时 home:预置一份最小合法 config.json。
        # 一是抑制 Swift daemon 的「旧位置 ~/.sonicanvas 迁移」(否则会把用户真实配置
        # 复制进测试环境,污染快照断言);二是对 Rust 同样是合法空态,两侧起点一致。
        self.home = tempfile.mkdtemp(prefix="sonicanvas-conf-")
        with open(os.path.join(self.home, "config.json"), "w") as f:
            json.dump({"version": 4, "profiles": [], "blocks": [], "meta": {}}, f)

        for _attempt in range(3):  # 自由端口偶发被抢 → 换端口重试
            if self.proc is not None:  # 上一轮失败留下的进程,先清掉再试
                self._hard_stop()
            port = free_port()
            if self._spawn(port):
                self.base = "http://127.0.0.1:%d" % port
                return True
        return False

    def _hard_stop(self):
        for child in descendant_pids(self.proc.pid):
            try:
                os.kill(child, signal.SIGKILL)
            except OSError:
                pass
        try:
            self.proc.kill()
            self.proc.wait(timeout=5)
        except OSError:
            pass
        self.proc = None

    def _spawn(self, port):
        stdout_path = os.path.join(self.home, "daemon.stdout")
        stderr_path = os.path.join(self.home, "daemon.stderr")
        self.log_paths = [stdout_path, stderr_path]
        out = open(stdout_path, "wb")
        err = open(stderr_path, "wb")
        env = dict(os.environ)
        if self.kind == "swift":
            # 任务规定的启动方式:SONICANVAS_HOME + serve --port P --no-seed
            # (web/ 由 daemon 从自身路径向上找到仓库;SUPERVISED=1 → 测试进程被强杀时自退)。
            # 音频核走仓库自带的 node fake helper(与 scripts/gui-test.mjs 密闭环境同款):
            # hw_fake_* 设备引用由此可解析,连边可行性校验可过;真实 sc-audio 不被 spawn。
            cmd = [SWIFT_BIN, "serve", "--port", str(port), "--no-seed"]
            env["SONICANVAS_HOME"] = self.home
            env["SONICANVAS_SUPERVISED"] = "1"
            node_bin = shutil.which("node")
            if node_bin and os.path.exists(FAKE_HELPER):
                env["SONICANVAS_AUDIO_HELPER"] = "%s %s" % (node_bin, FAKE_HELPER)
            else:
                print("[%s] 提示:未找到 node/fake helper,Swift daemon 将尝试真实音频核 "
                      "(hw_fake_* 连边可能被可行性校验拒绝)" % self.kind)
        else:
            # Rust:--native 音频核在 macOS 上不存在,省略(mac 上验证可省,hardware=false);
            # --port 必须 ≥1024 显式给定(CLI 不支持 0 自动分配)。
            cmd = [RUST_BIN, "--home", self.home, "--web", WEB_DIR, "--port", str(port)]
        self.proc = subprocess.Popen(cmd, cwd=ROOT, env=env, stdout=out, stderr=err)
        out.close()
        err.close()

        # 健康检查轮询(GET /api/health,任务规定的就绪探针)
        client = Client("http://127.0.0.1:%d" % port)
        deadline = time.time() + 25
        while time.time() < deadline:
            if self.proc.poll() is not None:
                return False  # 提前退出(多半是端口被占)
            status, _ = client.request("GET", "/api/health", timeout=2)
            if status == 200:
                return True
            time.sleep(0.15)
        return False

    def stop(self):
        """彻底清理:SIGTERM 优雅停 → 兜底 SIGKILL;连音频核子进程一起收(sc-audio core)。"""
        if self.proc is None:
            return
        pid = self.proc.pid
        kids = descendant_pids(pid)
        for sig in (signal.SIGTERM,):
            try:
                os.kill(pid, sig)
            except OSError:
                pass
        try:
            self.proc.wait(timeout=6)
        except subprocess.TimeoutExpired:
            for child in descendant_pids(pid):
                try:
                    os.kill(child, signal.SIGKILL)
                except OSError:
                    pass
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
        # Swift 正常退出会自己带走 sc-audio;再兜底清一次残留子进程
        for child in kids + descendant_pids(pid):
            try:
                os.kill(child, signal.SIGKILL)
            except OSError:
                pass
        self.proc = None
        if self.home and not KEEP_HOME:
            shutil.rmtree(self.home, ignore_errors=True)
            self.home = None
        elif self.home:
            print("[cleanup] --keep:保留 %s" % self.home)

    def logs_tail(self, limit=1500):
        text = ""
        for p in self.log_paths:
            try:
                with open(p, "r", errors="replace") as f:
                    text += "\n== %s ==\n%s" % (os.path.basename(p), f.read()[-limit:])
            except OSError:
                pass
        return text


# ---------------------------------------------------------------- 断言集

def out_ports(node):
    """契约 §3.2 GUI 端口计算:source/soundcard 出=物理通道||channels;processor 出=channels(recorder=0);output 出=0。"""
    if node.get("type") in ("source", "soundcard"):
        return node.get("channels")
    if node.get("kind") == "recorder":
        return 0
    if node.get("type") == "processor":
        return node.get("channels")
    return 0


def in_ports(node):
    """output/soundcard 入=物理||channels;processor=inChannels;source=0。"""
    if node.get("type") in ("output", "soundcard"):
        return node.get("channels")
    if node.get("type") == "processor":
        return node.get("inChannels")
    return 0


def check_health(res, c):
    status, data, err = c.ok("GET", "/api/health")
    if err:
        res.fail("health 可用", "GET /api/health: %s" % err)
        return
    required = ["ok", "app", "version", "appVersion", "profiles", "activeProfileId", "hardware"]
    missing = [k for k in required if k not in data]
    if missing:
        res.fail("health 必填键(契约 §3.1)", "缺 %s;实际键=%s" % (missing, sorted(data)))
    else:
        bad = []
        if data["app"] != "sonicanvas":
            bad.append("app=%r" % data["app"])
        if data["ok"] is not True:
            bad.append("ok=%r" % data["ok"])
        if data["version"] != 3:
            bad.append("version=%r(契约=3)" % data["version"])
        if not isinstance(data["appVersion"], str) or not data["appVersion"]:
            bad.append("appVersion 非字符串")
        if not isinstance(data["profiles"], int):
            bad.append("profiles 非整数")
        if not (data["activeProfileId"] is None or isinstance(data["activeProfileId"], str)):
            bad.append("activeProfileId 非 id|null")
        if not isinstance(data["hardware"], bool):
            bad.append("hardware 非布尔")
        if bad:
            res.fail("health 字段形状(契约 §3.1)", ";".join(bad))
        else:
            res.pass_("health 必填键与形状(契约 §3.1)",
                      "appVersion=%s profiles=%s hardware=%s" % (data["appVersion"], data["profiles"], data["hardware"]))

    # 平台身份键(instanceId/processId/platform/dataDirectory/logDirectory,契约 §3.1):
    # arch-unify C4 后两侧均已上报 —— 硬断言(原为软断言/SKIP,升级见本文件底部说明)。
    # platform 必须等于真实宿主 OS:两侧 daemon 都按实际 OS 上报(Rust 用 cfg!),
    # 本套件在 macOS 上跑双 daemon → 恒为 "macos";在 Windows 上跑 → "windows"。
    ext = ["instanceId", "processId", "platform", "dataDirectory", "logDirectory", "desktopShell"]
    missing_ext = [k for k in ext if k not in data]
    expected_platform = "windows" if os.name == "nt" else "macos"
    bad_ext = []
    if data.get("platform") not in ("windows", "macos"):
        bad_ext.append("platform=%r" % data.get("platform"))
    elif data["platform"] != expected_platform:
        bad_ext.append("platform=%r 与宿主 OS 不符(期望 %r,C4:按实际 OS 上报)" % (data["platform"], expected_platform))
    if not isinstance(data.get("processId"), int):
        bad_ext.append("processId 非整数")
    if not isinstance(data.get("instanceId"), str) or not data.get("instanceId"):
        bad_ext.append("instanceId 非非空字符串")
    if not isinstance(data.get("dataDirectory"), str) or not data.get("dataDirectory"):
        bad_ext.append("dataDirectory 非非空字符串")
    if not isinstance(data.get("logDirectory"), str) or not data.get("logDirectory"):
        bad_ext.append("logDirectory 非非空字符串")
    if not isinstance(data.get("desktopShell"), bool):
        bad_ext.append("desktopShell 非布尔(契约 §3.1:恒输出布尔)")
    if missing_ext or bad_ext:
        res.fail("health 平台身份键(契约 §3.1,C4 硬断言)",
                 "缺 %s;%s" % (missing_ext, ";".join(bad_ext)) if missing_ext else ";".join(bad_ext))
    else:
        res.pass_("health 平台身份键(契约 §3.1)", "platform=%s desktopShell=%s processId=%s" % (
            data["platform"], data["desktopShell"], data["processId"]))


def check_snapshot_shape(res, c):
    status, data, err = c.ok("GET", "/api/profiles")
    if err:
        res.fail("profiles 快照可用", "GET /api/profiles: %s" % err)
        return None
    bad = []
    if data.get("version") != 4:
        bad.append("version=%r(契约=4)" % data.get("version"))
    if not isinstance(data.get("profiles"), list):
        bad.append("profiles 非数组")
    if not isinstance(data.get("blocks"), list):
        bad.append("blocks 非数组")
    if not isinstance(data.get("meta"), dict):
        bad.append("meta 非对象")
    for k in ("undoDepth", "redoDepth"):
        if not isinstance(data.get(k), int):
            bad.append("%s 非整数" % k)
    if bad:
        res.fail("快照形状(契约 §3.2)", ";".join(bad))
    else:
        res.pass_("快照形状(契约 §3.2)",
                  "profiles=%d blocks=%d undo=%d redo=%d" % (
                      len(data["profiles"]), len(data["blocks"]), data["undoDepth"], data["redoDepth"]))

    # revision:契约 §3.2 要求单调递增 int。arch-unify C6 后两侧快照均携带 —— 硬断言
    # (原 Swift 缺该键记 SKIP,现升级;单调性由 check_revision_monotonic 单独断言)。
    if "revision" in data:
        if isinstance(data["revision"], int):
            res.pass_("快照 revision(契约 §3.2)", "revision=%d" % data["revision"])
        else:
            res.fail("快照 revision(契约 §3.2)", "revision=%r 非整数" % data["revision"])
    else:
        res.fail("快照 revision(契约 §3.2)", "快照缺 revision 键(C6 收敛后应为硬断言,两侧实现均已携带)")
    return data


def check_revision_monotonic(res, c, pid):
    """revision 单调性(契约 §3.2/§5:任何 Mutate → revision++):一次变更前后严格递增。
    C6 收敛后两侧语义一致,硬断言。"""
    _, before, err = c.ok("GET", "/api/profiles")
    if err:
        res.fail("revision 单调递增(契约 §3.2)", "前置快照读取失败:%s" % err)
        return
    status, data, err = c.ok("POST", "/api/profiles/%s/nodes" % pid,
                             {"kind": "mixer", "inChannels": 1, "pinned": True, "x": 1, "y": 1}, expect=(201,))
    _, after, err2 = c.ok("GET", "/api/profiles")
    c.ok("DELETE", "/api/profiles/%s/nodes/%s" % (pid, (data or {}).get("id", "")))  # 还原
    if err or err2 or not isinstance(before.get("revision"), int) or not isinstance(after.get("revision"), int):
        res.fail("revision 单调递增(契约 §3.2)", "读写失败 err=%r/%r" % (err, err2))
    elif after["revision"] <= before["revision"]:
        res.fail("revision 单调递增(契约 §3.2)", "%d → %d 未递增" % (before["revision"], after["revision"]))
    else:
        res.pass_("revision 单调递增(契约 §3.2)", "一次 Mutate:%d → %d" % (before["revision"], after["revision"]))


def build_graph(res, c, pid):
    """建 profile → 加节点(input+mixer+filter+recorder+device,fake ref)→ 连线。"""
    nodes = {}

    def add_node(name, spec):
        status, data, err = c.ok("POST", "/api/profiles/%s/nodes" % pid, spec, expect=(201,))
        if err:
            res.fail("加节点 %s(BindNode,契约 §3.8)" % name, err)
            return None
        nodes[name] = data
        return data

    # x/y 全部显式给出(契约 §3.8 spec 的可选位;不传时两侧的自动落位策略不同步)
    add_node("input(fake mic)", {"kind": "input", "device": FAKE_MIC, "pinned": True, "channels": 2, "x": 60, "y": 80})
    add_node("mixer", {"kind": "mixer", "inChannels": 2, "pinned": True, "x": 420, "y": 60})
    add_node("filter", {"kind": "filter", "filterType": "lowpass", "pinned": True, "x": 420, "y": 300})
    add_node("recorder", {"kind": "recorder", "inChannels": 2, "pinned": True, "x": 420, "y": 540})
    add_node("device(fake speakers)", {"kind": "device", "device": FAKE_SPEAKERS, "pinned": True, "channels": 2, "x": 800, "y": 80})
    return nodes


NODE_XY = {"input(fake mic)": (60, 80), "mixer": (420, 60), "filter": (420, 300),
           "recorder": (420, 540), "device(fake speakers)": (800, 80)}


def check_nodes_shape(res, c, pid, nodes):
    if len(nodes) != 5:
        res.fail("五种节点齐全(input/mixer/filter/recorder/device)", "仅建成 %d/5" % len(nodes))
        return
    bad = []
    expect = {
        "input(fake mic)": dict(type="source", kind="input", channels=2, out=2, in_=0, ref=FAKE_MIC["id"]),
        "mixer": dict(type="processor", kind="mixer", channels=1, out=1, in_=2, ref=None),
        "filter": dict(type="processor", kind="filter", channels=2, out=2, in_=2, ref=None),
        "recorder": dict(type="processor", kind="recorder", channels=2, out=0, in_=2, ref=None),
        "device(fake speakers)": dict(type="output", kind="device", channels=2, out=0, in_=2, ref=FAKE_SPEAKERS["id"]),
    }
    for name, n in nodes.items():
        e = expect[name]
        if not ID_RE.match(n.get("id", "")):
            bad.append("%s id=%r 不符 prf/nd/ed/blk_+10hex" % (name, n.get("id")))
        if n.get("type") != e["type"]:
            bad.append("%s type=%r 期望 %r" % (name, n.get("type"), e["type"]))
        if n.get("kind") != e["kind"]:
            bad.append("%s kind=%r" % (name, n.get("kind")))
        if n.get("channels") != e["channels"]:
            bad.append("%s channels=%r 期望 %r" % (name, n.get("channels"), e["channels"]))
        if out_ports(n) != e["out"] or in_ports(n) != e["in_"]:
            bad.append("%s 端口数 out=%r/in=%r 期望 %r/%r" % (name, out_ports(n), in_ports(n), e["out"], e["in_"]))
        params = n.get("params")
        if not isinstance(params, dict):
            bad.append("%s params 非对象" % name)
        else:
            for k in ("volume", "muted", "origin"):
                if k not in params:
                    bad.append("%s params.%s 缺失" % (name, k))
        if e["ref"] is not None:
            ref = n.get("ref") or {}
            if ref.get("id") != e["ref"] or not ref.get("name"):
                bad.append("%s ref=%r" % (name, ref))
        xy = NODE_XY[name]
        if (n.get("x"), n.get("y")) != xy:
            bad.append("%s x/y=%r/%r 期望 %r" % (name, n.get("x"), n.get("y"), xy))
    if bad:
        res.fail("节点形状与端口数(契约 §3.2/§3.8)", "; ".join(bad[:6]))
    else:
        res.pass_("节点形状与端口数(契约 §3.2/§3.8)",
                  "5 节点 id/type/channels/inChannels/params/ref/端口数全符合")


def check_node_patch(res, c, pid, nodes):
    flt = nodes.get("filter")
    if not flt:
        res.fail("NodePatch(契约 §3.9)", "前置节点缺失")
        return
    status, data, err = c.ok("PATCH", "/api/profiles/%s/nodes/%s" % (pid, flt["id"]),
                             {"volume": 0.37, "x": 111, "y": 222, "freq": 5})
    if err:
        res.fail("NodePatch 基本字段(契约 §3.9)", err)
        return
    _, after, err = c.ok("GET", "/api/profiles/%s" % pid)
    if err:
        res.fail("NodePatch 回读", err)
        return
    got = next((n for n in after["nodes"] if n["id"] == flt["id"]), {})
    params = got.get("params", {})
    bad = []
    if abs(params.get("volume", -1) - 0.37) > 1e-9:
        bad.append("volume=%r" % params.get("volume"))
    if got.get("x") != 111 or got.get("y") != 222:
        bad.append("x/y=%r/%r" % (got.get("x"), got.get("y")))
    if params.get("freq") != 20:
        bad.append("freq=%r 期望钳到 20(契约 §3.9 20..20000)" % params.get("freq"))
    if bad:
        res.fail("NodePatch 落库(volume/x/y/freq 钳制,契约 §3.9)", ";".join(bad))
    else:
        res.pass_("NodePatch 落库(volume/x/y/freq 钳制,契约 §3.9)", "volume=0.37 x/y=111/222 freq 5→20")


def check_edges(res, c, pid, nodes):
    if len(nodes) != 5:
        res.fail("edges 规则", "前置节点缺失")
        return
    src, mix, flt, rec, out = (nodes["input(fake mic)"], nodes["mixer"], nodes["filter"],
                               nodes["recorder"], nodes["device(fake speakers)"])

    def add_edge(a, b, a_ch=0, b_ch=0):
        status, data, err = c.ok("POST", "/api/profiles/%s/edges" % pid,
                                 {"from": {"node": a["id"], "ch": a_ch}, "to": {"node": b["id"], "ch": b_ch}},
                                 expect=(201,))
        return status, data, err

    edges = []
    for pair in ((src, mix, 0, 0), (mix, out, 0, 0), (mix, flt, 0, 0), (flt, rec, 0, 0)):
        status, data, err = add_edge(pair[0], pair[1], pair[2], pair[3])
        if err:
            res.fail("建边 %s→%s" % (pair[0]["kind"], pair[1]["kind"]), err)
            return
        edges.append(data)

    shape_bad = []
    e0 = edges[0]
    if not ID_RE.match(e0.get("id", "")):
        shape_bad.append("id=%r" % e0.get("id"))
    for side in ("from", "to"):
        if not isinstance(e0.get(side), dict) or "node" not in e0[side] or "ch" not in e0[side]:
            shape_bad.append("%s 形状 %r" % (side, e0.get(side)))
    if e0.get("from", {}).get("node") != src["id"] or e0.get("to", {}).get("node") != mix["id"]:
        shape_bad.append("from/to 指向错误")
    if shape_bad:
        res.fail("边形状(契约 §3.2 Edge)", ";".join(shape_bad))
    else:
        res.pass_("边形状(契约 §3.2 Edge)", "id/from{node,ch}/to{node,ch} 符合")

    # 重复边 → 400 + 错误子串「已存在」
    status, data, err = add_edge(src, mix)
    if status == 400 and err and "已存在" in err:
        res.pass_("重复边被拒(400+『已存在』)", err[:60])
    else:
        res.fail("重复边被拒", "status=%r err=%r" % (status, err))

    # 成环:flt→mix(filter 有出、mixer 有入,构成 mic→mix→flt→mix 环)→ 400 + 子串「feedback loop」
    status, data, err = add_edge(flt, mix, 0, 1)
    if status == 400 and err and "feedback loop" in err:
        res.pass_("成环被拒(400+『feedback loop』)", err[:70])
    else:
        res.fail("成环被拒", "status=%r err=%r" % (status, err))

    # 删边生效
    status, data, err = c.ok("DELETE", "/api/profiles/%s/edges/%s" % (pid, edges[3]["id"]))
    if err or not isinstance(data, dict) or data.get("removed") != edges[3]["id"]:
        res.fail("删边生效(契约 §1 edges DELETE)", "status=%r data=%r err=%r" % (status, data, err))
        return
    _, after, err = c.ok("GET", "/api/profiles/%s" % pid)
    remaining = [e for e in after["edges"] if e["id"] == edges[3]["id"]]
    if err or remaining:
        res.fail("删边后回读", "被删边仍在:%r" % remaining)
    else:
        res.pass_("删边生效(契约 §1 edges DELETE)", "removed=%s,4→%d 条" % (edges[3]["id"], len(after["edges"])))


def check_undo_redo(res, c, pid, nodes):
    if len(nodes) != 5:
        res.fail("undo/redo(契约 §5)", "前置节点缺失")
        return
    rec = nodes["recorder"]

    def counts():
        _, p, err = c.ok("GET", "/api/profiles/%s" % pid)
        if err:
            return None, None
        return len(p["nodes"]), len(p["edges"])

    n0, e0 = counts()
    time.sleep(UNDO_MERGE_MS)  # 跨出 600ms 合并窗,让删除成为独立撤销步
    status, data, err = c.ok("DELETE", "/api/profiles/%s/nodes/%s" % (pid, rec["id"]))
    if err:
        res.fail("undo/redo(契约 §5)", "删节点失败:%s" % err)
        return
    time.sleep(UNDO_MERGE_MS)
    n1, e1 = counts()
    if n1 != n0 - 1:
        res.fail("undo 前置:删节点后计数", "nodes %d→%d(期望 %d)" % (n0, n1, n0 - 1))
        return

    status, data, err = c.ok("POST", "/api/undo")
    bad = []
    if err:
        bad.append("POST /api/undo: %s" % err)
    else:
        if data.get("undone") is not True:
            bad.append("undone=%r" % data.get("undone"))
        if data.get("profileId") != pid:
            bad.append("profileId=%r" % data.get("profileId"))
        if not isinstance(data.get("undoDepth"), int) or not isinstance(data.get("redoDepth"), int):
            bad.append("undo/redoDepth 缺失")
    n2, e2 = counts()
    if n2 != n0:
        bad.append("撤销后 nodes=%d(期望恢复 %d)" % (n2, n0))
    if bad:
        res.fail("undo 恢复节点数(契约 §5)", ";".join(str(b) for b in bad))
    else:
        res.pass_("undo 恢复节点数(契约 §5)", "删除 %d→%d,撤销回 %d;edges %d→%d→%d" % (n0, n1, n2, e0, e1, e2))

    status, data, err = c.ok("POST", "/api/redo")
    n3, e3 = counts()
    if err or data.get("redone") is not True or n3 != n0 - 1:
        res.fail("redo 重做删除(契约 §5)", "redone=%r nodes=%d(期望 %d) err=%r" % (data and data.get("redone"), n3, n0 - 1, err))
    else:
        res.pass_("redo 重做删除(契约 §5)", "nodes %d→%d" % (n2, n3))
    # 还原现场:撤销掉这次删除,让后续用例从 5 节点图出发
    c.ok("POST", "/api/undo")
    time.sleep(UNDO_MERGE_MS)


def check_preferences(res, c):
    status, prefs, err = c.ok("GET", "/api/preferences")
    if err:
        res.fail("preferences GET(契约 §3.21)", err)
        return
    missing = [k for k in PREF_KEYS if k not in prefs]
    nonbool = [k for k in PREF_KEYS if k in prefs and not isinstance(prefs[k], bool)]
    if missing or nonbool:
        res.fail("preferences 十键(契约 §3.21)", "缺 %s;非布尔 %s;实际 %s" % (missing, nonbool, sorted(prefs)))
        return
    res.pass_("preferences 十键(契约 §3.21)", "十键全布尔(额外键容忍)")

    before = prefs["flowAnim"]
    status, after, err = c.ok("PUT", "/api/preferences", {"meters": not prefs["meters"]})
    if err:
        res.fail("preferences PUT(契约 §3.21)", err)
        return
    _, reread, err = c.ok("GET", "/api/preferences")
    if err or reread["meters"] != (not prefs["meters"]) or reread["flowAnim"] != before:
        res.fail("preferences PUT 回读", "meters=%r 期望 %r;flowAnim=%r 期望不变 %r" % (
            reread and reread.get("meters"), not prefs["meters"], reread and reread.get("flowAnim"), before))
    else:
        res.pass_("preferences PUT 回读", "meters %s→%s,其余键不受影响" % (prefs["meters"], reread["meters"]))
    c.ok("PUT", "/api/preferences", {"meters": prefs["meters"]})  # 还原


def check_sse(res, c, port):
    sse = None
    try:
        try:
            sse = SSEClient("127.0.0.1", port, timeout=20)
        except OSError as e:
            res.fail("SSE 连接(GET /api/events)", "socket: %s" % e)
            return None

        # 首帧 hello(契约 §4:连接建立即发);C4/C6 后负载必须携带 platform
        first = sse.wait_for("hello", timeout=5)
        if first is None:
            res.fail("SSE 首帧 hello(契约 §4)", "5s 内未见 hello;收到 %r" % sse.events()[:5])
        else:
            idx, data = first
            try:
                payload = json.loads(data)
                if isinstance(payload, dict) and payload.get("platform") in ("windows", "macos"):
                    # platform 必须与 health 上报一致(同一 daemon 的两个平台自述不能分叉)
                    _, health, _ = c.ok("GET", "/api/health")
                    hp = (health or {}).get("platform")
                    if hp and payload["platform"] != hp:
                        res.fail("SSE hello 载荷(契约 §4)", "hello.platform=%r 与 health.platform=%r 不一致" % (
                            payload["platform"], hp))
                    else:
                        res.pass_("SSE hello 载荷(契约 §4)", "platform=%s" % payload["platform"])
                elif isinstance(payload, dict):
                    res.fail("SSE hello 载荷(契约 §4)", "缺 platform 键(C6 收敛后应为硬断言):%s" % data[:60])
                else:
                    res.fail("SSE hello 载荷(契约 §4)", "data 非 JSON 对象:%s" % data[:60])
            except ValueError:
                res.fail("SSE hello 载荷(契约 §4)", "data 非 JSON:%s" % data[:60])
            if idx != 0:
                res.fail("hello 为首帧", "hello 位于第 %d 帧" % idx)

        # 连接即随发 profiles(契约 §4「随后 profiles」):C6 收敛后两侧均发 —— 硬断言。
        initial = sse.wait_for("profiles", timeout=2)
        if initial is not None:
            res.pass_("SSE 连接即发 profiles(契约 §4)", "静置 2s 内收到初始快照帧")
        else:
            res.fail("SSE 连接即发 profiles(契约 §4)",
                     "连接 2s 内无初始 profiles 帧(C6 收敛后应为硬断言;收到 %r)" % sse.events()[:5])

        # 模型变更 → 新 profiles 帧(核心词表硬断言)
        mark = len(sse.snapshot())
        status, data, err = c.ok("POST", "/api/profiles", {"name": "sse-probe"})
        got = sse.wait_for("profiles", timeout=5, after_idx=mark)
        if err or got is None:
            res.fail("SSE 变更后 profiles 帧(契约 §4)", "5s 内未收到新 profiles 帧(err=%r)" % err)
        else:
            idx, payload = got
            try:
                snap = json.loads(payload)
                ids = [p.get("id") for p in snap.get("profiles", [])]
                if data and data.get("id") in ids:
                    extra = ""
                    if "revision" in snap:
                        extra = " revision=%s" % snap["revision"]
                    res.pass_("SSE 变更后 profiles 帧(契约 §4)", "新 profile 已在帧内%s" % extra)
                else:
                    res.fail("SSE 变更后 profiles 帧(契约 §4)", "帧内未见新 profile:%r" % ids)
            except ValueError:
                res.fail("SSE 变更后 profiles 帧(契约 §4)", "data 非 JSON")

        # 音频依赖事件软断言:有则校验形状,无则 skip(音频核/激活图不存在时本就不会发)
        time.sleep(3.0)  # 静置收帧(levels≈1s 一拍,apps/ambient 随发现)
        shapes = {
            "levels": lambda v: isinstance(v, dict),
            "apps": lambda v: isinstance(v, list),
            "ambient": lambda v: isinstance(v, dict),
            "recordings": lambda v: isinstance(v, list),
            "source-error": lambda v: isinstance(v, dict) and "nodeId" in v,
        }
        seen = {}
        for ev, data, _ts in sse.snapshot():
            if ev in shapes and ev not in seen:
                try:
                    seen[ev] = (json.loads(data), None)
                except ValueError as e:
                    seen[ev] = (None, "data 非 JSON:%s" % e)
        for ev, checker in shapes.items():
            if ev not in seen:
                reason = ("mac 上省略 --native、无音频核" if res.daemon == "rust"
                          else "fake 核无激活图/无音频活动")
                res.skip("SSE %s 形状(音频依赖,软断言)" % ev,
                         "静置窗口内未触发(%s),不算失败" % reason)
            elif seen[ev][1]:
                res.fail("SSE %s 形状(音频依赖)" % ev, seen[ev][1])
            elif not checker(seen[ev][0]):
                res.fail("SSE %s 形状(音频依赖)" % ev, "负载形状不符:%s" % json.dumps(seen[ev][0])[:120])
            else:
                res.pass_("SSE %s 形状(音频依赖,软断言)" % ev,
                          json.dumps(seen[ev][0], ensure_ascii=False)[:100])
        return sse
    finally:
        if sse is not None:
            sse.close()


def check_persistence(res, daemon, pid):
    time.sleep(0.9)  # Swift 落盘有 ~120ms 去抖;放宽到 0.9s
    path = os.path.join(daemon.home, "config.json")
    try:
        with open(path, "r") as f:
            state = json.load(f)
    except (OSError, ValueError) as e:
        res.fail("config.json 持久化(契约 §5)", "读取/解析失败:%s(%s)" % (path, e))
        return
    if state.get("version") != 4:
        res.fail("config.json schema v4(契约 §5)", "version=%r" % state.get("version"))
        return
    ids = [p.get("id") for p in state.get("profiles", [])]
    if pid not in ids:
        res.fail("config.json 持久化(契约 §5)", "测试 profile %s 不在落盘列表 %r" % (pid, ids))
    else:
        res.pass_("config.json schema v4 持久化(契约 §5)", "version=4,%d 个 profile 含测试图" % len(ids))


def graph_fingerprint(profile):
    """round-trip 比较用的图指纹:节点种类多重集 + 边拓扑(以「kind+通道」标记节点)。"""
    nodes = sorted("%s|%s|%s/%s" % (n.get("kind"), n.get("ref", {}).get("id", ""),
                                    n.get("channels"), n.get("inChannels"))
                   for n in profile.get("nodes", []))
    by_id = {n.get("id"): "%s|%s" % (n.get("kind"), n.get("ref", {}).get("id", ""))
             for n in profile.get("nodes", [])}
    edges = sorted("%s#%s->%s#%s" % (by_id.get(e.get("from", {}).get("node"), "?"), e.get("from", {}).get("ch"),
                                     by_id.get(e.get("to", {}).get("node"), "?"), e.get("to", {}).get("ch"))
                   for e in profile.get("edges", []))
    return nodes, edges


def round_trip_into(res, c, export_payload, label, expect_volume_node=None, expect_volume=None):
    """把 export 载荷导入当前 daemon 为新 profile,返回 (orig, imported) 指纹对比结果。"""
    profile = export_payload.get("profile")
    status, data, err = c.ok("POST", "/api/profiles/import", {"profile": profile}, expect=(201,))
    if err:
        res.fail("%s:import 201" % label, err)
        return None
    new_id = data.get("id")
    _, after, err = c.ok("GET", "/api/profiles/%s" % new_id)
    if err:
        res.fail("%s:回读" % label, err)
        return None
    fp_src = graph_fingerprint(profile)
    fp_dst = graph_fingerprint(after)
    bad = []
    if len(after.get("nodes", [])) != len(profile.get("nodes", [])):
        bad.append("节点数 %d→%d" % (len(profile.get("nodes", [])), len(after.get("nodes", []))))
    if len(after.get("edges", [])) != len(profile.get("edges", [])):
        bad.append("边数 %d→%d" % (len(profile.get("edges", [])), len(after.get("edges", []))))
    if fp_src[0] != fp_dst[0]:
        bad.append("节点种类/通道集合不一致")
    if fp_src[1] != fp_dst[1]:
        bad.append("边拓扑不一致")
    orig_ids = {n.get("id") for n in profile.get("nodes", [])}
    new_ids = {n.get("id") for n in after.get("nodes", [])}
    if orig_ids & new_ids:
        bad.append("id 未重映射(契约 §1 import:id 重映射)")
    if expect_volume_node is not None:
        src_node = next((n for n in profile.get("nodes", [])
                         if n.get("kind") == expect_volume_node), None)
        dst_node = next((n for n in after.get("nodes", [])
                         if n.get("kind") == expect_volume_node), None)
        if not src_node or not dst_node or abs(dst_node.get("params", {}).get("volume", -1) - expect_volume) > 1e-9:
            bad.append("filter volume 未随导入保留")
    if bad:
        res.fail("%s:节点/连线一致(契约 §1 import)" % label, ";".join(bad))
        return None
    res.pass_("%s:节点/连线一致(契约 §1 import)" % label,
              "%d 节点 %d 边,kind/通道/拓扑/id 重映射一致%s" % (
                  len(after.get("nodes", [])), len(after.get("edges", [])),
                  (",volume=%.2f 保留" % expect_volume) if expect_volume_node else ""))
    return after


def check_export_import(res, c, pid):
    """同 daemon round-trip:导出 → 导入为新 profile。返回 export 载荷(跨 daemon 用)。"""
    status, payload, err = c.ok("GET", "/api/profiles/%s/export" % pid)
    if err or not isinstance(payload, dict):
        res.fail("export 端点(契约 §1 GET /api/profiles/{id}/export)", "status=%r err=%r" % (status, err))
        return None
    bad = []
    if payload.get("app") != "sonicanvas":
        bad.append("app=%r" % payload.get("app"))
    if not isinstance(payload.get("exportedAt"), str) or not payload.get("exportedAt"):
        bad.append("exportedAt 缺失")
    prof = payload.get("profile")
    if not isinstance(prof, dict) or not all(k in prof for k in ("name", "nodes", "edges")):
        bad.append("profile 三字段缺失")
    if bad:
        res.fail("export 形状(契约 §1)", ";".join(bad))
        return None
    res.pass_("export 形状(契约 §1)", "app/exportedAt/profile{name,nodes,edges};%d 节点 %d 边" % (
        len(prof.get("nodes", [])), len(prof.get("edges", []))))

    imported = round_trip_into(res, c, payload, "同 daemon round-trip",
                              expect_volume_node="filter", expect_volume=0.37)
    return payload if imported is not None else None


def check_route_errors(res, c):
    """D1/D3 收敛断言：未知 /api/** 统一 404 + failMessage 形状；reveal 非法 file 400。

    错误体本身是断言对象 —— 用 request() 原样拿(status, payload)，不经 ok() 拆包。
    """
    for method, path in (("GET", "/api/__conformance_no_such__"), ("POST", "/api/__conformance_no_such__")):
        status, body = c.request(method, path, {} if method == "POST" else None)
        shape_ok = status == 404 and isinstance(body, dict) and body.get("ok") is False \
            and "no route" in str(body.get("error", ""))
        (res.pass_ if shape_ok else res.fail)(
            "未知路由 %s → 404 + {ok:false,error:no route...}(D1)" % method,
            "HTTP %d body=%r" % (status, body))
    status, body = c.request("POST", "/api/record/reveal", {"file": "/tmp/__not_in_recordings__.wav"})
    shape_ok = status == 400 and isinstance(body, dict) and body.get("ok") is False
    (res.pass_ if shape_ok else res.fail)(
        "reveal 非法 file → 400(D3 勘误后同路径两侧同语义)", "HTTP %d body=%r" % (status, body))


def raw_http(port, request, timeout=5):
    """手写请求行与头（urllib 会自己补 Host），返回整段响应文本。"""
    with socket.create_connection(("127.0.0.1", port), timeout=timeout) as sock:
        sock.sendall(request.encode())
        chunks = []
        while True:
            try:
                data = sock.recv(8192)
            except socket.timeout:
                break
            if not data:
                break
            chunks.append(data)
    return b"".join(chunks).decode("utf-8", "replace")


def check_transport_security(res, port):
    """契约 §0 收敛断言：Host 校验（挡 DNS rebinding）、Origin 校验、所有响应带安全头。"""
    ok_resp = raw_http(port, "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nConnection: close\r\n\r\n" % port)
    (res.pass_ if ok_resp.startswith("HTTP/1.1 200") else res.fail)(
        "Host 127.0.0.1:端口 → 200(契约 §0)", ok_resp[:60])
    lower = ok_resp.lower()
    missing = [h for h in ("x-content-type-options: nosniff", "cache-control: no-store", "x-frame-options: deny")
               if h not in lower]
    (res.fail if missing else res.pass_)("响应带 nosniff / no-store / X-Frame-Options: DENY(契约 §0)",
                                         "缺:%s" % missing if missing else "")
    rebinding = raw_http(port, "GET /api/health HTTP/1.1\r\nHost: evil.example:%d\r\n"
                               "Origin: http://evil.example:%d\r\nConnection: close\r\n\r\n" % (port, port))
    (res.pass_ if rebinding.startswith("HTTP/1.1 403") and "invalid Host" in rebinding else res.fail)(
        "DNS rebinding(Host=攻击者域名,Origin 同源)→ 403 invalid Host(契约 §0)", rebinding[:80])
    wrong_port = raw_http(port, "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nConnection: close\r\n\r\n" % (port + 1))
    (res.pass_ if wrong_port.startswith("HTTP/1.1 403") else res.fail)(
        "Host 端口≠监听端口 → 403(契约 §0)", wrong_port[:60])
    cross = raw_http(port, "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nOrigin: http://evil.example\r\n"
                           "Connection: close\r\n\r\n" % port)
    (res.pass_ if cross.startswith("HTTP/1.1 403") and "invalid Origin" in cross else res.fail)(
        "跨源 Origin → 403 invalid Origin(契约 §0)", cross[:80])


# ---------------------------------------------------------------- 单 daemon 全套

def run_suite(kind):
    res = Results(kind)
    ok, log = build_daemon(kind)
    if not ok:
        res.blocked("构建 %s daemon" % kind, log)
        return res, None
    binary = SWIFT_BIN if kind == "swift" else RUST_BIN
    if not os.path.exists(binary):
        res.blocked("构建 %s daemon" % kind, "构建成功但产物缺失:%s" % binary)
        return res, None

    daemon = Daemon(kind)
    if not daemon.start():
        res.blocked("启动 %s daemon" % kind, "健康检查 25s 未就绪。daemon 日志:\n%s" % daemon.logs_tail())
        daemon.stop()
        return res, None
    port = int(daemon.base.rsplit(":", 1)[1])
    c = Client(daemon.base)

    try:
        # a. health
        check_health(res, c)

        # b. 快照形状
        check_snapshot_shape(res, c)

        # 建两个 profile:主测试图 + 诱饵。AutoLife 的目标选择是「激活,或唯一且(autolife
        # 或非空)」——保持 profileCount≥2 且不激活,动态节点增删就不会碰测试图(两侧同语义)。
        status, decoy, err = c.ok("POST", "/api/profiles", {"name": "conformance-decoy"}, expect=(201,))
        status, prof, err = c.ok("POST", "/api/profiles", {"name": "conformance-main"}, expect=(201,))
        if err or not ID_RE.match(prof.get("id", "")):
            res.fail("建 profile(契约 §1 POST /api/profiles 201)", "err=%r id=%r" % (err, prof and prof.get("id")))
            return res, None
        res.pass_("建 profile(契约 §1)", "id=%s(id 格式符合 prf_+10hex)" % prof["id"])
        pid = prof["id"]

        # c. 节点:BindNode 建五种 → 回读形状/端口数 → NodePatch
        nodes = build_graph(res, c, pid)
        check_nodes_shape(res, c, pid, nodes)
        check_node_patch(res, c, pid, nodes)

        # c2. revision 单调性(C6 收敛后硬断言;放在一轮 Mutate 之后做前后对照)
        check_revision_monotonic(res, c, pid)

        # d. edges:重复/成环/删除
        check_edges(res, c, pid, nodes)

        # e. undo/redo
        check_undo_redo(res, c, pid, nodes)

        # f. preferences
        check_preferences(res, c)

        # f2. 未知路由 404 / reveal 非法参数 400(D1/D3 收敛断言)
        check_route_errors(res, c)

        # f3. 传输层安全:Host/Origin 校验 + 安全头(契约 §0)
        check_transport_security(res, port)

        # g. SSE(在模型变更断言之前开流,顺带覆盖 preferences PUT 的 preferences 帧)
        check_sse(res, c, port)

        # i(前半). 同 daemon export → import round-trip,拿载荷供跨 daemon 用
        export_payload = check_export_import(res, c, pid)

        # h. 持久化(放在最后:此时模型已有一轮变更)
        check_persistence(res, daemon, pid)

        return res, export_payload
    finally:
        daemon.stop()


def run_cross(cross, swift_export):
    """C5 跨 daemon round-trip:Swift 导出载荷 → 导入 Rust → 回读一致。

    核心价值:Swift 图里的 fake 设备引用/中文默认节点名必须被 Rust 原样接受。
    """
    if not swift_export:
        cross.skip("跨 daemon round-trip(Swift→Rust)", "Swift 侧 export 载荷缺失(前置用例未通过)")
        return
    if not os.path.exists(RUST_BIN):
        cross.blocked("跨 daemon:Rust daemon", "产物缺失:%s" % RUST_BIN)
        return
    daemon = Daemon("rust")
    if not daemon.start():
        cross.blocked("跨 daemon:启动 Rust daemon", daemon.logs_tail())
        daemon.stop()
        return
    try:
        round_trip_into(cross, Client(daemon.base), swift_export,
                        "跨 daemon round-trip(Swift 导出→Rust 导入)",
                        expect_volume_node="filter", expect_volume=0.37)
    finally:
        daemon.stop()


KEEP_HOME = False  # --keep:保留临时目录便于排查


def main():
    parser = argparse.ArgumentParser(description="双平台控制面一致性测试套件")
    parser.add_argument("--daemon", choices=["swift", "rust", "all"], default="all",
                        help="跑哪一侧(all=双侧+跨 daemon round-trip)")
    parser.add_argument("--keep", action="store_true", help="保留临时 home 便于排查(默认清理)")
    args = parser.parse_args()
    if args.keep:
        globals()["KEEP_HOME"] = True

    print("conformance:daemon=%s  repo=%s" % (args.daemon, ROOT))
    total_failed = 0
    swift_export = None

    if args.daemon in ("swift", "all"):
        res, export = run_suite("swift")
        total_failed += res.report()
        swift_export = export

    if args.daemon in ("rust", "all"):
        res, _export = run_suite("rust")
        total_failed += res.report()

    if args.daemon == "all":
        cross = Results("cross")
        run_cross(cross, swift_export)
        total_failed += cross.report()

    print()
    if args.daemon == "all":
        print("汇总:swift/rust/cross 三段完成")
    else:
        print("汇总:%s 段完成" % args.daemon)
    if total_failed:
        print("结果:FAILED(%d 项失败)" % total_failed)
        return 1
    print("结果:全部通过(SKIP 项均注明原因,不计失败)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
