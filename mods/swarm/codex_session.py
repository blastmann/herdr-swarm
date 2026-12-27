#!/usr/bin/env python3
"""Isolated Codex session launcher and standalone login helpers for Herdr Swarm."""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys

SCRIPT = Path(__file__).resolve()
if str(SCRIPT.parent) not in sys.path:
    sys.path.insert(0, str(SCRIPT.parent))

from board import data_home
from registry import Refused, _system_path, local_path, require
import terminals

DIR_NAME = "codex-home"


def _canonical_cmp(path: Path) -> Path:
    normalized = _system_path(Path(os.path.abspath(path)))
    return Path(os.path.normcase(str(normalized)))


def _same_or_nested(first: Path, second: Path) -> bool:
    a, b = _canonical_cmp(first), _canonical_cmp(second)
    if a == b or a.is_relative_to(b) or b.is_relative_to(a):
        return True
    try:
        if first.exists() and second.exists():
            if os.path.samefile(first, second):
                return True
            for parent in first.parents:
                if parent.exists() and os.path.samefile(parent, second):
                    return True
            for parent in second.parents:
                if parent.exists() and os.path.samefile(parent, first):
                    return True
    except OSError:
        pass
    return False


def _user_homes() -> list[Path]:
    candidates: list[Path] = []
    seen: set[str] = set()
    raw_homes: list[Path] = [Path.home()]
    for key in ("HOME", "USERPROFILE"):
        val = os.environ.get(key)
        if val:
            p = Path(val)
            if p.is_absolute():
                raw_homes.append(p)
    for item in raw_homes:
        norm = os.path.normcase(os.path.abspath(item))
        if norm not in seen:
            seen.add(norm)
            candidates.append(Path(os.path.abspath(item)))
    return candidates


def _default_codex_homes() -> list[Path]:
    homes: list[Path] = []
    seen: set[str] = set()
    for base in _user_homes():
        for cand in (base / ".codex", Path(os.path.realpath(base / ".codex"))):
            norm = os.path.normcase(os.path.abspath(cand))
            if norm not in seen:
                seen.add(norm)
                homes.append(Path(os.path.abspath(cand)))
    return homes


def codex_home() -> Path:
    """Validate and return the private Swarm Codex state directory without creating it."""
    base = data_home()
    target = local_path(base / DIR_NAME)
    require(target != target.parent, "隔离 Codex 目录无效")
    if target.exists():
        require(target.is_dir(), "隔离 Codex 状态路径必须为目录")
    for home in _user_homes():
        require(_canonical_cmp(target) != _canonical_cmp(home), "隔离 Codex 目录不能指向用户主目录")
    for default_dir in _default_codex_homes():
        require(not _same_or_nested(target, default_dir), "隔离 Codex 目录不能与默认会话目录重合")
    return target


def ensure_home() -> Path:
    """Create the private Swarm Codex directory after validating its path."""
    target = codex_home()
    target.mkdir(parents=True, exist_ok=True, mode=0o700)
    target = codex_home()
    require(target.is_dir(), "隔离 Codex 目录不可用")
    return target


def isolated_env(home: Path, base_env: dict[str, str] | None = None) -> dict[str, str]:
    """Return a child process environment isolated to the private Codex state directory."""
    safe_home = local_path(home)
    env = dict(os.environ if base_env is None else base_env)
    env["CODEX_HOME"] = str(safe_home)
    env["CODEX_SQLITE_HOME"] = str(safe_home)
    return env


def _validate_argv(argv) -> list[str]:
    items = list(argv)
    require(bool(items) and all(isinstance(x, str) and x for x in items), "Codex 启动参数无效")
    return items


def launcher_argv(argv) -> list[str]:
    """Wrap a Codex argv list in the private Python launcher without shell interpolation."""
    items = _validate_argv(argv)
    codex_home()
    script = local_path(SCRIPT)
    return [sys.executable, "-X", "utf8", "-B", str(script), "exec", "--", *items]


def member_program(reg, argv) -> list[str]:
    """Apply Codex session isolation for Swarm members (initial and revived) when enabled."""
    items = _validate_argv(argv)
    if not getattr(reg, "isolate_codex_sessions", False):
        return items
    return launcher_argv(items)


def root_program(reg) -> list[str]:
    """Return the dedicated Swarm Codex root argv list (external brief appended separately)."""
    argv = terminals.program("codex", "inherit")
    return member_program(reg, argv)


def _codex_base_argv() -> list[str]:
    argv = terminals.program("codex", "inherit")
    base = [arg for arg in argv if arg != "--no-daemon"]
    return _validate_argv(base)


def status_command() -> list[str]:
    """Return the standalone command to inspect isolated Codex login status."""
    script = local_path(SCRIPT)
    return [sys.executable, "-X", "utf8", "-B", str(script), "status"]


def login_command(*extra: str) -> list[str]:
    """Return the standalone command to sign in interactively to the isolated Codex home."""
    script = local_path(SCRIPT)
    return [sys.executable, "-X", "utf8", "-B", str(script), "login", *extra]


def _exec_interactive(argv: list[str], env: dict[str, str]) -> int:
    items = _validate_argv(argv)
    if os.name != "nt":
        os.execvpe(items[0], items, env)
        return 0
    # Windows has no true POSIX exec replacement; keep the ConPTY attached without cmd.exe.
    proc = subprocess.Popen(items, env=env, shell=False)
    while True:
        try:
            return proc.wait()
        except KeyboardInterrupt:
            continue


def run_exec(argv: list[str]) -> int:
    """Launch the target Codex process strictly inside the isolated state directory."""
    items = _validate_argv(argv)
    home = ensure_home()
    env = isolated_env(home)
    return _exec_interactive(items, env)


def login_status(*, timeout: int = 15) -> dict:
    """Check login state of the isolated Codex home without touching default user credentials."""
    home = codex_home()
    env = isolated_env(home)
    argv = [*_codex_base_argv(), "login", "status"]
    try:
        proc = subprocess.run(
            argv,
            env=env,
            shell=False,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            stdin=subprocess.DEVNULL,
            timeout=timeout,
            creationflags=terminals.HIDDEN,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise Refused("无法检查隔离 Codex 登录状态，请确认 Codex 已安装", "codex_status_unavailable") from exc
    logged_in = proc.returncode == 0
    login_argv = login_command()
    next_action = (
        "隔离 Codex 会话已登录。"
        if logged_in
        else "未登录隔离 Codex 会话，请先运行独立登录命令完成原生交互登录（不会回退到默认会话）。"
    )
    return {
        "isolated": True,
        "logged_in": logged_in,
        "codex_home_exists": home.is_dir(),
        "returncode": proc.returncode,
        "login_argv": login_argv,
        "next_action": next_action,
    }


def run_login(extra_args: list[str] | None = None) -> int:
    """Run native interactive Codex login inside the isolated state directory."""
    home = ensure_home()
    env = isolated_env(home)
    extra = list(extra_args or [])
    require(all(isinstance(x, str) and x for x in extra), "登录参数无效")
    argv = [*_codex_base_argv(), "login", *extra]
    return _exec_interactive(argv, env)


def _format_command(argv: list[str]) -> str:
    if os.name == "nt":
        quoted = ["'" + arg.replace("'", "''") + "'" for arg in argv]
        return "& " + " ".join(quoted)
    import shlex
    return shlex.join(argv)


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    args = list(sys.argv[1:] if argv is None else argv)
    if not args or args[0] in ("-h", "--help"):
        print("Usage: codex_session.py <exec -- <cmd...>|status [--json]|login [args...]>")
        return 0
    cmd, rest = args[0], args[1:]
    want_json = cmd == "status" and "--json" in rest
    try:
        if cmd == "exec":
            if rest and rest[0] == "--":
                rest = rest[1:]
            return run_exec(rest)
        if cmd == "login":
            if rest and rest[0] == "--":
                rest = rest[1:]
            return run_login(rest)
        if cmd == "status":
            unknown = [arg for arg in rest if arg != "--json"]
            require(not unknown, "status 仅支持 --json 参数")
            info = login_status()
            if want_json:
                print(json.dumps({"ok": True, "data": info}, ensure_ascii=False))
                return 0
            print(info["next_action"])
            if not info["logged_in"]:
                print("登录命令:", _format_command(info["login_argv"]))
                return 1
            return 0
        raise Refused(f"不支持的子命令: {cmd}")
    except Refused as exc:
        if want_json:
            print(json.dumps({"ok": False, "error": str(exc), "code": exc.code}, ensure_ascii=False))
        else:
            print(f"错误: {exc}", file=sys.stderr)
        return 1
    except OSError as exc:
        if want_json:
            print(json.dumps({"ok": False, "error": f"无法启动隔离 Codex 进程: {exc}", "code": "exec_failed"},
                             ensure_ascii=False))
        else:
            print(f"错误: 无法启动隔离 Codex 进程: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
