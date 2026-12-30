"""Bind an explicit task to a verified local project or to a managed registry."""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path, PureWindowsPath
import hashlib
import json
import os
import re
import stat
import sys
import tomllib


class Refused(RuntimeError):
    def __init__(self, message: str, code: str = "refused"):
        super().__init__(message)
        self.code = code


def require(condition, message, code="refused"):
    if not condition:
        raise Refused(message, code)


def _system_path(path: Path) -> Path:
    """macOS exposes system-owned aliases for TMPDIR. Never resolve a project link."""
    if sys.platform == "darwin" and len(path.parts) >= 2 and path.parts[1] in {"var", "tmp", "etc"}:
        alias = Path("/") / path.parts[1]
        target = Path("/private") / alias.name
        if alias.is_symlink() and Path(os.path.abspath(alias.parent / os.readlink(alias))) == target:
            return target.joinpath(*path.parts[2:])
    return path


def local_path(path: Path) -> Path:
    """Use the canonical system prefix, then reject all user-controlled redirections."""
    require(not str(path).startswith(("\\\\", "//")), "工作区必须是本地目录")
    path = _system_path(Path(os.path.abspath(path)))
    for part in (path, *path.parents):
        try:
            st = part.lstat()
        except FileNotFoundError:
            continue
        require(not stat.S_ISLNK(st.st_mode) and not getattr(st, 'st_file_attributes', 0) & 1024,
                "路径经过重定向，拒绝访问")
    return path


def same_location(first, second) -> bool:
    """Compare actual directories even when Git, APFS and the shell spell them differently."""
    a, b = local_path(Path(first)), local_path(Path(second))
    try:
        return a.is_dir() and b.is_dir() and a.samefile(b)
    except OSError:
        return False


def digest(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def installation(path=None):
    pin = local_path(path or Path(__file__).with_name("hub.json"))
    if not pin.exists():
        return {}
    try:
        settings = json.loads(pin.read_text(encoding="utf-8"))
        require(isinstance(settings, dict), "安装绑定无效，请重新安装")
        if "hub" not in settings:
            require(settings.pop("mode", None) == "current" and set(settings) == {"python", "state_dir"},
                    "安装绑定无效，请重新安装")
        require(all(isinstance(v, str) and Path(v).is_absolute() for v in settings.values()),
                "安装绑定无效，请重新安装")
        return settings
    except (ValueError, OSError) as exc:
        raise Refused("无法读取安装绑定，请重新安装") from exc


def controller_root() -> Path | None:
    hub = installation().get("hub")
    return local_path(Path(hub)) if hub else None


def data_home() -> Path:
    pinned = installation().get("state_dir")
    return local_path(Path(pinned or os.environ.get("HERDR_SWARM_HOME") or Path.home() / ".config/herdr-swarm"))


def project_directory(cwd, mode):
    require(isinstance(cwd, (str, Path)) and Path(cwd).is_absolute(), "无法核实终端工作目录")
    root = local_path(Path(cwd))
    require(root.is_dir() and root != root.parent, "工作区目录不可用")
    if mode == "code":
        import gitflow
        top = local_path(Path(gitflow.git(root, "rev-parse", "--show-toplevel")))
        require(root.is_relative_to(top) and top != top.parent, "无法核实 Git 项目目录")
        root = gitflow.root_dir(top)
    return root


def project_key(root):
    info = root.stat()
    identity = [os.path.normcase(str(root)), info.st_dev, info.st_ino]
    return "project-" + digest(json.dumps(identity))[:20]


def project_record(name):
    require(re.fullmatch(r"project-[0-9a-f]{20}", name), "项目引用无效")
    return local_path(data_home() / "projects" / (name + ".json"))


def registry_config(hub):
    if hub is None:
        return {"version": 1}
    path = local_path(hub / "config.toml")
    require(path.is_file(), "主控入口缺少 config.toml", "missing_registry")
    try:
        return tomllib.loads(path.read_text(encoding="utf-8-sig"))
    except (ValueError, OSError) as exc:
        raise Refused("工作区配置无法解析", "invalid_registry") from exc


@dataclass(frozen=True)
class Workspace:
    id: str
    root: Path
    access: str
    fingerprint: str
    identity: str = ''


class Registry:
    def __init__(self, hub=None):
        self.hub = controller_root() if hub is None else local_path(hub)
        cfg = registry_config(self.hub)
        require(type(cfg.get("version")) is int and cfg["version"] == 1, "不支持的工作区配置版本")
        self.projects = cfg.get("workspaces", {})
        opts = cfg.get("swarm", {})
        require(isinstance(self.projects, dict) and isinstance(opts, dict), "工作区配置格式错误")
        self.agents = opts.get("allowed_agents", ["codex", "agy"])
        require(isinstance(self.agents, list) and self.agents and all(
            a in ("codex", "agy", "pi") for a in self.agents), "仅支持 codex、agy、pi")
        from roles import options
        from recycle import policy as recycle_policy
        options(self, cfg, opts)
        self.recycle = recycle_policy(opts)
        self.open_board = opts.get("auto_open_board", True)
        require(type(self.open_board) is bool, "看板开关必须为布尔值")
        self.cli_permissions = opts.get("cli_permissions", "inherit")
        require(self.cli_permissions in ("inherit", "full"), "CLI 权限仅支持 inherit 或 full")
        self.isolate_codex_sessions = opts.get("isolate_codex_sessions", False)
        require(type(self.isolate_codex_sessions) is bool, "Codex 会话隔离开关必须为布尔值")
        self.auto_trust_worktrees = opts.get("auto_trust_worktrees", False)
        require(type(self.auto_trust_worktrees) is bool, "工作树自动信任开关必须为布尔值")
        for key, bound in [("max_workers", 2), ("max_verifiers", 1), ("max_review_rounds", 2)]:
            value = opts.get(key, bound)
            require(type(value) is int and 1 <= value <= bound, "并发或返工轮数超出范围")
            setattr(self, key, value)
        # This launch preference is read for each new process. It must not
        # invalidate existing groups or silently change a running CLI.
        policy = {k:v for k,v in opts.items() if k not in {"cli_permissions","isolate_codex_sessions","auto_trust_worktrees","pi","review","memory_enabled","native_hooks","recycle"}}
        if "allowed_agents" in policy:
            policy["allowed_agents"] = [a for a in policy["allowed_agents"] if a != "pi"]
        self.policy = json.dumps(policy, sort_keys=True)
        for name, item in self.projects.items():
            require(re.fullmatch(r"[a-z][a-z0-9_-]{0,47}", name) and isinstance(item, dict)
                    and item.get("access") in ("read", "worktree")
                    and isinstance(item.get("path"), str) and item["path"].strip(), "请检查工作区别名、路径和权限")

    def list(self):
        if self.hub is None:
            return [{"id": "current", "access": "current"}]
        return [{"id": k, "access": item["access"]} for k, item in self.projects.items()]

    def select(self, name, mode, cwd):
        if self.hub is not None:
            require(name, "请指定已登记的工作区别名", "unknown_workspace")
            return self.resolve(name, mode)
        require(name in (None, "current"), "仅可发起当前项目的任务", "unknown_workspace")
        return self._current(project_directory(cwd, mode), mode)

    def _current(self, root, mode):
        require(mode in ("research", "code"), "无效的任务模式")
        name = project_key(root)
        access = "worktree" if mode == "code" else "read"
        fingerprint = digest(json.dumps([name, access, self.policy]))
        return Workspace(name, root, access, fingerprint, digest(name))

    def remember(self, ws):
        if self.hub is None:
            from board import atomic_write_private
            require(project_key(ws.root) == ws.id, "工作目录已变化")
            atomic_write_private(project_record(ws.id), json.dumps(str(ws.root)))

    def resolve(self, name: str, mode: str, expected: str | None = None) -> Workspace:
        if self.hub is None:
            require(expected, "需要已绑定的任务", "unknown_workspace")
            try:
                path = json.loads(project_record(name).read_text(encoding="utf-8"))
                ws = self._current(project_directory(path, "research"), mode)
            except (OSError, ValueError, TypeError) as exc:
                raise Refused("项目记录不可用", "registry_changed") from exc
            require(ws.id == name and ws.fingerprint == expected, "项目目录或授权已经变化", "registry_changed")
            return ws
        require(name in self.projects, "未注册工作区", "unknown_workspace")
        item = self.projects[name]
        require(mode in ("research", "code") and (mode == "research" or item["access"] == "worktree"),
                "该工作区只允许调研")
        value = item["path"]
        require(not value.startswith(("\\\\","//")), "工作区必须是本地目录")
        if os.name != "nt":
            require(not PureWindowsPath(value).drive and "\\" not in value, "请使用当前系统的本地路径")
        raw = Path(value)
        if raw.parts and raw.parts[0] == "~":
            raw = raw.expanduser()
        require(not raw.drive or raw.is_absolute(), "禁止驱动器相对路径")
        require(not raw.root or raw.is_absolute(), "路径必须包含完整根目录")
        root = local_path(self.hub / raw)
        require(root.is_dir() and root != root.parent, "工作区目录不可用")
        info = root.stat()
        signature = digest(json.dumps([name, os.path.normcase(str(root)), info.st_dev, info.st_ino,
                                       item["access"], self.policy, str(self.hub)]))
        if "checks" in item:
            signature = digest(signature + json.dumps(item["checks"],sort_keys=True))
        require(expected is None or expected == signature, "工作区授权已变化，暂停派发", "registry_changed")
        identity = digest(json.dumps([name, os.path.normcase(str(root)), info.st_dev, info.st_ino, str(self.hub)]))
        return Workspace(name, root, item["access"], signature, identity)

    def audit(self, sid, name, state):
        destination = local_path(data_home() / "dispatch")
        destination.mkdir(parents=True, exist_ok=True, mode=0o700)
        ref = f"{sid}-{name}"
        require(re.fullmatch(r"sw-[a-f0-9]{8}-[a-z0-9_-]+", ref), "派发引用无效")
        record = local_path(destination / (ref + ".md"))
        from board import atomic_write_private
        atomic_write_private(record, f"# Swarm · {sid}\n\n执行者引用 `{name}`\n\n{state}\n")
