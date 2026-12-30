"""Herdr native terminals. Never interpret posted text as command arguments."""
from __future__ import annotations

from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import uuid

from registry import Refused, digest, local_path, project_directory, require, same_location

HIDDEN = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
HC = shutil.which('hc') or shutil.which('herdr-core')
SCRIPT = Path(__file__).with_name('swarm.py').resolve()


def run(argv, timeout=15):
    try:
        result = subprocess.run(argv, capture_output=True, encoding="utf-8", timeout=timeout,
                                creationflags=HIDDEN, stdin=subprocess.DEVNULL)
        if result.returncode:
            if result.returncode == 10:
                raise Refused("终端状态已改变，等待下个状态", "status_mismatch")
            raise Refused("Herdr 请求未确认，请检查原终端", "unconfirmed")
        return json.loads(result.stdout)
    except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
        raise Refused("无法确认 Herdr 请求，请先检查原终端", "unconfirmed") from exc


def hc(*args, timeout=15):
    require(HC, "缺少 Herdr Core")
    return run([HC, *args, "--json"], timeout)


def key(t):
    require(t.get("created_ms") and t.get("address") and "/" not in t["address"],
            "只能绑定本机已核实的终端")
    return digest(f"{t['address']}@{t['created_ms']}")


def current():
    address = os.environ.get("HC_TERMINAL_ID")
    require(address and "/" not in address, "请在本机 Herdr 交互终端内操作")
    t = hc("get", address)
    require(t.get("address") == address and t.get("state") == "live", "会话已结束")
    return t


def app(t):
    report = t.get("status") or {}
    return {"antigravity": "agy", "antigravity-cli": "agy"}.get(report.get("app"), report.get("app"))


def check_controller(reg, t, swarm=None):
    require(not t.get("parent") and app(t) in ("codex", "agy") and app(t) in reg.agents, "请使用获准的 Codex 或 agy 根终端")
    require(not (t.get("labels") or {}).get("hm.swarm"), "成员不能充当主控")
    cwd = (t.get("foreground") or {}).get("cwd") or t.get("cwd")
    if reg.hub is not None:
        require(cwd and same_location(cwd, reg.hub), "需从已绑定的入口目录启动主控")
    elif swarm is not None:
        ws = reg.resolve(swarm["workspace_id"], swarm["mode"], swarm["fingerprint"])
        require(same_location(project_directory(cwd, swarm["mode"]), ws.root), "主控项目已变化")
    return cwd


def live(swarm, rows, *, strict=False):
    # hc ls summaries omit creation time and the parent. Inspect only this run's children and root.
    parent = swarm["coordinator_address"]
    targets = {row["terminal_address"] for row in rows} | {parent, swarm["dispatcher"]}
    result = {}
    for item in hc("ls")["terminals"]:
        address = item["address"]
        if "/" in address or not ((item.get("name") or "").startswith(swarm["swarm_id"] + "-")
                                  or digest(address) == swarm["space_id"]):
            continue
        try:
            t = hc("get", address)
        except Refused:
            if strict:
                raise Refused("无法确认终端状态", "unconfirmed")
            continue
        identity = key(t)
        if identity in targets and t["state"] == "live":
            result[identity] = t
    return result


def permission_flags(agent, permissions):
    require(agent in ("codex", "agy") and permissions in ("inherit", "full"), "CLI 或权限无效")
    if permissions != "full":
        return []
    return ["--dangerously-skip-permissions" if agent == "agy" else
            "--dangerously-bypass-approvals-and-sandbox"]


def program(agent, permissions="inherit"):
    flags = permission_flags(agent, permissions)
    if agent == "agy":
        argv = [shutil.which("agy")]
    else:
        binary = shutil.which("codex.exe" if os.name == "nt" else "codex")
        if binary:
            argv = [binary, "--no-daemon"]
        elif os.name == "nt":
            # Avoid the npm .cmd shim and cmd.exe argument rewriting.
            shim = shutil.which("codex.cmd")
            js = Path(shim).parent / "node_modules/@openai/codex/bin/codex.js" if shim else None
            require(js and js.is_file() and shutil.which("node"), "未找到 Codex 启动器")
            argv = [shutil.which("node"), str(js), "--no-daemon"]
        else:
            raise Refused("未找到 Codex，请检查 Herdr 终端的 PATH")
    require(argv[0], "未找到所选交互式 CLI")
    return argv + flags


def launch(parent, sid, member, cwd, argv):
    require(key(hc("get", parent["address"])) == key(parent), "主控已经改变")
    suffix = "dispatcher-v4" if member=="dispatcher" else member
    result = run([HC, "run", "--json", "--bg", "--no-notify", "--parent", parent["address"],
                  "--cwd", str(cwd), "--name", f"{sid}-{suffix}"[:32],
                  "--label","hm.protocol=4","--label", f"hm.swarm={sid}", "--label", f"hm.member={member}", "--", *argv], 40)
    require(result.get("address"), "终端创建状态未知，请检查原任务")
    t = hc("get", result["address"])
    require(t["state"] == "live" and t.get("parent") == parent["address"]
            and t.get("labels", {}).get("hm.swarm") == sid
            and t["labels"].get("hm.member") == member and same_location(t["cwd"], cwd),
            "子终端身份、目录或父级不匹配")
    return t


def start_dispatcher(parent, sid, hub):
    return launch(parent, sid, "dispatcher", hub,
                  [sys.executable, "-X", "utf8", "-B", str(SCRIPT), "daemon", "--swarm", sid])


SPACE_ID_RE = re.compile(r"^[A-Za-z0-9._-]{1,128}$")


def dedicated_space_id(hub):
    canonical = local_path(Path(hub))
    return "s-swarm-" + digest("herdr-swarm-space:" + os.path.normcase(str(canonical)))[:16]


def _same_hub(path_value, hub):
    if not isinstance(path_value, str) or not path_value.strip():
        return False
    try:
        return same_location(path_value, hub)
    except (Refused, OSError):
        return False


def _is_verified_hub_root(t, hub):
    if not isinstance(t, dict) or t.get("state") != "live":
        return False
    addr = t.get("address")
    if not isinstance(addr, str) or not addr or "/" in addr:
        return False
    if t.get("parent") or (t.get("labels") or {}).get("hm.swarm"):
        return False
    cwd = (t.get("foreground") or {}).get("cwd") or t.get("cwd")
    return _same_hub(cwd, hub)


def _root_program(reg):
    try:
        import codex_session
    except ModuleNotFoundError as exc:
        if exc.name != "codex_session":
            raise
        raise Refused("缺少 Codex 会话隔离模块，请重新安装") from exc
    argv = codex_session.root_program(reg)
    require(isinstance(argv, list) and argv and all(isinstance(x, str) and x for x in argv),
            "专用 Codex 启动参数无效")
    return argv


def _resolve_root_space(reg, hub):
    dedicated_id = dedicated_space_id(hub)
    exe = shutil.which("herdr-app")
    app_ok = False
    local_spaces = []
    if exe:
        try:
            payload = run([exe, "ls"])
            spaces = payload.get("spaces") if isinstance(payload, dict) else None
            if isinstance(spaces, list):
                app_ok = True
                for s in spaces:
                    if not isinstance(s, dict) or s.get("machine"):
                        continue
                    sid = s.get("id")
                    if isinstance(sid, str) and SPACE_ID_RE.fullmatch(sid):
                        local_spaces.append(s)
        except Refused:
            pass

    if local_spaces:
        matched = set()
        for s in local_spaces:
            sid = s["id"]
            if sid == dedicated_id or _same_hub(s.get("folder"), hub):
                matched.add(sid)
                continue
            found = False
            for tab in s.get("tabs") or []:
                if not isinstance(tab, dict):
                    continue
                for item in tab.get("terminals") or []:
                    if not isinstance(item, dict):
                        continue
                    addr = item.get("terminal")
                    if not isinstance(addr, str) or not addr or "/" in addr:
                        continue
                    try:
                        t = hc("get", addr)
                    except Refused:
                        continue
                    if _is_verified_hub_root(t, hub):
                        matched.add(sid)
                        found = True
                        break
                if found:
                    break
        if len(matched) == 1:
            sid = next(iter(matched))
            if sid == dedicated_id:
                return sid, True, "dedicated_space", "herdr_app", "reused_dedicated_space", True
            return sid, False, "verified_space", "herdr_app", "unique_match", True
        if len(matched) > 1:
            return dedicated_id, True, "dedicated_space", "dedicated_hub_hash", "ambiguous_spaces", True
        return dedicated_id, True, "dedicated_space", "dedicated_hub_hash", "no_matching_space", True

    # No visible local spaces (no window or empty window): stay Core-capable.
    root_spaces = set()
    try:
        items = hc("ls").get("terminals") or []
    except Refused:
        items = []
    for item in items:
        if not isinstance(item, dict):
            continue
        addr = item.get("address")
        if not isinstance(addr, str) or not addr or "/" in addr:
            continue
        if item.get("state") not in (None, "live"):
            continue
        try:
            t = hc("get", addr)
        except Refused:
            continue
        if not _is_verified_hub_root(t, hub):
            continue
        if app(t) not in ("codex", "agy") or app(t) not in reg.agents:
            continue
        sid = (t.get("labels") or {}).get("herdr.space")
        if isinstance(sid, str) and SPACE_ID_RE.fullmatch(sid):
            root_spaces.add(sid)
    if len(root_spaces) == 1:
        sid = next(iter(root_spaces))
        return sid, sid == dedicated_id, "verified_root_label", "core_root_label", "unique_root_label", False
    if len(root_spaces) > 1:
        return dedicated_id, True, "dedicated_space", "dedicated_hub_hash", "ambiguous_root_labels", False
    reason = "no_visible_spaces" if app_ok else "app_unavailable"
    return dedicated_id, True, "dedicated_space", "dedicated_hub_hash", reason, False


def root_plan(reg):
    require(not (os.environ.get("HC_TERMINAL_ID") or "").strip(),
            "仅允许从 Herdr 外部规划专用主控入口")
    require("codex" in reg.agents, "Codex 未在工作区配置中授权")
    hub = reg.hub if reg.hub is not None else project_directory(Path.cwd(), "research")
    require(hub.is_dir(), "绑定入口目录不可用")
    require(HC, "缺少 Herdr Core")
    prog = _root_program(reg)
    space_id, dedicated, certainty, source, reason, window_visible = _resolve_root_space(reg, hub)
    tab_id = "t-" + uuid.uuid4().hex
    argv = [
        HC,
        "run",
        "--bg",
        "--json",
        "--no-parent",
        "--cwd",
        str(hub),
        "--label",
        f"herdr.space={space_id}",
        "--label",
        f"herdr.tab={tab_id}",
        "--",
        *prog,
    ]
    return {
        "argv": argv,
        "space_id": space_id,
        "tab_id": tab_id,
        "dedicated_space": dedicated,
        "mount_certainty": certainty,
        "mount_source": source,
        "mount_reason": reason,
        "window_visible": window_visible,
        "isolate_codex_sessions": bool(getattr(reg, "isolate_codex_sessions", False)),
        "append_brief_as_arg": True,
    }


def open_panel(parent, sid):
    # Don't address the focused pane implicitly: it can belong to a different project.
    exe = shutil.which("herdr-app")
    if not exe:
        return False
    try:
        spaces = run([exe, "ls"])["spaces"]
        panes = [t["pane"] for s in spaces if not s.get("machine") for tab in s["tabs"]
                 for t in tab["terminals"] if t.get("terminal") == parent["address"]]
        if len(panes) != 1:
            return False
        run([exe, "do", "pane.split", json.dumps({"direction": "right", "pane": panes[0],
                                                  "mod": "swarm", "props": {"swarm": sid}})])
        return True
    except (Refused, KeyError):
        return False


def send(t, text, parked_turn):
    fresh = hc("get", t["address"])
    require(key(fresh) == key(t) and fresh["state"] == "live" and fresh.get("parent") == t.get("parent")
            and fresh.get("turn") == t.get("turn") and app(fresh) == app(t), "会话已经改变", "status_mismatch")
    status = (fresh.get("status") or {}).get("state")
    # Core v0.1.23 compares literal words. --if idle never matches done.
    require(status == "idle" or (status == "done" and parked_turn == fresh.get("turn")),
            "终端尚未就绪", "status_mismatch")
    args = ["--if", "idle"] if status == "idle" else []
    return run([HC, "send", "--json", *args, t["address"], text], 80)


def read_screen(address, timeout=15):
    require(isinstance(address, str) and address and "/" not in address, "只能读取本机终端屏幕")
    return hc("read", "--lines", "0", address, timeout=timeout)


def send_enter(address, timeout=15):
    require(isinstance(address, str) and address and "/" not in address, "只能向本机终端发送按键")
    return hc("keys", address, "enter", timeout=timeout)


@contextmanager
def exclusive(path, wait=0):
    """Hold a single byte in a stable lock file. Closing releases it on either platform."""
    path = local_path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a+b') as handle:
        until = time.monotonic() + wait
        while True:
            try:
                handle.seek(0)
                if os.name == 'nt':
                    import msvcrt
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError as exc:
                if time.monotonic() >= until:
                    raise Refused("该操作已有执行者", "busy") from exc
                time.sleep(0.04)
        yield
