from __future__ import annotations

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

PROJECT = Path(__file__).resolve().parents[1]
SWARM_DIR = PROJECT / "mods" / "swarm"
if str(SWARM_DIR) not in sys.path:
    sys.path.insert(0, str(SWARM_DIR))

import gitflow  # noqa: E402

NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)
GIT_OVERRIDE_VARS = (
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
)


def _run_git(cwd: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[bytes]:
    env = {k: v for k, v in os.environ.items() if k.upper() not in GIT_OVERRIDE_VARS}
    env.update(
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_CONFIG_NOSYSTEM="1",
        GIT_TERMINAL_PROMPT="0",
        GIT_MERGE_AUTOEDIT="no",
    )
    proc = subprocess.run(
        ["git", "--no-optional-locks", *args],
        cwd=str(cwd),
        stdin=subprocess.DEVNULL,
        capture_output=True,
        env=env,
        timeout=60,
        creationflags=NO_WINDOW,
    )
    if check and proc.returncode != 0:
        out = proc.stdout.decode("utf-8", errors="replace")
        err = proc.stderr.decode("utf-8", errors="replace")
        raise AssertionError(f"git {' '.join(args)} failed ({proc.returncode}): {out}\n{err}")
    return proc


def _git_out(cwd: Path, *args: str) -> str:
    return _run_git(cwd, *args).stdout.decode("utf-8", errors="replace").strip()


class GitflowIntegrationTests(unittest.TestCase):
    SID = "sw-1a2b3c4d"

    def setUp(self) -> None:
        clean_env = {k: v for k, v in os.environ.items() if k.upper() not in GIT_OVERRIDE_VARS}
        clean_env.update(
            GIT_CONFIG_GLOBAL=os.devnull,
            GIT_CONFIG_NOSYSTEM="1",
            GIT_TERMINAL_PROMPT="0",
        )
        env_patch = mock.patch.dict(os.environ, clean_env, clear=True)
        env_patch.start()
        self.addCleanup(env_patch.stop)

        self._tmp = tempfile.TemporaryDirectory(prefix="herdr-gitflow-")
        self.addCleanup(self._tmp.cleanup)
        self.tmp_root = Path(self._tmp.name).resolve()
        self.repo = self.tmp_root / "main-repo"
        self.storage = self.tmp_root / "worktree-storage"
        self._init_repo(self.repo)

    def _init_repo(self, path: Path, *, with_commit: bool = True, with_identity: bool = True) -> str:
        path.mkdir(parents=True, exist_ok=True)
        _run_git(path, "init", "-q")
        _run_git(path, "config", "--local", "core.autocrlf", "false")
        _run_git(path, "config", "--local", "commit.gpgsign", "false")
        if with_identity:
            _run_git(path, "config", "--local", "user.name", "Swarm Tester")
            _run_git(path, "config", "--local", "user.email", "tester@example.invalid")
        if not with_commit:
            return ""
        (path / "README.md").write_text("# Demo\nline1\n", encoding="utf-8")
        (path / "shared.txt").write_text("base-1\nbase-2\nbase-3\n", encoding="utf-8")
        _run_git(path, "add", "README.md", "shared.txt")
        _run_git(path, "commit", "-q", "-m", "initial commit")
        return _git_out(path, "rev-parse", "HEAD")

    def _commit_file(self, cwd: Path, rel: str, content: str | bytes, message: str) -> str:
        file_path = cwd / rel
        file_path.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(content, bytes):
            file_path.write_bytes(content)
        else:
            file_path.write_text(content, encoding="utf-8")
        _run_git(cwd, "add", rel)
        _run_git(cwd, "commit", "-q", "-m", message)
        return _git_out(cwd, "rev-parse", "HEAD")

    def _make_dir_redirect(self, target: Path, link: Path) -> None:
        link.parent.mkdir(parents=True, exist_ok=True)
        if os.name == "nt":
            import _winapi

            _winapi.CreateJunction(str(target), str(link))
            self.addCleanup(lambda p=link: os.rmdir(p) if p.exists() or p.is_symlink() else None)
        else:
            os.symlink(target, link, target_is_directory=True)
            self.addCleanup(lambda p=link: p.unlink() if p.is_symlink() else None)

    def _assert_sanitized_git_error(self, fn, *args, secrets: tuple[str, ...] = (), **kwargs) -> gitflow.GitError:
        with self.assertRaises(gitflow.GitError) as ctx:
            fn(*args, **kwargs)
        err = ctx.exception
        self.assertIsInstance(err, RuntimeError)
        msg = str(err)
        self.assertTrue(msg.strip(), "GitError message must not be empty")
        forbidden = [
            str(self.tmp_root),
            str(self.tmp_root).replace("\\", "/"),
            self.tmp_root.name,
            "main-repo",
            "worktree-storage",
            *secrets,
        ]
        for token in forbidden:
            if token:
                self.assertNotIn(token, msg, f"Sanitized GitError leaked sensitive token: {msg!r}")
        return err

    # ------------------------------------------------------------------
    # baseline()
    # ------------------------------------------------------------------

    def test_baseline_returns_full_sha_and_ignores_git_env_hijack(self) -> None:
        other = self.tmp_root / "other-repo"
        self._init_repo(other)
        # Identical fixtures initialized in the same second may have the same SHA.
        other_sha = self._commit_file(other, "other.txt", "other\n", "different baseline")
        expected = _git_out(self.repo, "rev-parse", "HEAD")
        self.assertNotEqual(other_sha, expected)

        with mock.patch.dict(
            os.environ,
            {
                "GIT_DIR": str(other / ".git"),
                "GIT_WORK_TREE": str(other),
                "GIT_INDEX_FILE": str(other / ".git" / "index"),
            },
        ):
            sha = gitflow.baseline(str(self.repo))

        self.assertEqual(sha, expected)
        self.assertEqual(len(sha), 40)

    def test_baseline_rejects_dirty_modified_staged_and_untracked(self) -> None:
        # Modified tracked file
        readme = self.repo / "README.md"
        orig = readme.read_text(encoding="utf-8")
        readme.write_text(orig + "SECRET_DIRTY_TOKEN\n", encoding="utf-8")
        self._assert_sanitized_git_error(gitflow.baseline, str(self.repo), secrets=("SECRET_DIRTY_TOKEN",))

        # Staged change
        _run_git(self.repo, "add", "README.md")
        self._assert_sanitized_git_error(gitflow.baseline, str(self.repo), secrets=("SECRET_DIRTY_TOKEN",))

        # Restore clean, then add untracked file (even if status.showUntrackedFiles=no)
        _run_git(self.repo, "reset", "-q", "--hard", "HEAD")
        _run_git(self.repo, "config", "--local", "status.showUntrackedFiles", "no")
        untracked = self.repo / "untracked.tmp"
        untracked.write_text("SECRET_UNTRACKED\n", encoding="utf-8")
        self._assert_sanitized_git_error(gitflow.baseline, str(self.repo), secrets=("SECRET_UNTRACKED",))
        untracked.unlink()
        self.assertEqual(gitflow.baseline(str(self.repo)), _git_out(self.repo, "rev-parse", "HEAD"))

    def test_baseline_rejects_non_top_non_git_unborn_worktree_and_external_gitdir(self) -> None:
        # Non-git directory
        plain = self.tmp_root / "plain-dir"
        plain.mkdir()
        self._assert_sanitized_git_error(gitflow.baseline, str(plain))

        # Subdirectory of repo
        sub = self.repo / "nested"
        sub.mkdir()
        self._assert_sanitized_git_error(gitflow.baseline, str(sub))

        # Repo without commits (unborn HEAD)
        unborn = self.tmp_root / "unborn-repo"
        self._init_repo(unborn, with_commit=False)
        self._assert_sanitized_git_error(gitflow.baseline, str(unborn))

        # Linked worktree must be rejected as baseline root
        base = gitflow.baseline(str(self.repo))
        wt_path, _ = gitflow.prepare(str(self.repo), str(self.storage), self.SID, "api", base)
        self._assert_sanitized_git_error(gitflow.baseline, wt_path)

        # Repo with external .git directory (gitfile) must be rejected
        ext_git = self.tmp_root / "external-gitdir"
        ext_work = self.tmp_root / "external-work"
        ext_work.mkdir()
        _run_git(ext_work, "init", "-q", "--separate-git-dir", str(ext_git))
        _run_git(ext_work, "config", "--local", "user.name", "Swarm Tester")
        _run_git(ext_work, "config", "--local", "user.email", "tester@example.invalid")
        self._commit_file(ext_work, "a.txt", "hello\n", "init external")
        self._assert_sanitized_git_error(gitflow.baseline, str(ext_work))

    def test_baseline_rejects_redirected_and_unc_paths_with_git_error(self) -> None:
        junc = self.tmp_root / "repo-redirect"
        self._make_dir_redirect(self.repo, junc)
        self._assert_sanitized_git_error(gitflow.baseline, str(junc))
        self._assert_sanitized_git_error(gitflow.baseline, r"\\server\share\repo")

    # ------------------------------------------------------------------
    # prepare() & validate()
    # ------------------------------------------------------------------

    def test_prepare_and_validate_happy_path_and_invalid_identifiers(self) -> None:
        base = gitflow.baseline(str(self.repo))
        wt_path, branch = gitflow.prepare(str(self.repo), str(self.storage), self.SID, "api", base)

        expected_path = (self.storage / self.SID / "api").resolve()
        self.assertIsInstance(wt_path, str)
        self.assertEqual(Path(wt_path), expected_path)
        self.assertEqual(branch, f"swarm/{self.SID}/api")
        self.assertEqual(gitflow.validate(str(self.repo), str(self.storage), self.SID, "api"), wt_path)
        self.assertEqual(_git_out(Path(wt_path), "rev-parse", "HEAD"), base)

        # Occupied target path
        self._assert_sanitized_git_error(
            gitflow.prepare, str(self.repo), str(self.storage), self.SID, "api", base
        )

        # Invalid sid / name / reserved Windows names / traversal attempts
        for bad_sid, bad_name in [
            ("bad-id", "api"),
            ("sw-1234", "api"),
            ("sw-1A2B3C4D", "api"),
            ("../sw-1a2b3c4d", "api"),
            (self.SID, "../escape"),
            (self.SID, "a/b"),
            (self.SID, "API"),
            (self.SID, "a" * 25),
            (self.SID, "con"),
            (self.SID, "nul"),
            (self.SID, "com1"),
            (self.SID, "lpt9"),
        ]:
            self._assert_sanitized_git_error(
                gitflow.prepare, str(self.repo), str(self.storage), bad_sid, bad_name, base
            )

    def test_prepare_rejects_changed_baseline_dirty_root_and_blocked_parent(self) -> None:
        base = gitflow.baseline(str(self.repo))

        # Root becomes dirty
        (self.repo / "dirty.txt").write_text("dirty\n", encoding="utf-8")
        self._assert_sanitized_git_error(
            gitflow.prepare, str(self.repo), str(self.storage), self.SID, "api", base
        )
        (self.repo / "dirty.txt").unlink()

        # Root HEAD moves forward -> stale base rejected
        new_head = self._commit_file(self.repo, "main.txt", "advanced\n", "advance main")
        self.assertNotEqual(new_head, base)
        self._assert_sanitized_git_error(
            gitflow.prepare, str(self.repo), str(self.storage), self.SID, "api", base
        )

        # Parent path occupied by a regular file must raise sanitized GitError (not raw FileExistsError)
        blocked_storage = self.tmp_root / "blocked-storage"
        blocked_storage.mkdir()
        (blocked_storage / self.SID).write_text("not-a-dir", encoding="utf-8")
        self._assert_sanitized_git_error(
            gitflow.prepare, str(self.repo), str(blocked_storage), self.SID, "api", new_head
        )

    def test_validate_rejects_foreign_repo_branch_change_detached_and_redirects(self) -> None:
        base = gitflow.baseline(str(self.repo))
        wt_str, _ = gitflow.prepare(str(self.repo), str(self.storage), self.SID, "api", base)
        wt = Path(wt_str)

        # Missing worktree
        self._assert_sanitized_git_error(
            gitflow.validate, str(self.repo), str(self.storage), self.SID, "missing"
        )

        # Standalone repo placed at expected path with matching branch name (different git common dir)
        rogue = self.storage / self.SID / "rogue"
        self._init_repo(rogue)
        _run_git(rogue, "checkout", "-q", "-b", f"swarm/{self.SID}/rogue")
        self._assert_sanitized_git_error(
            gitflow.validate, str(self.repo), str(self.storage), self.SID, "rogue"
        )

        # Worktree from another repository with matching branch name
        other_repo = self.tmp_root / "foreign-repo"
        other_base = self._init_repo(other_repo)
        gitflow.prepare(str(other_repo), str(self.storage), self.SID, "foreign", other_base)
        self._assert_sanitized_git_error(
            gitflow.validate, str(self.repo), str(self.storage), self.SID, "foreign"
        )

        # Detached HEAD
        _run_git(wt, "checkout", "-q", "--detach", "HEAD")
        self._assert_sanitized_git_error(
            gitflow.validate, str(self.repo), str(self.storage), self.SID, "api"
        )

        # Switched to wrong branch
        _run_git(wt, "checkout", "-q", "-b", "wrong-branch")
        self._assert_sanitized_git_error(
            gitflow.validate, str(self.repo), str(self.storage), self.SID, "api"
        )
        _run_git(wt, "checkout", "-q", f"swarm/{self.SID}/api")
        self.assertEqual(gitflow.validate(str(self.repo), str(self.storage), self.SID, "api"), wt_str)

        # Directory redirection (junction/symlink) at worktree path or storage root must raise GitError
        redir_storage = self.tmp_root / "redir-storage"
        self._make_dir_redirect(self.storage, redir_storage)
        self._assert_sanitized_git_error(
            gitflow.validate, str(self.repo), str(redir_storage), self.SID, "api"
        )

        wt_alias = self.storage / self.SID / "alias"
        self._make_dir_redirect(wt, wt_alias)
        self._assert_sanitized_git_error(
            gitflow.validate, str(self.repo), str(self.storage), self.SID, "alias"
        )

    # ------------------------------------------------------------------
    # submit()
    # ------------------------------------------------------------------

    def test_submit_accepts_clean_change_and_rejects_empty_dirty_or_rewritten_history(self) -> None:
        base = gitflow.baseline(str(self.repo))
        wt_str, _ = gitflow.prepare(str(self.repo), str(self.storage), self.SID, "api", base)
        wt = Path(wt_str)

        # No commits yet -> empty diff
        self._assert_sanitized_git_error(
            gitflow.submit, str(self.repo), str(self.storage), self.SID, "api", base
        )

        # --allow-empty commit -> still empty diff relative to base
        _run_git(wt, "commit", "--allow-empty", "-q", "-m", "noop")
        self._assert_sanitized_git_error(
            gitflow.submit, str(self.repo), str(self.storage), self.SID, "api", base
        )

        # Add file then delete it in next commit -> net zero diff relative to base
        self._commit_file(wt, "temp.txt", "temp\n", "add temp")
        (wt / "temp.txt").unlink()
        _run_git(wt, "add", "-A")
        _run_git(wt, "commit", "-q", "-m", "remove temp")
        self._assert_sanitized_git_error(
            gitflow.submit, str(self.repo), str(self.storage), self.SID, "api", base
        )

        # Real committed change succeeds
        sha = self._commit_file(wt, "api.py", "VALUE = 1\n", "implement api")
        self.assertEqual(
            gitflow.submit(str(self.repo), str(self.storage), self.SID, "api", base),
            sha,
        )

        # Dirty untracked file in worktree rejected
        (wt / "scratch.txt").write_text("wip\n", encoding="utf-8")
        self._assert_sanitized_git_error(
            gitflow.submit, str(self.repo), str(self.storage), self.SID, "api", base
        )
        (wt / "scratch.txt").unlink()

        # Rewritten history not containing base rejected
        _run_git(wt, "checkout", "--orphan", "temp-orphan")
        _run_git(wt, "rm", "-rfq", ".")
        self._commit_file(wt, "orphan.py", "ORPHAN = True\n", "orphan root")
        _run_git(wt, "branch", "-f", f"swarm/{self.SID}/api", "HEAD")
        _run_git(wt, "checkout", "-q", f"swarm/{self.SID}/api")
        self._assert_sanitized_git_error(
            gitflow.submit, str(self.repo), str(self.storage), self.SID, "api", base
        )

    # ------------------------------------------------------------------
    # integrate() & check_candidate()
    # ------------------------------------------------------------------

    def test_integrate_sorted_merge_rework_and_check_candidate(self) -> None:
        base = gitflow.baseline(str(self.repo))
        wt_z_str, _ = gitflow.prepare(str(self.repo), str(self.storage), self.SID, "z-web", base)
        wt_a_str, _ = gitflow.prepare(str(self.repo), str(self.storage), self.SID, "a-api", base)
        wt_z, wt_a = Path(wt_z_str), Path(wt_a_str)

        sha_z1 = self._commit_file(wt_z, "web.txt", "web v1\n", "web v1")
        sha_a1 = self._commit_file(wt_a, "api.txt", "api v1\n", "api v1")

        # Pass unsorted dict; must merge sorted by member name (a-api first, then z-web)
        cand_sha1 = gitflow.integrate(
            str(self.repo),
            str(self.storage),
            self.SID,
            base,
            {"z-web": sha_z1, "a-api": sha_a1},
        )
        cand = self.storage / self.SID / "candidate"
        self.assertTrue(cand.is_dir())
        self.assertTrue(gitflow.check_candidate(str(self.repo), str(self.storage), self.SID, cand_sha1))

        # Main repo must remain completely untouched at base
        self.assertEqual(gitflow.baseline(str(self.repo)), base)
        self.assertFalse((self.repo / "api.txt").exists())
        self.assertFalse((self.repo / "web.txt").exists())

        # Verify merge commit order in candidate history (newest first: z-web, then a-api)
        subjects = _git_out(cand, "log", "--first-parent", "--format=%s", f"{base}..HEAD").splitlines()
        self.assertEqual(
            subjects,
            [f"Integrate z-web for {self.SID}", f"Integrate a-api for {self.SID}"],
        )
        self.assertEqual((cand / "api.txt").read_text(encoding="utf-8"), "api v1\n")
        self.assertEqual((cand / "web.txt").read_text(encoding="utf-8"), "web v1\n")

        # Round 2 (rework): a-api adds a follow-up commit; candidate is preserved and updated
        sha_a2 = self._commit_file(wt_a, "api.txt", "api v2\n", "api v2 rework")
        # Stale SHA from round 1 must be rejected
        self._assert_sanitized_git_error(
            gitflow.integrate, str(self.repo), str(self.storage), self.SID, base, {"a-api": sha_a1}
        )

        cand_sha2 = gitflow.integrate(
            str(self.repo),
            str(self.storage),
            self.SID,
            base,
            {"a-api": sha_a2},
        )
        self.assertNotEqual(cand_sha2, cand_sha1)
        self.assertEqual((cand / "api.txt").read_text(encoding="utf-8"), "api v2\n")
        self.assertEqual((cand / "web.txt").read_text(encoding="utf-8"), "web v1\n")
        # Previous candidate SHA must be an ancestor of the new candidate SHA
        _run_git(cand, "merge-base", "--is-ancestor", cand_sha1, cand_sha2)

        # check_candidate detects HEAD SHA change
        self.assertTrue(gitflow.check_candidate(str(self.repo), str(self.storage), self.SID, cand_sha2))
        self.assertFalse(gitflow.check_candidate(str(self.repo), str(self.storage), self.SID, cand_sha1))

        # check_candidate detects dirty tracked edit
        (cand / "api.txt").write_text("tampered\n", encoding="utf-8")
        self.assertFalse(gitflow.check_candidate(str(self.repo), str(self.storage), self.SID, cand_sha2))
        _run_git(cand, "checkout", "--", "api.txt")
        self.assertTrue(gitflow.check_candidate(str(self.repo), str(self.storage), self.SID, cand_sha2))

        # check_candidate detects untracked file even when status.showUntrackedFiles=no
        _run_git(self.repo, "config", "--local", "status.showUntrackedFiles", "no")
        (cand / "extra.tmp").write_text("untracked\n", encoding="utf-8")
        self.assertFalse(gitflow.check_candidate(str(self.repo), str(self.storage), self.SID, cand_sha2))
        (cand / "extra.tmp").unlink()
        self.assertTrue(gitflow.check_candidate(str(self.repo), str(self.storage), self.SID, cand_sha2))

        # Direct commit in candidate changes HEAD -> check_candidate returns False
        self._commit_file(cand, "manual.txt", "manual\n", "manual tamper")
        self.assertFalse(gitflow.check_candidate(str(self.repo), str(self.storage), self.SID, cand_sha2))

        # Invalid SHA format raises sanitized GitError
        self._assert_sanitized_git_error(
            gitflow.check_candidate, str(self.repo), str(self.storage), self.SID, "not-a-valid-sha"
        )

    def test_integrate_rejects_invalid_heads_and_changed_main_baseline(self) -> None:
        base = gitflow.baseline(str(self.repo))
        wt_str, _ = gitflow.prepare(str(self.repo), str(self.storage), self.SID, "api", base)
        sha = self._commit_file(Path(wt_str), "api.txt", "ok\n", "api change")

        # Empty heads or candidate key forbidden
        self._assert_sanitized_git_error(
            gitflow.integrate, str(self.repo), str(self.storage), self.SID, base, {}
        )
        self._assert_sanitized_git_error(
            gitflow.integrate,
            str(self.repo),
            str(self.storage),
            self.SID,
            base,
            {"candidate": sha},
        )

        # Main repo advances -> base mismatch rejected
        self._commit_file(self.repo, "main-only.txt", "moved\n", "move main")
        self._assert_sanitized_git_error(
            gitflow.integrate,
            str(self.repo),
            str(self.storage),
            self.SID,
            base,
            {"api": sha},
        )

    def test_integrate_conflict_stops_and_aborts_cleanly(self) -> None:
        base = gitflow.baseline(str(self.repo))
        wt_a_str, _ = gitflow.prepare(str(self.repo), str(self.storage), self.SID, "a-api", base)
        wt_b_str, _ = gitflow.prepare(str(self.repo), str(self.storage), self.SID, "b-web", base)

        sha_a = self._commit_file(Path(wt_a_str), "shared.txt", "api-line\nbase-2\nbase-3\n", "api edit")
        sha_b = self._commit_file(Path(wt_b_str), "shared.txt", "web-line\nbase-2\nbase-3\n", "web edit")

        self._assert_sanitized_git_error(
            gitflow.integrate,
            str(self.repo),
            str(self.storage),
            self.SID,
            base,
            {"b-web": sha_b, "a-api": sha_a},
        )

        cand = self.storage / self.SID / "candidate"
        merge_head = Path(_git_out(cand, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"))
        self.assertFalse(merge_head.exists(), "Conflict merge must be aborted")
        self.assertEqual(_git_out(cand, "status", "--porcelain", "--untracked-files=all"), "")
        # a-api succeeded before b-web conflicted, and candidate stays clean at a-api merge commit
        self.assertEqual((cand / "shared.txt").read_text(encoding="utf-8"), "api-line\nbase-2\nbase-3\n")
        cand_head = _git_out(cand, "rev-parse", "HEAD")
        self.assertTrue(gitflow.check_candidate(str(self.repo), str(self.storage), self.SID, cand_head))

    def test_integrate_does_not_abort_dirty_or_preexisting_merge_candidate(self) -> None:
        base = gitflow.baseline(str(self.repo))
        wt_a_str, _ = gitflow.prepare(str(self.repo), str(self.storage), self.SID, "a-api", base)
        wt_a = Path(wt_a_str)
        sha_a1 = self._commit_file(wt_a, "api.txt", "v1\n", "api v1")
        gitflow.integrate(str(self.repo), str(self.storage), self.SID, base, {"a-api": sha_a1})

        cand = self.storage / self.SID / "candidate"
        sha_a2 = self._commit_file(wt_a, "api.txt", "v2\n", "api v2")

        # 1. Dirty candidate must be refused before attempting merge; user edits remain intact
        (cand / "api.txt").write_text("local-uncommitted\n", encoding="utf-8")
        self._assert_sanitized_git_error(
            gitflow.integrate, str(self.repo), str(self.storage), self.SID, base, {"a-api": sha_a2}
        )
        self.assertEqual((cand / "api.txt").read_text(encoding="utf-8"), "local-uncommitted\n")
        _run_git(cand, "checkout", "--", "api.txt")

        # 2. Pre-existing MERGE_HEAD (clean status from --no-commit empty-diff merge) must NOT be aborted
        _run_git(wt_a, "commit", "--allow-empty", "-q", "-m", "empty follow-up")
        sha_a3 = _git_out(wt_a, "rev-parse", "HEAD")
        _run_git(cand, "merge", "--no-commit", "--no-ff", sha_a2)
        _run_git(cand, "commit", "-q", "-m", "finish a2")
        _run_git(cand, "merge", "--no-commit", "--no-ff", sha_a3)
        merge_head = Path(_git_out(cand, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"))
        self.assertTrue(merge_head.exists())

        self._assert_sanitized_git_error(
            gitflow.integrate, str(self.repo), str(self.storage), self.SID, base, {"a-api": sha_a3}
        )
        self.assertTrue(
            merge_head.exists(),
            "integrate() must not abort a pre-existing MERGE_HEAD on candidate",
        )

    def test_integrate_fails_cleanly_without_git_identity(self) -> None:
        no_id_repo = self.tmp_root / "no-id-repo"
        self._init_repo(no_id_repo, with_commit=False, with_identity=False)
        # Some runners supply an identity or let Git infer it from the host.
        # setUp's environment patch restores these variables after the test.
        for key in ("GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"):
            os.environ.pop(key, None)
        _run_git(no_id_repo, "config", "--local", "user.useConfigOnly", "true")
        (no_id_repo / "README.md").write_text("init\n", encoding="utf-8")
        _run_git(no_id_repo, "add", "README.md")
        _run_git(
            no_id_repo,
            "-c",
            "user.name=Init",
            "-c",
            "user.email=init@example.invalid",
            "commit",
            "-q",
            "-m",
            "init",
        )
        base = gitflow.baseline(str(no_id_repo))
        wt_str, _ = gitflow.prepare(str(no_id_repo), str(self.storage), self.SID, "api", base)
        wt = Path(wt_str)
        (wt / "feat.txt").write_text("feat\n", encoding="utf-8")
        _run_git(wt, "add", "feat.txt")
        _run_git(
            wt,
            "-c",
            "user.name=Worker",
            "-c",
            "user.email=worker@example.invalid",
            "commit",
            "-q",
            "-m",
            "feat",
        )
        sha = gitflow.submit(str(no_id_repo), str(self.storage), self.SID, "api", base)

        self._assert_sanitized_git_error(
            gitflow.integrate, str(no_id_repo), str(self.storage), self.SID, base, {"api": sha}
        )
        cand = self.storage / self.SID / "candidate"
        merge_head = Path(_git_out(cand, "rev-parse", "--path-format=absolute", "--git-path", "MERGE_HEAD"))
        self.assertFalse(merge_head.exists())
        self.assertEqual(_git_out(cand, "status", "--porcelain", "--untracked-files=all"), "")

    # ------------------------------------------------------------------
    # diff()
    # ------------------------------------------------------------------

    def test_diff_includes_committed_and_working_changes_utf8_and_24k_cap(self) -> None:
        base = gitflow.baseline(str(self.repo))
        wt_str, _ = gitflow.prepare(str(self.repo), str(self.storage), self.SID, "api", base)
        wt = Path(wt_str)

        # Committed UTF-8 + non-UTF-8 raw bytes (must never fail with GBK/UnicodeDecodeError)
        self._commit_file(wt, "utf8.txt", "中文测试内容\n", "add utf8")
        self._commit_file(wt, "raw.txt", b"header\n\x80\xff\xfeinvalid-utf8\n", "add raw bytes")

        # Also add uncommitted tracked change & untracked file
        (wt / "README.md").write_text("# Demo\nline1\nuncommitted-edit\n", encoding="utf-8")
        (wt / "note.tmp").write_text("untracked\n", encoding="utf-8")

        res = gitflow.diff(str(self.repo), str(self.storage), self.SID, "api", base)
        self.assertEqual(set(res.keys()), {"status", "diff"})
        self.assertIn(f"swarm/{self.SID}/api", res["status"])
        self.assertIn("README.md", res["status"])
        self.assertIn("note.tmp", res["status"])
        self.assertIn("中文测试内容", res["diff"])
        self.assertIn("uncommitted-edit", res["diff"])
        self.assertLessEqual(len(res["diff"]), 24000)

        # Large committed diff must be capped at 24000 characters
        (wt / "note.tmp").unlink()
        _run_git(wt, "checkout", "--", "README.md")
        huge_body = "".join(f"line-{i:05d}-{'x' * 80}\n" for i in range(600))
        self._commit_file(wt, "huge.txt", huge_body, "add huge file")
        res_huge = gitflow.diff(str(self.repo), str(self.storage), self.SID, "api", base)
        self.assertEqual(len(res_huge["diff"]), 24000)

        # Invalid base SHA raises sanitized GitError
        self._assert_sanitized_git_error(
            gitflow.diff, str(self.repo), str(self.storage), self.SID, "api", "bad-sha"
        )


if __name__ == "__main__":
    unittest.main()
