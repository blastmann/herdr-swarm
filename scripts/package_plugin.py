"""Build a reproducible drop-in Herdr mod from the runtime allowlist."""
from __future__ import annotations

import argparse
import hashlib
from io import BytesIO
from pathlib import Path
import re
import zipfile

from install import MOD_FILES, PROJECT, atomic_write, safe_path

ARCHIVE = "herdr-swarm-plugin.zip"

# Scan file contents, including comments and SVG metadata. Do not echo matches.
PRIVATE = re.compile(
    r"(?i)(?:[a-z]:[\\/]+users[\\/]+|/(?:users|home)/)[a-z0-9_.-]+"
    r"|(?<![\d.])(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b"
    r"|[\w.+-]+@[\w.-]+\.[a-z]{2,}\b"
    r"|(?:github_pat_|gh[pousr]_|sk-proj-|AKIA|xox[baprs]-)[a-z0-9_-]{14,}"
    r"|-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----"
    r"|(?:password|access_token|api[_-]?key)\s*[:=]\s*['\"][^'\"]{8,}['\"]"
)


def build(root: Path = PROJECT) -> bytes:
    sources = {name: root / "mods/swarm" / name for name in MOD_FILES}
    sources["SKILL.md"] = root / "skills/herdr-swarm/SKILL.md"
    sources["LICENSE"] = root / "LICENSE"
    output = BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        for name, path in sorted(sources.items()):
            if not re.fullmatch(r"[\w.-]+", name) or name.startswith("."):
                raise ValueError("Invalid release filename")
            data = safe_path(path).read_bytes().replace(b"\r\n", b"\n")
            if PRIVATE.search(data.decode("utf-8")):
                raise ValueError(f"Review possible private data in {name}")
            info = zipfile.ZipInfo("swarm/" + name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, data, compress_type=zipfile.ZIP_DEFLATED)
    return output.getvalue()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=PROJECT / "dist")
    args = parser.parse_args()
    payload = build()
    checksum = hashlib.sha256(payload).hexdigest()
    atomic_write(args.output / ARCHIVE, payload, 0o644)
    atomic_write(args.output / (ARCHIVE + ".sha256"), f"{checksum}  {ARCHIVE}\n".encode(), 0o644)
    print(f"{ARCHIVE}  SHA-256 {checksum}")


if __name__ == "__main__":
    main()
