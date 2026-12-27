from __future__ import annotations

import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import sys
import unittest
from unittest import mock

PROJECT = Path(__file__).resolve().parents[1]
SWARM_DIR = PROJECT / "mods" / "swarm"
if str(SWARM_DIR) not in sys.path:
    sys.path.insert(0, str(SWARM_DIR))

import startup_prompt


def make_agy_screen(
    path: str,
    *,
    header: str = "Accessing workspace:",
    title: str = "Do you trust the contents of this project?",
    body: str = "Antigravity CLI requires permission to read, edit, and execute files here.",
    yes: str = "> Yes, I trust this folder",
    no: str = "No, exit",
    footer: str = "\u2191/\u2193 Navigate \u00b7 enter Confirm",
    extra_lines: list[str] | None = None,
    pad: str = "",
    newline: str = "\n",
) -> str:
    lines = [
        "",
        f"{pad}{header}{pad}",
        f"{pad}{path}{pad}",
        "",
        f"{pad}{title}{pad}",
        f"{pad}{body}{pad}",
        "",
        f"{pad}{yes}{pad}",
        f"{pad}{no}{pad}",
        "",
        f"{pad}{footer}{pad}",
        "",
    ]
    if extra_lines:
        lines.extend(extra_lines)
    return newline.join(lines)


def make_codex_screen(
    path: str,
    *,
    header: str = "Folder access",
    body_lines: list[str] | None = None,
    yes: str = "\u203a 1. Trust and continue",
    no: str = "2. Quit",
    footer: str = "enter continue \u00b7 esc quit",
    extra_lines: list[str] | None = None,
    pad: str = "",
    newline: str = "\n",
) -> str:
    if body_lines is None:
        body_lines = [
            "Trust this folder?",
            "",
            "Codex can read, edit, and run files here, subject to your permission",
            "settings. Folder settings can run code automatically, even without a",
            "model request. Continue only if you trust these files. Your trust",
            "decision will be saved.",
        ]
    lines = [
        "",
        f"{pad}{header}{pad}",
        f"{pad}{path}{pad}",
        "",
        *[f"{pad}{line}{pad}" if line else "" for line in body_lines],
        "",
        f"{pad}{yes}{pad}",
        f"{pad}{no}{pad}",
        "",
        f"{pad}{footer}{pad}",
        "",
    ]
    if extra_lines:
        lines.extend(extra_lines)
    return newline.join(lines)


class StartupPromptTests(unittest.TestCase):
    def test_agy_standard_folder_prompts(self) -> None:
        win_path = r"C:\worktrees\demo-swarm\sw-1234\worker-a"
        self.assertEqual(
            startup_prompt.classify("agy", make_agy_screen(win_path), win_path),
            "folder",
        )
        # Windows separator / case / trailing slash normalization
        self.assertEqual(
            startup_prompt.classify(
                "agy",
                make_agy_screen("c:/Worktrees/Demo-Swarm/sw-1234/worker-a/", pad="  ", newline="\r\n"),
                win_path,
            ),
            "folder",
        )
        # POSIX path with spaces and CJK characters
        posix_path = "/tmp/herdr worktrees/项目/sw-1234/worker"
        self.assertEqual(len(startup_prompt.AGY_FOOTER), 28)
        self.assertEqual(
            startup_prompt.classify(
                "agy",
                make_agy_screen(posix_path),
                posix_path,
            ),
            "folder",
        )
        # PurePath / PathLike support without filesystem access
        self.assertEqual(
            startup_prompt.classify("agy", make_agy_screen(posix_path), PurePosixPath(posix_path)),
            "folder",
        )
        self.assertEqual(
            startup_prompt.classify("agy", make_agy_screen(win_path), PureWindowsPath(win_path)),
            "folder",
        )

    def test_codex_official_snapshot_folder_prompts(self) -> None:
        posix_path = "/tmp/herdr-worktrees/sw-abcd/worker"
        self.assertEqual(
            startup_prompt.classify("codex", make_codex_screen(posix_path), posix_path),
            "folder",
        )
        # Single-line unwrapped body and Windows CRLF
        win_path = r"D:\worktrees\sw-abcd\verifier"
        unwrapped = [
            "Trust this folder? Codex can read, edit, and run files here, subject to your "
            "permission settings. Folder settings can run code automatically, even without a "
            "model request. Continue only if you trust these files. Your trust decision will "
            "be saved."
        ]
        self.assertEqual(
            startup_prompt.classify(
                "codex",
                make_codex_screen(win_path, body_lines=unwrapped, pad=" ", newline="\r\n"),
                "d:/worktrees/sw-abcd/verifier",
            ),
            "folder",
        )

    def test_cross_agent_templates_never_match(self) -> None:
        path = "/tmp/wt/sw-1/worker"
        self.assertEqual(startup_prompt.classify("codex", make_agy_screen(path), path), "unknown")
        self.assertEqual(startup_prompt.classify("agy", make_codex_screen(path), path), "unknown")

    def test_path_mismatch_prefix_wrapped_ellipsis_and_traversal_rejected(self) -> None:
        expected_posix = "/tmp/worktrees/sw-1/worker"
        bad_posix_paths = [
            "/tmp/worktrees/sw-1",  # parent
            "/tmp/worktrees/sw-1/worker/sub",  # child
            "/tmp/worktrees/sw-1/worker2",  # prefix collision
            "/tmp/worktrees/sw-1/WORKER",  # POSIX case mismatch
            "/tmp/worktrees/.../worker",  # ASCII ellipsis
            "/tmp/worktrees/\u2026/worker",  # Unicode ellipsis
            "/tmp/worktrees/sw-1/worker /tmp/other",  # multiple paths
            "/tmp/worktrees/sw-1/../sw-1/worker",  # traversal segment
            "/tmp/worktrees/sw-1/./worker",  # dot segment
            "tmp/worktrees/sw-1/worker",  # relative path
            "//tmp/worktrees/sw-1/worker",  # double leading slash
            "/tmp/worktrees//sw-1/worker",  # double inner slash
        ]
        for shown in bad_posix_paths:
            with self.subTest(agent="agy", shown=shown):
                self.assertEqual(
                    startup_prompt.classify("agy", make_agy_screen(shown), expected_posix),
                    "unknown",
                )
            with self.subTest(agent="codex", shown=shown):
                self.assertEqual(
                    startup_prompt.classify("codex", make_codex_screen(shown), expected_posix),
                    "unknown",
                )

        # Wrapped path across two lines
        wrapped_agy = make_agy_screen("/tmp/worktrees/sw-1\n/worker")
        self.assertEqual(startup_prompt.classify("agy", wrapped_agy, expected_posix), "unknown")
        wrapped_codex = make_codex_screen("/tmp/worktrees/sw-1\n/worker")
        self.assertEqual(startup_prompt.classify("codex", wrapped_codex, expected_posix), "unknown")

        # UNC path rejected even if identical
        unc = r"\\server\share\worktree"
        self.assertEqual(startup_prompt.classify("agy", make_agy_screen(unc), unc), "unknown")
        self.assertEqual(startup_prompt.classify("codex", make_codex_screen(unc), unc), "unknown")

    def test_selection_and_extra_options_or_draft_rejected(self) -> None:
        path = "/tmp/worktrees/sw-1/worker"

        # agy: No selected / missing cursor / extra draft / extra option
        for kwargs in [
            {"yes": "Yes, I trust this folder", "no": "> No, exit"},
            {"yes": "Yes, I trust this folder", "no": "No, exit"},
            {"yes": "> Yes, I trust this folder", "no": "> No, exit"},
            {"extra_lines": ["draft input"]},
            {"extra_lines": ["Allow shell tool?"]},
            {"header": "Accessing workspace"},  # missing ASCII colon
        ]:
            with self.subTest(agent="agy", kwargs=kwargs):
                self.assertEqual(
                    startup_prompt.classify("agy", make_agy_screen(path, **kwargs), path),
                    "unknown",
                )

        # codex: Quit selected / extra options / restricted / sandbox / repository root / error
        for kwargs in [
            {"yes": "1. Trust and continue", "no": "\u203a 2. Quit"},
            {"yes": "1. Trust and continue", "no": "2. Quit"},
            {"extra_lines": ["3. Open restricted"]},
            {"extra_lines": ["create sandbox"]},
            {"extra_lines": ["repository root: /tmp/repo"]},
            {"extra_lines": ["Error: failed to load config"]},
            {
                "body_lines": [
                    "Trust this folder?",
                    "Codex can read, edit, and run files here, subject to your permission "
                    "settings. Open restricted mode instead.",
                ]
            },
            {"footer": "enter continue \u00b7 esc quit \u00b7 extra"},
        ]:
            with self.subTest(agent="codex", kwargs=kwargs):
                self.assertEqual(
                    startup_prompt.classify("codex", make_codex_screen(path, **kwargs), path),
                    "unknown",
                )

    def test_control_ansi_bidi_and_zero_width_chars_rejected_for_folder(self) -> None:
        path = "/tmp/worktrees/sw-1/worker"
        unsafe_variants = [
            f"\x1b[32m{make_agy_screen(path)}\x1b[0m",  # ANSI color escape
            make_agy_screen(path).replace("Accessing", "Accessing\x00"),  # NUL
            make_agy_screen(path).replace("Accessing", "\tAccessing"),  # TAB
            make_agy_screen(f"\u202e{path}"),  # RLO bidi override
            make_agy_screen(f"{path}\u200b"),  # zero-width space
            make_agy_screen(f"\ufeff{path}"),  # BOM
        ]
        for screen in unsafe_variants:
            self.assertNotEqual(startup_prompt.classify("agy", screen, path), "folder")

        codex_unsafe = [
            f"\x1b[1m{make_codex_screen(path)}\x1b[0m",
            make_codex_screen(f"{path}\u2066"),  # bidi isolate
            make_codex_screen(path).replace("Folder access", "Folder\x07 access"),
        ]
        for screen in codex_unsafe:
            self.assertNotEqual(startup_prompt.classify("codex", screen, path), "folder")

        # Unsafe expected_path itself must also fail closed
        self.assertEqual(
            startup_prompt.classify("agy", make_agy_screen(path), f"{path}\u202e"),
            "unknown",
        )

    def test_agy_footer_strict_navigation_validation(self) -> None:
        path = "/tmp/worktrees/sw-1/worker"
        bad_footers = [
            "auto \u00b7 Example Model \u00b7 medium",  # model bar belongs to main UI, not trust prompt
            "fast \u00b7 Synthetic Model v2 \u00b7 low",
            "\u2191/\u2193 Navigate \u00b7 enter Confirm \u00b7 esc Cancel",  # extra action hint
            "\u2191/\u2193 Navigate \u00b7 enter Continue",  # near-miss wording
            "\u2191/\u2193 Navigate \u00b7 Enter Confirm",  # wrong case
            "\u2191/\u2193 Navigate - enter Confirm",  # wrong separator
            "up/down Navigate \u00b7 enter Confirm",  # non-arrow variant
            "\u2191/\u2193 Navigate \u00b7 enter Confirm extra",  # trailing text
            "auto \u00b7 /tmp/worktrees/sw-1 \u00b7 medium",  # contains path
            "auto \u00b7 Approve tool \u00b7 medium",  # approval keyword
        ]
        for footer in bad_footers:
            with self.subTest(footer=footer):
                self.assertEqual(
                    startup_prompt.classify("agy", make_agy_screen(path, footer=footer), path),
                    "unknown",
                )

    def test_login_prompts_and_mixed_prompts(self) -> None:
        path = "/tmp/worktrees/sw-1/worker"
        login_screens = [
            "Please sign in with Google to continue in your browser.",
            "Not logged in. Run device-auth and enter this verification code: ABCD-1234",
            "\x1b[33mAuthentication required: set your API key (OPENAI_API_KEY)\x1b[0m",
            "尚未登录，请登录账号后重试。",
            make_agy_screen(path, extra_lines=["Please log in first"]),
            make_codex_screen(path, extra_lines=["Sign in with ChatGPT"]),
        ]
        for agent in ("agy", "codex"):
            for screen in login_screens:
                with self.subTest(agent=agent, screen=screen[:40]):
                    self.assertEqual(startup_prompt.classify(agent, screen, path), "login")

    def test_tool_approvals_and_unsupported_agents_return_unknown(self) -> None:
        path = "/tmp/worktrees/sw-1/worker"
        tool_screens = [
            "Allow this tool call?\n> Yes\nNo",
            "Run shell command: git status\n[y/N]",
            "Workspace has .mcp.json configuration. Approve?",
            "",
            "   \n\t  ",
        ]
        for agent in ("agy", "codex"):
            for screen in tool_screens:
                self.assertEqual(startup_prompt.classify(agent, screen, path), "unknown")

        self.assertEqual(startup_prompt.classify("pi", make_agy_screen(path), path), "unknown")
        self.assertEqual(startup_prompt.classify("AGY", make_agy_screen(path), path), "unknown")
        self.assertEqual(startup_prompt.classify("", make_agy_screen(path), path), "unknown")
        self.assertEqual(startup_prompt.classify("agy", None, path), "unknown")  # type: ignore[arg-type]

    def test_classify_is_pure_without_io(self) -> None:
        path = "/tmp/worktrees/sw-1/worker"
        agy_screen = make_agy_screen(path)
        codex_screen = make_codex_screen(path)
        with (
            mock.patch("builtins.open", side_effect=AssertionError("no file I/O allowed")),
            mock.patch("os.stat", side_effect=AssertionError("no filesystem stat allowed")),
            mock.patch("os.path.realpath", side_effect=AssertionError("no realpath allowed")),
        ):
            self.assertEqual(startup_prompt.classify("agy", agy_screen, path), "folder")
            self.assertEqual(startup_prompt.classify("codex", codex_screen, path), "folder")
            self.assertEqual(startup_prompt.classify("agy", "Please sign in", path), "login")


if __name__ == "__main__":
    unittest.main()
