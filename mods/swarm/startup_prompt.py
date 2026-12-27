"""Pure startup prompt classifier for managed Swarm worker/verifier terminals.

This module performs no filesystem I/O, no environment reads, and no key sending.
It classifies a complete terminal screen snapshot into 'folder', 'login', or 'unknown'.
"""
from __future__ import annotations

import os
import re
import unicodedata

SUPPORTED_AGENTS = frozenset({"agy", "codex"})

AGY_HEADER = "Accessing workspace:"
AGY_TITLE = "Do you trust the contents of this project?"
AGY_BODY = "Antigravity CLI requires permission to read, edit, and execute files here."
AGY_YES = "> Yes, I trust this folder"
AGY_NO = "No, exit"
AGY_FOOTER = "\u2191/\u2193 Navigate \u00b7 enter Confirm"

CODEX_HEADER = "Folder access"
CODEX_BODY = (
    "Trust this folder? Codex can read, edit, and run files here, subject to your "
    "permission settings. Folder settings can run code automatically, even without a "
    "model request. Continue only if you trust these files. Your trust decision will "
    "be saved."
)
CODEX_YES = "\u203a 1. Trust and continue"
CODEX_NO = "2. Quit"
CODEX_FOOTER = "enter continue \u00b7 esc quit"

_WINDOWS_ABS_RE = re.compile(r"^[A-Za-z]:[\\/]")
_ANSI_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")

_LOGIN_PATTERNS = (
    re.compile(r"\b(?:sign\s+in|log\s+in|not\s+logged\s+in|login\s+required|please\s+log\s*in)\b", re.IGNORECASE),
    re.compile(r"\b(?:authentication\s+required|authenticate\s+(?:with|your|to)|re-?authenticate)\b", re.IGNORECASE),
    re.compile(r"\b(?:sign\s+in\s+with\s+(?:google|openai|chatgpt)|continue\s+in\s+your\s+browser)\b", re.IGNORECASE),
    re.compile(r"\b(?:device\s+code|verification\s+code|one-?time\s+code|enter\s+(?:this|the)\s+code)\b", re.IGNORECASE),
    re.compile(r"\b(?:oauth|device-?auth|openai_api_key|gemini_api_key|anthropic_api_key)\b", re.IGNORECASE),
    re.compile(r"\b(?:set\s+(?:your\s+)?api\s+key|enter\s+(?:your\s+)?api\s+key|missing\s+api\s+key)\b", re.IGNORECASE),
    re.compile(r"(?:请登录|需要登录|尚未登录|未登录|授权登录|完成登录|设备码|验证码登录)"),
)


def _has_unsafe_chars(value: str) -> bool:
    """Reject ESC/ANSI, control chars (other than CR/LF), bidi, and format chars."""
    for ch in value:
        if ch in ("\n", "\r"):
            continue
        code = ord(ch)
        if code < 0x20 or 0x7F <= code <= 0x9F:
            return True
        if ch == "\x1b":
            return True
        cat = unicodedata.category(ch)
        if cat in ("Cc", "Cf"):
            return True
    return False


def _normalize_absolute_path(raw: str) -> tuple[str, str] | None:
    """Parse an absolute Windows or POSIX path purely as a string without I/O.

    Returns (kind, normalized_key) where kind is 'win' or 'posix', or None if invalid.
    """
    if not isinstance(raw, str) or not raw:
        return None
    if raw != raw.strip(" "):
        return None
    if _has_unsafe_chars(raw) or "\n" in raw or "\r" in raw:
        return None
    if "..." in raw or "\u2026" in raw:
        return None

    if _WINDOWS_ABS_RE.match(raw):
        # Reject UNC / device paths (already excluded by drive-letter match) and mixed empty segments.
        drive = raw[0].lower()
        rest = raw[2:]
        if not rest or rest[0] not in ("/", "\\"):
            return None
        unified = rest.replace("\\", "/")
        if "//" in unified:
            return None
        trimmed = unified.rstrip("/")
        if not trimmed:
            return ("win", f"{drive}:/")
        segments = trimmed.lstrip("/").split("/")
        if any(seg in ("", ".", "..") for seg in segments):
            return None
        normalized = "/".join(seg.casefold() for seg in segments)
        return ("win", f"{drive}:/{normalized}")

    if raw.startswith("/"):
        if raw.startswith("//") or "\\" in raw or "//" in raw:
            return None
        trimmed = raw.rstrip("/")
        if not trimmed:
            return ("posix", "/")
        segments = trimmed.lstrip("/").split("/")
        if any(seg in ("", ".", "..") for seg in segments):
            return None
        return ("posix", "/" + "/".join(segments))

    return None


def _paths_match(shown_path: str, expected_path: str) -> bool:
    shown = _normalize_absolute_path(shown_path)
    expected = _normalize_absolute_path(expected_path)
    return shown is not None and expected is not None and shown == expected


def _screen_lines(text: str) -> list[str]:
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    result: list[str] = []
    for raw_line in normalized.split("\n"):
        stripped = raw_line.strip(" ")
        if stripped:
            result.append(stripped)
    return result


def _is_agy_folder_prompt(lines: list[str], expected_path: str) -> bool:
    if len(lines) != 7:
        return False
    return (
        lines[0] == AGY_HEADER
        and _paths_match(lines[1], expected_path)
        and lines[2] == AGY_TITLE
        and lines[3] == AGY_BODY
        and lines[4] == AGY_YES
        and lines[5] == AGY_NO
        and lines[6] == AGY_FOOTER
    )


def _is_codex_folder_prompt(lines: list[str], expected_path: str) -> bool:
    if len(lines) < 6 or len(lines) > 20:
        return False
    if lines[0] != CODEX_HEADER:
        return False
    if not _paths_match(lines[1], expected_path):
        return False
    if lines[-3] != CODEX_YES or lines[-2] != CODEX_NO or lines[-1] != CODEX_FOOTER:
        return False
    body = " ".join(lines[2:-3])
    return body == CODEX_BODY


def _is_login_prompt(text: str) -> bool:
    cleaned = _ANSI_RE.sub("", text)
    return any(pattern.search(cleaned) for pattern in _LOGIN_PATTERNS)


def classify(agent: str, text: str, expected_path: str | os.PathLike[str]) -> str:
    """Classify a startup screen snapshot as 'folder', 'login', or 'unknown'.

    Returns 'folder' only when the complete screen strictly matches a verified,
    single-target folder-trust prompt with Yes/Trust selected by default and an
    exact match to expected_path, with no control/escape/bidi characters or extra text.
    """
    if not isinstance(agent, str) or agent not in SUPPORTED_AGENTS:
        return "unknown"
    if not isinstance(text, str) or not text.strip():
        return "unknown"

    try:
        expected_str = os.fspath(expected_path) if expected_path is not None else ""
    except TypeError:
        expected_str = ""
    if not isinstance(expected_str, str):
        expected_str = ""

    if not _has_unsafe_chars(text) and expected_str and not _has_unsafe_chars(expected_str):
        lines = _screen_lines(text)
        if agent == "agy" and _is_agy_folder_prompt(lines, expected_str):
            return "folder"
        if agent == "codex" and _is_codex_folder_prompt(lines, expected_str):
            return "folder"

    if _is_login_prompt(text):
        return "login"
    return "unknown"
