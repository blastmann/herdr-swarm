"""Local-only, fast fail Git flow. No operation merges back, resets or removes a worktree."""
from pathlib import Path
import os
import re
import subprocess

from registry import Refused, local_path as checked_path, same_location


class GitError(RuntimeError):
    pass


def local_path(path):
    try:
        return checked_path(path)
    except (OSError, Refused) as exc:
        raise GitError("工作区路径不可用或经过重定向") from exc


def ensure(test, reason):
    if not test:
        raise GitError(reason)


def git(cwd, *argv, payload=None):
    # Never inherit a different checkout or index from the caller.
    env = {k: v for k, v in os.environ.items()
           if k.upper() not in {"GIT_DIR","GIT_WORK_TREE","GIT_COMMON_DIR","GIT_INDEX_FILE",
                                "GIT_OBJECT_DIRECTORY","GIT_ALTERNATE_OBJECT_DIRECTORIES"}}
    env.update(GIT_TERMINAL_PROMPT="0", GIT_MERGE_AUTOEDIT="no")
    try:
        out = subprocess.run(["git", "--no-optional-locks", *argv], cwd=cwd,
                             stdin=subprocess.DEVNULL if payload is None else None, input=payload, capture_output=True, env=env, timeout=90,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise GitError("Git 执行未确认，请检查工作区") from exc
    ensure(out.returncode == 0, f"Git {argv[0]} 未成功，请在本地核对仓库与身份配置")
    return out.stdout.decode("utf-8", errors="replace").rstrip("\r\n")


def root_dir(root):
    path = local_path(Path(root))
    ensure(same_location(path, local_path(Path(git(path,"rev-parse","--show-toplevel")))),
           "只允许已注册的仓库顶层")
    common = local_path(Path(git(path,"rev-parse","--path-format=absolute","--git-common-dir")))
    ensure(same_location(common, local_path(path / ".git")), "须注册原始主仓库，禁止外部 Git 目录")
    return path


def is_clean(cwd):
    gitdir = local_path(Path(git(cwd, "rev-parse", "--absolute-git-dir")))
    pending = ("MERGE_HEAD", "REVERT_HEAD", "CHERRY_PICK_HEAD", "rebase-merge", "rebase-apply", "sequencer")
    return not (any((gitdir / item).exists() for item in pending) or
                git(cwd, "status", "--porcelain", "--untracked-files=all"))


def clean(cwd):
    ensure(is_clean(cwd), "存在未提交变更或未结束的 Git 操作，请先选择干净基线")


def baseline(root):
    path = root_dir(root)
    clean(path)
    return git(path,"rev-parse","--verify","HEAD")


def target(storage, sid, name):
    ensure(re.fullmatch(r"sw-[0-9a-f]{8}(?:-a[1-9][0-9]*)?",sid) and re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,23}",name),
           "工作区标识无效")
    ensure(not re.fullmatch(r"con|prn|aux|nul|com\d|lpt\d",name), "名称保留")
    return local_path(Path(storage) / sid / name), f"swarm/{sid}/{name}"


def commit(sha):
    ensure(re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})",sha), "无效提交")
    return sha


def validate(root, storage, sid, name):
    path, branch = target(storage,sid,name)
    top = root_dir(root)
    ensure(path.is_dir() and same_location(local_path(Path(git(path,"rev-parse","--show-toplevel"))),path),
           "找不到受管 worktree")
    common = local_path(Path(git(path,"rev-parse","--path-format=absolute","--git-common-dir")))
    ensure(same_location(common, top / ".git") and git(path,"symbolic-ref","HEAD") == "refs/heads/" + branch,
           "工作区不属于指定项目或分支已改变")
    return str(path)


def prepare(root, storage, sid, name, base, seed=None):
    path, branch = target(storage,sid,name)
    ensure(not path.exists(), "工作区路径已被占用")
    ensure(baseline(root) == commit(base), "原项目基线已改变")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise GitError("无法建立工作区目录") from exc
    git(root,"merge-base","--is-ancestor",base,commit(seed or base))
    git(root,"worktree","add","-b",branch,str(path),seed or base)
    return validate(root,storage,sid,name), branch


def fork_seed(root,base,head):
    """Build a new immutable tree with the baseline knowledge directory, without touching any index."""
    git(root,"merge-base","--is-ancestor",commit(base),commit(head))
    before = git(root,"ls-tree","-z",base,"--",".swarm")
    after = git(root,"ls-tree","-z",head,"--",".swarm")
    if before==after:
        return head
    entries = git(root,"ls-tree","-z",head)
    ensure("\ufffd" not in entries+before,"文件名无法安全转换")
    records = [s for s in entries.split("\0") if s and s.split("\t",1)[1]!=".swarm"]
    content = "".join(s+"\0" for s in records)+before
    tree = git(root,"mktree","-z",payload=content.encode("utf-8"))
    return git(root,"commit-tree",tree,"-p",base,"-m","Fork checkpoint without provisional knowledge")


def submit(root, storage, sid, name, base):
    path = validate(root,storage,sid,name)
    clean(path)
    head = git(path,"rev-parse","HEAD")
    git(path,"merge-base","--is-ancestor",commit(base),head)
    ensure(not git(path,"diff","--name-only",base,head,"--",".swarm"),"知识目录仅由候选集成步骤写入")
    ensure(git(path,"diff","--name-only",base,head,"--"), "缺少有效代码变更")
    return head


def integrate(root, storage, sid, base, heads):
    ensure(baseline(root) == commit(base), "原项目基线已改变")
    ensure(heads and "candidate" not in heads, "缺少可合并的分支")
    for name, sha in heads.items():
        ensure(submit(root,storage,sid,name,base) == commit(sha), "指定提交已过期")
    if target(storage,sid,"candidate")[0].exists():
        cwd = validate(root,storage,sid,"candidate")
    else:
        cwd, _ = prepare(root,storage,sid,"candidate",base)
    clean(cwd)
    git(cwd,"merge-base","--is-ancestor",base,"HEAD")
    for name, sha in sorted(heads.items()):
        clean(cwd)
        try:
            git(cwd,"merge","--no-edit","--no-ff","-m",f"Integrate {name} for {sid}",sha)
        except GitError as exc:
            if Path(git(cwd,"rev-parse","--path-format=absolute","--git-path","MERGE_HEAD")).exists():
                git(cwd,"merge","--abort")
            raise GitError("候选合并失败，请检查冲突和 Git 提交配置") from exc
    clean(cwd)
    return git(cwd,"rev-parse","HEAD")


def check_candidate(root, storage, sid, sha):
    cwd = validate(root,storage,sid,"candidate")
    return git(cwd,"rev-parse","HEAD") == commit(sha) and is_clean(cwd)


def diff(root, storage, sid, name, base):
    cwd = validate(root,storage,sid,name)
    return {"status":git(cwd,"status","--short","--branch","--untracked-files=all"),
            "diff":git(cwd,"diff","--no-ext-diff","--no-textconv",commit(base),"--")[:24000]}
