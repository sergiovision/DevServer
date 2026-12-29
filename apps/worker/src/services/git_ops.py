"""Git worktree management and pull-request creation.

Every task gets its own worktree from the repo's shared bare clone, so tasks
on one repo can run in parallel. Which tasks may is decided by
``services.repo_lock``, not here.
"""

import asyncio
import logging
import os
import re
import shutil
from urllib.parse import urlsplit
from weakref import WeakValueDictionary

import httpx

from config import settings
from services import proc as proc_util

logger = logging.getLogger(__name__)


def _detect_provider(clone_url: str, provider: str | None) -> str:
    """Resolve the git-host provider for a repo.

    An explicit ``provider`` ('gitea' | 'github' | 'local') wins. When it
    is missing or unrecognised the host of the clone URL is sniffed so a
    github.com repo always behaves correctly even if the column was never
    set. 'local' is never sniffed — it must be explicit (local repos have
    no clone URL at all).
    """
    if provider:
        p = provider.strip().lower()
        if p in ("gitea", "github", "local"):
            return p
    host = (urlsplit(clone_url).hostname or "").lower()
    if host == "github.com" or host.endswith(".github.com"):
        return "github"
    return "gitea"


def _resolve_token(repo_token: str | None, provider: str) -> str:
    """Pick the token for a repo without leaking one provider's into another.

    A per-repo token always wins. The global fallback is provider-specific:
    GitHub never falls back to ``settings.gitea_token`` (GitHub would reject
    it with a misleading "Invalid username or token" error). Local repos
    need no auth at all.
    """
    if provider == "local":
        return ""
    if repo_token:
        return repo_token
    if provider == "github":
        return settings.github_token or ""
    return settings.gitea_token or ""


def _parse_owner_repo(clone_url: str) -> tuple[str, str]:
    """Best-effort (owner, repo) extraction from an HTTPS clone URL."""
    path = urlsplit(clone_url).path.strip("/")
    if path.endswith(".git"):
        path = path[:-4]
    parts = [p for p in path.split("/") if p]
    if len(parts) >= 2:
        return parts[-2], parts[-1]
    return "", (parts[-1] if parts else "")


#: Per-operation timeouts. Every git call must pick one, so a hung remote or a
#: stuck index lock can never stall a task forever.
LOCAL_GIT_TIMEOUT = 120.0  # status, commit, checkout, reset, ...
NETWORK_GIT_TIMEOUT = 900.0  # clone, fetch, push — large repos on slow links


class GitTimeoutError(RuntimeError):
    """A git command exceeded its timeout and was killed."""


class CommitFailedError(RuntimeError):
    """Pending changes could not be committed (hook, identity, lock file)."""


class DeliveryError(RuntimeError):
    """Finished work could not be handed over to the remote."""


async def _run(cmd: list[str], cwd: str | None = None, *, timeout: float) -> tuple[int, str, str]:
    """Run a git subprocess, return (returncode, stdout, stderr).

    Raises :class:`GitTimeoutError` when ``timeout`` seconds pass first.
    """
    env = {**os.environ}
    if settings.git_ssl_no_verify:
        env["GIT_SSL_NO_VERIFY"] = "true"
    try:
        rc, stdout, stderr = await proc_util.run(cmd, cwd=cwd, env=env, timeout=timeout)
    except TimeoutError as exc:
        raise GitTimeoutError(f"{' '.join(cmd[:4])} timed out after {timeout:.0f}s") from exc
    return rc, stdout.decode(), stderr.decode()


def _auth_url(clone_url: str, token: str, provider: str = "gitea") -> str:
    """Inject a token into an HTTPS clone URL using the provider's scheme.

    Gitea accepts ``token:<pat>@host`` — any username works because the
    token is validated as the password. GitHub rejects that form
    ("Password authentication is not supported for Git operations") and
    expects the token under a recognised username. ``x-access-token`` is
    the username GitHub itself uses for App/installation tokens and it
    also works for classic and fine-grained PATs, so it is the single
    form that works for every GitHub token type.
    """
    if not token or not clone_url.startswith("https://"):
        return clone_url
    userinfo = f"x-access-token:{token}" if provider == "github" else f"token:{token}"
    return clone_url.replace("https://", f"https://{userinfo}@", 1)


def _without_credentials(message: str) -> str:
    """Strip ``user:token@`` from URLs git quotes in its error messages."""
    return re.sub(r"://[^/@\s]+@", "://", message)


# ── Worktrees ─────────────────────────────────────────────────────────────────
#
# One bare clone per repo (``.bare/{repo}``), shared by:
#
# - ``{WORKTREE_DIR}/{repo}/{task_key}`` — one worktree per task, on its own
#   ``agent/*`` branch, so tasks on one repo can run side by side;
# - ``{WORKTREE_DIR}/{repo}/.base`` — a detached checkout of the default branch
#   that the corpus index, the diagram and path lookups read.
#
# Remote branches are fetched into ``refs/remotes/origin/*``. Git refuses to
# fetch into a branch that some worktree has checked out, so mirroring them
# onto ``refs/heads/*`` would let one running task break every other fetch.

_BASE_DIR = ".base"
#: The last tip this worker pushed per branch; see :func:`_push_branch`.
_PUSHED_REFS = "refs/devserver/pushed"
_FETCH_REFSPEC = "+refs/heads/*:refs/remotes/origin/*"

#: Serialises changes to a repo's shared git dir within this worker.
_repo_guards: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()


def _repo_guard(repo_name: str) -> asyncio.Lock:
    guard = _repo_guards.get(repo_name)
    if guard is None:
        guard = _repo_guards[repo_name] = asyncio.Lock()
    return guard


def _bare_path(repo_name: str) -> str:
    return os.path.join(settings.bare_repo_dir, repo_name)


def worktrees_dir(repo_name: str) -> str:
    """The directory holding every checkout of the repo."""
    return os.path.join(settings.worktree_dir, repo_name)


def base_checkout_path(repo_name: str) -> str:
    """The repo's read-only checkout of the default branch."""
    return os.path.join(worktrees_dir(repo_name), _BASE_DIR)


def _safe_key(task_key: str) -> str:
    return task_key.replace(" ", "-").replace("/", "-").strip("-")


def task_worktree_path(repo_name: str, task_key: str) -> str:
    """The worktree that belongs to one task."""
    directory = _safe_key(task_key).lstrip(".") or "task"
    return os.path.join(worktrees_dir(repo_name), directory)


def task_branch(task_key: str) -> str:
    return f"agent/{_safe_key(task_key)}".lower()


async def _git(repo: str, *args: str, timeout: float = LOCAL_GIT_TIMEOUT) -> tuple[int, str, str]:
    return await _run(["git", "-C", repo, *args], timeout=timeout)


async def _git_checked(repo: str, *args: str) -> str:
    rc, out, err = await _git(repo, *args)
    if rc != 0:
        raise RuntimeError(f"git {' '.join(args[:3])} failed: {err.strip()}")
    return out


async def _ref_sha(repo: str, ref: str) -> str:
    """The commit ``ref`` names, or '' when it does not exist."""
    rc, out, _ = await _git(repo, "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}")
    return out.strip() if rc == 0 else ""


async def _is_ancestor(repo: str, ancestor: str, descendant: str) -> bool:
    rc, _, _ = await _git(repo, "merge-base", "--is-ancestor", ancestor, descendant)
    return rc == 0


async def _start_point(repo: str, default_branch: str) -> str:
    """The newest known default branch (the local ref until the first fetch)."""
    remote = f"refs/remotes/origin/{default_branch}"
    return remote if await _ref_sha(repo, remote) else f"refs/heads/{default_branch}"


async def _update_bare_repo(repo_name: str, auth_url: str, default_branch: str) -> tuple[bool, str]:
    """Clone the bare repo if missing, then fetch. Returns ``(cloned, fetch_error)``."""
    bare = _bare_path(repo_name)
    cloned = False
    if not os.path.isdir(bare):
        os.makedirs(os.path.dirname(bare), exist_ok=True)
        logger.info("Cloning bare repo %s", repo_name)
        rc, _, err = await _run(
            ["git", "clone", "--bare", auth_url, bare], timeout=NETWORK_GIT_TIMEOUT
        )
        if rc != 0:
            raise RuntimeError(f"git clone --bare failed: {_without_credentials(err)}")
        cloned = True
    await _adopt_legacy_checkout(repo_name)

    # The token may have changed since the clone.
    await _git(bare, "remote", "set-url", "origin", auth_url)
    await _git(bare, "config", "--replace-all", "remote.origin.fetch", _FETCH_REFSPEC)
    rc, _, err = await _git(bare, "fetch", "origin", "--prune", timeout=NETWORK_GIT_TIMEOUT)
    if rc != 0:
        return cloned, _without_credentials(err.strip()) or "git fetch failed"
    # Diffs, patches and counts name the plain default branch; keep it current.
    # No worktree has it checked out (the base checkout is detached).
    if await _ref_sha(bare, f"refs/remotes/origin/{default_branch}"):
        await _git(
            bare,
            "update-ref",
            f"refs/heads/{default_branch}",
            f"refs/remotes/origin/{default_branch}",
        )
    return cloned, ""


async def _adopt_legacy_checkout(repo_name: str) -> None:
    """Move the former per-repo worktree (``{repo}`` itself) to ``{repo}/.base``."""
    legacy = worktrees_dir(repo_name)
    if not os.path.isfile(os.path.join(legacy, ".git")):
        return
    logger.info("Moving the shared worktree of %s to %s", repo_name, _BASE_DIR)
    branch = await get_current_branch(legacy)
    if branch.startswith("agent/"):
        # A run the old layout never tidied up: keep its edits on its branch.
        try:
            await ensure_committed(legacy, branch.removeprefix("agent/"), "WIP")
        except CommitFailedError as exc:
            raise RuntimeError(
                f"Commit or discard the leftover edits in {legacy} first: {exc}"
            ) from exc
    parked = f"{legacy}.moving"
    os.rename(legacy, parked)
    os.makedirs(legacy)
    base = base_checkout_path(repo_name)
    os.rename(parked, base)
    await _git_checked(_bare_path(repo_name), "worktree", "repair", base)
    await _git_checked(base, "checkout", "--detach")


async def _configure_identity(checkout: str) -> None:
    await _git(checkout, "config", "user.email", settings.git_user_email)
    await _git(checkout, "config", "user.name", settings.git_user_name)


async def _sync_base_checkout(repo_name: str, default_branch: str) -> bool:
    """Create or refresh the base checkout; True when it was created."""
    bare, base = _bare_path(repo_name), base_checkout_path(repo_name)
    start = await _start_point(bare, default_branch)
    if not os.path.isdir(base):
        logger.info("Creating base checkout for %s at %s", repo_name, base)
        await _git(bare, "worktree", "prune")
        await _git_checked(bare, "worktree", "add", "--detach", base, start)
        return True
    await _git(base, "reset", "--hard")
    await _git_checked(base, "checkout", "--force", "--detach", start)
    await _git(base, "clean", "-fdx", "--exclude=.env")
    return False


async def sync_base_checkout(repo_name: str, default_branch: str) -> None:
    """Bring the base checkout to the newest fetched default branch."""
    async with _repo_guard(repo_name):
        await _sync_base_checkout(repo_name, default_branch)


async def setup_worktree(
    repo_name: str,
    clone_url: str,
    default_branch: str,
    task_key: str,
    gitea_token: str | None = None,
    *,
    provider: str | None = None,
    continuation: bool = False,
) -> tuple[str, str]:
    """Prepare the task's own worktree. Returns ``(worktree_path, branch_name)``.

    A task branch that already holds commits is resumed; otherwise the branch
    starts from the freshly fetched default branch. With ``continuation`` an
    existing worktree keeps its working-tree changes too, so the next session
    picks up exactly where the previous one stopped.
    """
    resolved_provider = _detect_provider(clone_url, provider)
    token = _resolve_token(gitea_token, resolved_provider)
    auth_url = _auth_url(clone_url, token, resolved_provider)
    bare = _bare_path(repo_name)
    path = task_worktree_path(repo_name, task_key)
    branch = task_branch(task_key)

    async with _repo_guard(repo_name):
        _, fetch_error = await _update_bare_repo(repo_name, auth_url, default_branch)
        if fetch_error:
            logger.warning("git fetch warning: %s", fetch_error)
        start = await _start_point(bare, default_branch)

        if os.path.isdir(path):
            if not continuation:
                # Leftovers of an earlier run; its commits are on the branch.
                await _git_checked(path, "reset", "--hard")
                await _git(path, "clean", "-fdx", "--exclude=.env")
                await _forget_deleted_branch(path, branch, start, fetched=not fetch_error)
            if await get_current_branch(path) != branch:
                await _git_checked(path, "checkout", *(await _checkout_args(path, branch, start)))
            # A reviewer may have pushed to the task branch. Refused (and left
            # alone) when the branches diverged or local edits are in the way.
            await _git(path, "merge", "--ff-only", f"refs/remotes/origin/{branch}")
            if not continuation and not await count_commits(path, base=start):
                await _git_checked(path, "reset", "--hard", start)
        else:
            await _git(bare, "worktree", "prune")
            if not continuation:
                await _forget_deleted_branch(bare, branch, start, fetched=not fetch_error)
            await _create_task_worktree(bare, path, branch, start)
            _copy_env_file(repo_name, path)

        await _configure_identity(path)
        await _hide_generated_lock_files(path)

    logger.info("Worktree ready: %s on branch %s", path, branch)
    return path, branch


async def _checkout_args(path: str, branch: str, start: str) -> list[str]:
    if await _ref_sha(path, f"refs/heads/{branch}"):
        return [branch]
    return ["--no-track", "-b", branch, start]


async def _forget_deleted_branch(repo: str, branch: str, start: str, *, fetched: bool) -> None:
    """Drop a local task branch whose pushed copy is gone from the remote.

    That is a merged (or discarded) pull request: a new run of the task starts
    over from the default branch. Commits that were never pushed are kept.
    """
    pushed = await _ref_sha(repo, f"{_PUSHED_REFS}/{branch}")
    if not fetched or not pushed or await _ref_sha(repo, f"refs/remotes/origin/{branch}"):
        return
    if await _ref_sha(repo, f"refs/heads/{branch}") != pushed:
        return
    if await get_current_branch(repo) == branch:
        await _git_checked(repo, "checkout", "--detach", start)
    await _git_checked(repo, "branch", "-D", branch)
    await _git(repo, "update-ref", "-d", f"{_PUSHED_REFS}/{branch}")


async def _create_task_worktree(bare: str, path: str, branch: str, start: str) -> None:
    local, remote = f"refs/heads/{branch}", f"refs/remotes/origin/{branch}"
    if await _ref_sha(bare, remote) and (
        not await _ref_sha(bare, local) or await _is_ancestor(bare, local, remote)
    ):
        await _git_checked(bare, "branch", "--force", "--no-track", branch, remote)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if await _ref_sha(bare, local) and await count_commits(bare, base=start, head=local):
        await _git_checked(bare, "worktree", "add", path, branch)
        logger.info("Resuming task branch %s", branch)
    else:
        await _git_checked(bare, "worktree", "add", "--no-track", "-B", branch, path, start)


def _copy_env_file(repo_name: str, path: str) -> None:
    """Give a new worktree the ``.env`` an operator keeps in the base checkout."""
    source, target = os.path.join(base_checkout_path(repo_name), ".env"), os.path.join(path, ".env")
    if os.path.isfile(source) and not os.path.exists(target):
        shutil.copy2(source, target)


async def _hide_generated_lock_files(path: str) -> None:
    """Keep ``dotnet restore`` from dirtying the index with its lock files."""
    _, out, _ = await _git(path, "ls-files", "--", "**/packages.lock.json", "packages.lock.json")
    lock_files = [line for line in out.splitlines() if line.strip()]
    if lock_files:
        await _git(path, "update-index", "--skip-worktree", *lock_files)


async def remove_task_worktree(repo_name: str, task_key: str) -> bool:
    """Delete a task's worktree; its branch and commits stay in the bare repo."""
    path = task_worktree_path(repo_name, task_key)
    if not os.path.isdir(path):
        return False
    async with _repo_guard(repo_name):
        rc, _, err = await _git(
            _bare_path(repo_name), "worktree", "remove", "--force", "--force", path
        )
    if rc != 0:
        logger.warning("Could not remove worktree %s: %s", path, err.strip())
        return False
    return True


async def refresh_repo(
    repo_name: str,
    clone_url: str,
    default_branch: str,
    gitea_token: str | None = None,
    provider: str | None = None,
) -> dict:
    """Clone or fetch the bare repo and refresh the base checkout.

    Returns a status dict with keys: ok, message, cloned, fetched.
    """
    resolved_provider = _detect_provider(clone_url, provider)
    token = _resolve_token(gitea_token, resolved_provider)
    auth_url = _auth_url(clone_url, token, resolved_provider)
    async with _repo_guard(repo_name):
        try:
            cloned, fetch_error = await _update_bare_repo(repo_name, auth_url, default_branch)
            if fetch_error:
                return {"ok": False, "message": f"git fetch failed: {fetch_error}"}
            created = await _sync_base_checkout(repo_name, default_branch)
            await _configure_identity(base_checkout_path(repo_name))
        except (RuntimeError, OSError) as exc:
            return {"ok": False, "message": str(exc)}

    action = "cloned" if cloned or created else "fetched"
    logger.info("Refresh complete for %s (%s)", repo_name, action)
    return {
        "ok": True,
        "message": f"Repository {action} successfully",
        "cloned": cloned or created,
        "fetched": True,
    }


# ── Local repos (provider='local') ────────────────────────────────────────────
#
# A local repo is defined by a folder on the worker host that already holds
# a git checkout (``repos.gitea_url`` stores the path — the UI labels the
# field "Local Root Folder"). There is no remote, no clone, no bare repo and
# no per-repo worktree copy: the agent runs git commands directly inside the
# operator's folder. Nothing is ever pushed, and the folder is never
# hard-reset or cleaned — it belongs to the operator.


def is_local_provider(provider: str | None) -> bool:
    """True when the repo is a local-folder repo (provider='local')."""
    return (provider or "").strip().lower() == "local"


def resolve_local_root(local_root: str | None) -> str:
    """Normalise the Local Root Folder path. Raises on an empty value."""
    path = os.path.expanduser((local_root or "").strip())
    if not path:
        raise RuntimeError(
            "Local repo has no Local Root Folder configured (set it on the repository form)"
        )
    return os.path.abspath(path)


async def _assert_local_git_repo(local_root: str) -> None:
    if not os.path.isdir(local_root):
        raise RuntimeError(f"Local Root Folder does not exist: {local_root}")
    rc, out, err = await _run(
        ["git", "-C", local_root, "rev-parse", "--is-inside-work-tree"],
        timeout=LOCAL_GIT_TIMEOUT,
    )
    if rc != 0 or out.strip() != "true":
        raise RuntimeError(
            f"Local Root Folder is not a git repository: {local_root}"
            + (f" ({err.strip()})" if err.strip() else "")
        )


async def get_current_branch(repo_path: str) -> str:
    """Name of the currently checked-out branch ('' on detached HEAD/error)."""
    rc, out, _ = await _run(
        ["git", "-C", repo_path, "rev-parse", "--abbrev-ref", "HEAD"],
        timeout=LOCAL_GIT_TIMEOUT,
    )
    branch = out.strip() if rc == 0 else ""
    return "" if branch == "HEAD" else branch


async def setup_local_repo(
    local_root: str,
    task_key: str,
    git_flow: str,
    *,
    continuation: bool = False,
) -> tuple[str, str]:
    """Prepare a local-folder repo for a task. Returns (root_path, branch_name).

    Unlike :func:`setup_worktree` this NEVER clones, fetches, resets or
    cleans — the folder is the operator's own checkout.

    - ``git_flow='untracked'``: leave the repo exactly as it is; the agent
      only edits files and nothing is ever committed. The returned branch
      name is the currently checked-out branch (informational only).
    - ``git_flow='patch'``: check out a local ``agent/{task_key}`` branch
      from the current HEAD; the agent commits there and patches are
      exported. Requires a clean working tree, otherwise the operator's own
      uncommitted changes would be swept into the agent's commits.
    """
    root = resolve_local_root(local_root)
    await _assert_local_git_repo(root)

    current_branch = await get_current_branch(root)

    if git_flow == "untracked":
        logger.info(
            "Local repo ready (untracked flow): %s on %s",
            root,
            current_branch or "detached HEAD",
        )
        return root, current_branch or "HEAD"

    branch_name = task_branch(task_key)

    rc_branch, _, _ = await _run(
        ["git", "-C", root, "rev-parse", "--verify", branch_name],
        timeout=LOCAL_GIT_TIMEOUT,
    )
    branch_exists = rc_branch == 0

    # Refuse to start on a dirty tree — `git add -A` after the run would
    # otherwise swallow the operator's own work into the agent's commit.
    # Continuation is exempt: leftover changes there are the agent's own.
    if not continuation and not (branch_exists and current_branch == branch_name):
        rc, status_out, _ = await _run(
            ["git", "-C", root, "status", "--porcelain"], timeout=LOCAL_GIT_TIMEOUT
        )
        if status_out.strip():
            raise RuntimeError(
                f"Local repo {root} has uncommitted changes. Commit or stash "
                "them first, or use the 'Untracked changes' git flow."
            )

    if branch_exists:
        if current_branch != branch_name:
            rc, _, err = await _run(
                ["git", "-C", root, "checkout", branch_name], timeout=LOCAL_GIT_TIMEOUT
            )
            if rc != 0:
                raise RuntimeError(f"git checkout {branch_name} failed in {root}: {err.strip()}")
        logger.info("Local repo ready (resumed branch): %s on %s", root, branch_name)
        return root, branch_name

    rc, _, err = await _run(
        ["git", "-C", root, "checkout", "-b", branch_name], timeout=LOCAL_GIT_TIMEOUT
    )
    if rc != 0:
        raise RuntimeError(f"git checkout -b {branch_name} failed in {root}: {err.strip()}")
    logger.info("Local repo ready: %s on new branch %s", root, branch_name)
    return root, branch_name


async def restore_local_branch(local_root: str, original_branch: str | None) -> None:
    """Best-effort: put the operator's checkout back on its original branch.

    Called from the task's finally block for local repos using the 'patch'
    flow. Skipped when the tree is dirty (a failed run may leave work the
    operator wants to inspect) — never force-checkouts, never resets.
    """
    if not original_branch:
        return
    try:
        root = resolve_local_root(local_root)
    except RuntimeError:
        return
    current = await get_current_branch(root)
    if not current or current == original_branch:
        return
    _, status_out, _ = await _run(
        ["git", "-C", root, "status", "--porcelain"], timeout=LOCAL_GIT_TIMEOUT
    )
    if status_out.strip():
        logger.info(
            "Local repo %s left on %s (dirty tree, not restoring %s)",
            root,
            current,
            original_branch,
        )
        return
    rc, _, err = await _run(
        ["git", "-C", root, "checkout", original_branch], timeout=LOCAL_GIT_TIMEOUT
    )
    if rc != 0:
        logger.warning(
            "Could not restore %s to branch %s: %s",
            root,
            original_branch,
            err.strip(),
        )
    else:
        logger.info("Restored local repo %s to branch %s", root, original_branch)


async def refresh_local_repo(local_root: str) -> dict:
    """'Refresh' for a local repo — validate only, never clone or fetch."""
    try:
        root = resolve_local_root(local_root)
        await _assert_local_git_repo(root)
    except RuntimeError as exc:
        return {"ok": False, "message": str(exc)}
    branch = await get_current_branch(root)
    return {
        "ok": True,
        "message": f"Local repository OK at {root} (on {branch or 'detached HEAD'})",
        "cloned": False,
        "fetched": False,
    }


async def is_dirty(worktree_path: str) -> bool:
    """True when the working tree has uncommitted or untracked changes."""
    _, stdout, _ = await _run(
        ["git", "status", "--porcelain"], cwd=worktree_path, timeout=LOCAL_GIT_TIMEOUT
    )
    return bool(stdout.strip())


async def head_commit(worktree_path: str) -> str:
    return await _ref_sha(worktree_path, "HEAD")


async def count_commits(repo_path: str, *, base: str, head: str = "HEAD") -> int:
    """Number of commits in ``base..head`` (0 when the range is invalid)."""
    rc, stdout, _ = await _run(
        ["git", "-C", repo_path, "rev-list", "--count", f"{base}..{head}"],
        timeout=LOCAL_GIT_TIMEOUT,
    )
    return int(stdout.strip()) if rc == 0 and stdout.strip().isdigit() else 0


async def format_patch(repo_path: str, *, base: str, out_dir: str) -> list[str]:
    """Write ``base..HEAD`` as mailbox patches into ``out_dir``; return the paths."""
    rc, stdout, stderr = await _run(
        ["git", "-C", repo_path, "format-patch", f"{base}..HEAD", "-o", out_dir],
        timeout=LOCAL_GIT_TIMEOUT,
    )
    if rc != 0:
        raise RuntimeError(f"git format-patch failed: {stderr.strip()}")
    return [line.strip() for line in stdout.splitlines() if line.strip()]


async def ensure_committed(worktree_path: str, task_key: str, title: str) -> bool:
    """Commit any uncommitted changes. Returns True if a commit was made.

    Raises :class:`CommitFailedError` with git's own output when there are
    changes and they could not be committed.
    """
    rc, stdout, err = await _git(worktree_path, "status", "--porcelain")
    if rc != 0:
        raise CommitFailedError(f"git status failed: {err.strip()}")
    if not stdout.strip():
        return False

    logger.info("Uncommitted changes detected — committing")
    rc, _, err = await _git(worktree_path, "add", "-A")
    if rc != 0:
        raise CommitFailedError(f"git add failed: {err.strip()}")
    rc, _, _ = await _git(worktree_path, "diff", "--cached", "--quiet")
    if rc == 0:
        return False  # e.g. only edits inside a submodule: nothing to record here
    msg = f"[{task_key}] {title}\n\nGenerated by DevServer autonomous agent"
    # Pass the agent identity inline: worktrees already have it in repo
    # config (no-op there), but local-folder repos deliberately keep the
    # operator's own config untouched and still need agent-attributed commits.
    identity = [
        "-c",
        f"user.email={settings.git_user_email}",
        "-c",
        f"user.name={settings.git_user_name}",
    ]
    try:
        rc, stdout, err = await _git(worktree_path, *identity, "commit", "-m", msg)
    except GitTimeoutError as exc:  # a hook that never returns
        raise CommitFailedError(str(exc)) from exc
    if rc != 0:
        output = "\n".join(filter(None, [stdout.strip(), err.strip()]))
        raise CommitFailedError(f"git commit failed: {output}")
    return True


def _delivery_error(what: str, git_output: str) -> DeliveryError:
    return DeliveryError(f"{what}: {_without_credentials(git_output.strip())[:500]}")


async def commit_to_default_branch(
    worktree_path: str,
    branch_name: str,
    default_branch: str,
    task_key: str,
    title: str,
) -> None:
    """Squash-merge the task branch directly onto default_branch and push.

    Uses git plumbing (commit-tree) to create a squash commit on top of the
    latest default_branch WITHOUT checking it out.  This avoids the "branch
    already checked out" error that occurs in bare-repo linked worktrees
    when ``git checkout default_branch`` is attempted.

    Raises :class:`DeliveryError` when the commit could not be pushed.
    """
    # Fetch the latest default branch straight into the local ref, which the
    # rebase below names.  No worktree has it checked out (the base checkout
    # is detached), and the worktree shares the bare repo's git dir.
    rc, _, err = await _run(
        ["git", "fetch", "origin", f"+refs/heads/{default_branch}:refs/heads/{default_branch}"],
        cwd=worktree_path,
        timeout=NETWORK_GIT_TIMEOUT,
    )
    if rc != 0:
        raise _delivery_error(f"fetch of {default_branch} failed", err)

    # Rebase the task branch onto the freshly fetched default branch so
    # any remote changes that landed while the agent was working are
    # incorporated into the squash commit's tree. Without this the
    # task branch's tree (based on an older default_branch) would
    # clobber concurrent remote changes on push.
    rc, _, err = await _run(
        ["git", "rebase", default_branch, branch_name],
        cwd=worktree_path,
        timeout=LOCAL_GIT_TIMEOUT,
    )
    if rc != 0:
        await _run(["git", "rebase", "--abort"], cwd=worktree_path, timeout=LOCAL_GIT_TIMEOUT)
        raise _delivery_error(f"rebase of {branch_name} onto {default_branch} failed", err)

    # Resolve the tree of the task branch (all file content) and the
    # commit of the default branch (parent for the new commit).
    rc, tree_sha, err = await _run(
        ["git", "rev-parse", f"{branch_name}^{{tree}}"],
        cwd=worktree_path,
        timeout=LOCAL_GIT_TIMEOUT,
    )
    if rc != 0:
        raise _delivery_error(f"rev-parse {branch_name}^{{tree}} failed", err)
    tree_sha = tree_sha.strip()

    rc, parent_sha, err = await _run(
        ["git", "rev-parse", default_branch],
        cwd=worktree_path,
        timeout=LOCAL_GIT_TIMEOUT,
    )
    if rc != 0:
        raise _delivery_error(f"rev-parse {default_branch} failed", err)
    parent_sha = parent_sha.strip()

    # Check if the tree is identical to the parent's tree (nothing changed)
    rc, parent_tree, _ = await _run(
        ["git", "rev-parse", f"{default_branch}^{{tree}}"],
        cwd=worktree_path,
        timeout=LOCAL_GIT_TIMEOUT,
    )
    if rc == 0 and parent_tree.strip() == tree_sha:
        logger.warning(
            "git_flow=commit: task branch tree identical to %s — nothing to commit", default_branch
        )
        return  # no-op is not an error

    # Create a squash commit whose tree is the task branch's snapshot
    # and whose parent is the tip of the default branch.
    msg = f"[{task_key}] {title}\n\nGenerated by DevServer autonomous agent"
    rc, commit_sha, err = await _run(
        ["git", "commit-tree", tree_sha, "-p", parent_sha, "-m", msg],
        cwd=worktree_path,
        timeout=LOCAL_GIT_TIMEOUT,
    )
    if rc != 0:
        raise _delivery_error("commit-tree failed", err)
    commit_sha = commit_sha.strip()

    # Fast-forward the default branch ref to the new commit and push.
    rc, _, err = await _run(
        ["git", "push", "origin", f"{commit_sha}:refs/heads/{default_branch}"],
        cwd=worktree_path,
        timeout=NETWORK_GIT_TIMEOUT,
    )
    if rc != 0:
        raise _delivery_error(f"push to {default_branch} failed", err)

    logger.info(
        "git_flow=commit: squash-merged %s → %s (%s)", branch_name, default_branch, commit_sha[:10]
    )


async def _push_branch(worktree_path: str, branch: str) -> None:
    """Push the task branch without ever overwriting someone else's commits.

    A branch the agent rewrote (amend, rebase) must be forced, but only over
    the tip this worker pushed itself. If the remote has moved past that and
    the local branch does not contain it, the push is refused.
    """
    remote, pushed = f"refs/remotes/origin/{branch}", f"{_PUSHED_REFS}/{branch}"
    known = tip = await _ref_sha(worktree_path, remote)
    rc, heads, _ = await _git(
        worktree_path, "ls-remote", "origin", f"refs/heads/{branch}", timeout=NETWORK_GIT_TIMEOUT
    )
    if rc == 0 and not heads.strip():
        tip = ""  # new, or deleted on the remote since the last fetch
    elif rc == 0:
        await _git(worktree_path, "fetch", "origin", branch, timeout=NETWORK_GIT_TIMEOUT)
        tip = await _ref_sha(worktree_path, remote)
    args = ["push", "origin", f"refs/heads/{branch}:refs/heads/{branch}"]
    if tip and not await _is_ancestor(worktree_path, tip, f"refs/heads/{branch}"):
        ours = await _ref_sha(worktree_path, pushed) or known
        args.append(f"--force-with-lease=refs/heads/{branch}:{ours}")
    rc, _, err = await _git(worktree_path, *args, timeout=NETWORK_GIT_TIMEOUT)
    if rc != 0:
        logger.error("git push failed: %s", _without_credentials(err))
        raise _delivery_error("push failed", err)
    await _git(worktree_path, "update-ref", pushed, f"refs/heads/{branch}")


async def create_gitea_pr(
    worktree_path: str,
    branch_name: str,
    default_branch: str,
    title: str,
    body: str,
    gitea_url: str | None = None,
    gitea_owner: str | None = None,
    gitea_repo: str | None = None,
    gitea_token: str | None = None,
    provider: str | None = None,
    clone_url: str = "",
) -> str:
    """Push the branch and open a pull request. Returns the PR URL.

    A branch that already has an open pull request returns that one. Raises
    :class:`DeliveryError` when the push fails or no pull request results.

    Provider-aware despite the legacy ``gitea`` name: Gitea uses
    ``{base}/api/v1/repos/{owner}/{repo}/pulls`` with a ``token`` auth
    header, GitHub uses ``api.github.com`` (or ``{host}/api/v3`` for
    GitHub Enterprise Server) with a Bearer token. The branch push works
    for both because ``origin`` was rewritten to a provider-correct
    authenticated URL in ``setup_worktree``.
    """
    # Safety net: local-folder repos must never push anywhere. The agent
    # runner coerces their git_flow away from 'branch', so reaching this
    # indicates a misconfiguration — refuse rather than touch a remote.
    if is_local_provider(provider):
        raise DeliveryError("refusing to push from a local repo")

    # origin already carries provider-correct auth from setup_worktree.
    await _push_branch(worktree_path, branch_name)

    resolved_provider = _detect_provider(clone_url or gitea_url or "", provider)
    token = _resolve_token(gitea_token, resolved_provider)

    owner = gitea_owner or ""
    repo = gitea_repo or ""
    if (not owner or not repo) and clone_url:
        parsed_owner, parsed_repo = _parse_owner_repo(clone_url)
        owner = owner or parsed_owner
        repo = repo or parsed_repo

    if resolved_provider == "github":
        host = (urlsplit(clone_url or gitea_url or "").hostname or "github.com").lower()
        if host == "github.com" or host.endswith(".github.com"):
            api_url = f"https://api.github.com/repos/{owner}/{repo}/pulls"
        else:
            # GitHub Enterprise Server
            api_url = f"https://{host}/api/v3/repos/{owner}/{repo}/pulls"
        headers = {
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
        }
        label = "GitHub"
    else:
        base_url = gitea_url or settings.gitea_url
        owner = owner or settings.gitea_owner
        api_url = f"{base_url}/api/v1/repos/{owner}/{repo}/pulls"
        headers = {
            "Authorization": f"token {token}",
            "Content-Type": "application/json",
        }
        label = "Gitea"

    try:
        async with httpx.AsyncClient(timeout=30, verify=not settings.git_ssl_no_verify) as client:
            resp = await client.post(
                api_url,
                headers=headers,
                json={
                    "title": title,
                    "body": body,
                    "head": branch_name,
                    "base": default_branch,
                },
            )
            pr_url = _html_url(resp)
            if not pr_url and resp.status_code in (409, 422):
                # Usually "a pull request already exists for this branch".
                # GitHub filters by head; Gitea cannot, but the push above made
                # this pull request the most recently updated one.
                params = (
                    {"head": f"{owner}:{branch_name}"}
                    if resolved_provider == "github"
                    else {"sort": "recentupdate"}
                )
                pr_url = await _find_open_pr(client, api_url, headers, params, branch_name)
    except httpx.HTTPError as exc:
        logger.exception("%s PR creation error", label)
        raise DeliveryError(f"branch pushed, but {label} PR creation failed: {exc!r}") from exc
    if not pr_url:
        logger.error("%s PR creation failed (%s): %s", label, resp.status_code, resp.text[:1000])
        raise DeliveryError(
            f"branch pushed, but {label} refused the pull request "
            f"({resp.status_code}): {resp.text[:500]}"
        )
    logger.info("PR ready: %s", pr_url)
    return pr_url


def _html_url(resp: httpx.Response) -> str:
    try:
        data = resp.json()
    except ValueError:
        return ""
    return (data.get("html_url") or "") if isinstance(data, dict) else ""


async def _find_open_pr(
    client: httpx.AsyncClient,
    api_url: str,
    headers: dict[str, str],
    params: dict[str, str],
    branch: str,
) -> str:
    """URL of the branch's open pull request, '' when there is none."""
    resp = await client.get(api_url, headers=headers, params={"state": "open", **params})
    try:
        pulls = resp.json()
    except ValueError:
        return ""
    if not isinstance(pulls, list):
        return ""
    for pull in pulls:
        if (pull.get("head") or {}).get("ref") == branch:
            return pull.get("html_url") or ""
    return ""
