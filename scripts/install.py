#!/usr/bin/env python3
"""Preview or install Herdr Swarm source files, and a shared controller skill."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys
import tempfile
import uuid

PROJECT = Path(__file__).resolve().parents[1]
if sys.version_info < (3, 11):
    sys.exit("Herdr Swarm requires Python 3.11 or newer.")
sys.path.insert(0, str(PROJECT / "mods/swarm"))
from registry import Refused, Registry, installation, local_path

MOD_FILES = (
    "mod.json",
    "board.py", "codex_session.py", "gitflow.py", "registry.py", "terminals.py", "dispatcher.py",
    "startup_prompt.py", "startup_trust.py",
    "swarm.py", "roles.py", "journal.py", "knowledge.py", "members.py", "nightly.py", "recycle.py",
    "pi-host.mjs", "pi-adapter.mjs",
    "swarm.svg",
    "board.svg",
    "graph.svg",
    "expand.svg",
    "peek.svg",
    "refresh.svg",
    "send.svg",
    "bee-queen.svg",
    "avatar-queen.svg",
    "bee-worker-blue.svg",
    "avatar-worker-blue.svg",
    "bee-worker-violet.svg",
    "avatar-worker-violet.svg",
    "bee-worker-amber.svg",
    "avatar-worker-amber.svg",
    "bee-worker-emerald.svg",
    "avatar-worker-emerald.svg",
    "bee-worker-muted.svg",
    "avatar-worker-muted.svg",
    "search.svg",
    "filter.svg",
    "play.svg",
    "pause.svg",
    "skip-start.svg",
    "chev-left.svg",
    "chev-right.svg",
    "chev-down.svg",
    "check.svg",
    "main.js",
)


def safe_path(path: Path) -> Path:
    """Use the same symlink and Windows reparse-point checks as the controller."""
    try:
        return local_path(path)
    except Refused as exc:
        raise ValueError("Refusing symbolic link or junction, or non-local path") from exc


def atomic_write(path: Path, data: bytes, mode: int) -> None:
    safe_path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, temporary = tempfile.mkstemp(prefix=".swarm-install-", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, mode)
        safe_path(path)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def build_file_plan(app_home, agents_dir, managed):
    files = [(PROJECT / "mods/swarm" / name, app_home / "mods/swarm" / name, 0o644)
             for name in MOD_FILES]
    skill = "skills/herdr-swarm/SKILL.md"
    files.append((PROJECT / skill, app_home / "mods/swarm/SKILL.md", 0o644))
    files.append((PROJECT / "LICENSE", app_home / "mods/swarm/LICENSE", 0o644))
    if managed:
        files.append((PROJECT / skill, agents_dir / skill, 0o644))
    return files


def preflight(files, replace: bool = False):
    changes = []
    for source, target, mode in files:
        safe_path(source)
        safe_path(target)
        data = source.read_bytes()
        if target.exists():
            if not target.is_file():
                raise ValueError("Not a regular file")
            if target.read_bytes() == data:
                continue
            if not replace:
                raise ValueError("Existing file differs; review it, then pass --replace")
        label = "mods/swarm/" + target.name if target.parent.name == "swarm" else str(source.relative_to(PROJECT))
        changes.append((label, target, data, mode))
    return changes


def apply_changes(changes, home: Path):
    backup_root = home / ".config/herdr-swarm/backups" / ("install-" + uuid.uuid4().hex[:12])
    existing = [(label, target) for label, target, _data, _mode in changes if target.exists()]
    for label, target in existing:
        safe_label = label.lstrip("/").replace("..", "__")
        backup_file = backup_root / safe_label
        atomic_write(backup_file, target.read_bytes(), 0o600)
    for _label, target, data, mode in changes:
        atomic_write(target, data, mode)
    return backup_root if existing else None


def main(argv: list[str] | None = None) -> int:
    os.umask(0o077)
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true", help="Write validated files")
    mode.add_argument("--dry-run", action="store_true", help="Preview changes without writing (default)")
    parser.add_argument("--replace", action="store_true", help="Allow overwriting modified target files (backs up first)")
    parser.add_argument("--hub", type=Path, help="Optional managed directory containing config.toml")
    parser.add_argument("--home", type=Path)
    parser.add_argument("--app-home", type=Path)
    args = parser.parse_args(argv)
    try:
        home = safe_path((args.home or Path.home()).expanduser())
        app_env = os.getenv("HERDR_APP_HOME") if not args.home else None
        data_env = os.getenv("HERDR_SWARM_HOME") if not args.home else None
        app = safe_path((args.app_home or Path(app_env or home / ".config/herdr-app")).expanduser())
        state_dir = safe_path(Path(data_env or home / ".config/herdr-swarm").expanduser())
        pin = safe_path(app / "mods/swarm/hub.json")
        previous = installation(pin)
        # Omission during an upgrade must never turn a managed installation into open mode.
        hub = args.hub or (Path(previous["hub"]) if "hub" in previous else None)
        if hub is not None:
            hub = safe_path(hub.expanduser())
            Registry(hub)
        if not data_env and "state_dir" in previous:
            state_dir = safe_path(Path(previous["state_dir"]))
        files = build_file_plan(app, home / ".agents", managed=hub is not None)
        changes = preflight(files, replace=args.replace or not args.apply)
        settings = {"hub": str(hub)} if hub else {"mode": "current"}
        settings.update(python=sys.executable, state_dir=str(state_dir))
        binding = json.dumps(settings, ensure_ascii=False).encode("utf-8")
        if not pin.exists() or pin.read_bytes() != binding:
            if pin.exists() and args.apply and not args.replace:
                raise ValueError("Installation is bound to another controller")
            changes.insert(0, ("mods/swarm/hub.json", pin, binding, 0o600))
        for label, target, data, mode in changes:
            print("replace" if target.exists() else "install", label)
        if not changes:
            print("Already up to date (0 changes needed).")
        elif args.apply:
            backup = apply_changes(changes, home)
            print("Installed", len(changes), "items.")
            if backup:
                print("Backup:", backup.name)
        else:
            print("Dry run only. Re-run with --apply to write changes.")
        return 0
    except OSError:
        print("Installation failed; check file permissions.", file=sys.stderr)
        return 1
    except (Refused, ValueError) as exc:
        print("Installation refused:", exc, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
