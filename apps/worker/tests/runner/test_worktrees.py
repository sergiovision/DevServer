"""Per-task worktrees, admission, committing and delivery against a real remote."""

from __future__ import annotations

import asyncio
import subprocess
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import text

from config import settings
from models.base import async_session
from services import git_ops, repo_map, worktree_sweep
from services.agent_runner import run_task
from services.repo_lock import RepoLockBusy
from services.runner import outcome

from .conftest import FakePullApi, Scenario
from .support import event_payloads, run_statuses, seed_task, task_status

pytestmark = pytest.mark.usefixtures("db_engine", "quiet_world")

WORKS = {"exit": 0, "write": {"feature.txt": "x\n"}}


def _git(repo: Path | str, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args], check=True, capture_output=True, text=True
    ).stdout.strip()


def _clone(source: Path, target: Path, *options: str) -> None:
    subprocess.run(["git", "clone", "-q", *options, str(source), str(target)], check=True)


async def _seed(remote: Path, **kwargs) -> int:
    return await seed_task(remote, **{"provider": "gitea", "git_flow": "branch", **kwargs})


async def _both(first: int, second: int) -> list[object]:
    return await asyncio.gather(run_task(first), run_task(second), return_exceptions=True)


# ── Worktrees ───────────────────────────────────────────────────────────────


async def test_success_opens_a_pr_and_removes_the_worktree(
    scenario: Scenario, remote_repo: Path, pull_api: FakePullApi
) -> None:
    scenario.script(WORKS)
    task_id = await _seed(remote_repo)

    assert await run_task(task_id) is True

    assert [pr["head"] for pr in pull_api.created] == ["agent/demo-1"]
    assert _git(remote_repo, "show", "agent/demo-1:feature.txt") == "x"
    assert not Path(git_ops.task_worktree_path("demo", "DEMO-1")).exists()
    base = git_ops.base_checkout_path("demo")
    assert _git(base, "rev-parse", "HEAD") == _git(remote_repo, "rev-parse", "main")


async def test_failure_keeps_the_worktree_and_a_rerun_resumes_the_branch(
    scenario: Scenario, remote_repo: Path, pull_api: FakePullApi
) -> None:
    scenario.script({"exit": 1, "write": {"half.txt": "wip\n"}}, WORKS)
    task_id = await _seed(remote_repo, max_retries=1)

    assert await run_task(task_id) is False
    path = Path(git_ops.task_worktree_path("demo", "DEMO-1"))
    assert (path / "half.txt").exists()

    assert await run_task(task_id) is True
    assert _git(remote_repo, "show", "agent/demo-1:half.txt") == "wip"


async def test_parallel_branch_tasks_use_separate_worktrees(
    scenario: Scenario, remote_repo: Path, pull_api: FakePullApi
) -> None:
    scenario.script({**WORKS, "sleep": 1.5})
    first = await _seed(remote_repo, task_key="DEMO-1")
    second = await _seed(remote_repo, task_key="DEMO-2")

    running = asyncio.create_task(_both(first, second))
    paths = [Path(git_ops.task_worktree_path("demo", k)) for k in ("DEMO-1", "DEMO-2")]
    async with asyncio.timeout(20):
        while not all((p / "feature.txt").exists() for p in paths):
            assert not running.done(), running.result()
            await asyncio.sleep(0.02)

    assert await running == [True, True]
    assert sorted(pr["head"] for pr in pull_api.created) == ["agent/demo-1", "agent/demo-2"]


async def test_commit_flow_tasks_serialise(scenario: Scenario, remote_repo: Path) -> None:
    scenario.script({**WORKS, "sleep": 0.5})
    first = await _seed(remote_repo, task_key="DEMO-1", git_flow="commit")
    second = await _seed(remote_repo, task_key="DEMO-2", git_flow="commit")

    results = await _both(first, second)

    assert True in results
    assert any(isinstance(r, RepoLockBusy) for r in results)
    assert _git(remote_repo, "show", "main:feature.txt") == "x"


async def test_a_commit_task_runs_beside_a_branch_task(
    scenario: Scenario, remote_repo: Path, pull_api: FakePullApi
) -> None:
    scenario.script({**WORKS, "sleep": 0.5})
    first = await _seed(remote_repo, task_key="DEMO-1", git_flow="commit")
    second = await _seed(remote_repo, task_key="DEMO-2")
    assert await _both(first, second) == [True, True]


@pytest.mark.parametrize("other_flow", ["patch", "untracked"])
async def test_a_branch_switching_local_task_never_shares_the_folder(
    scenario: Scenario, git_repo: Path, other_flow: str
) -> None:
    scenario.script({"exit": 0, "sleep": 0.5})
    first = await seed_task(git_repo, task_key="DEMO-1", git_flow="patch")
    second = await seed_task(git_repo, task_key="DEMO-2", git_flow=other_flow)
    results = await _both(first, second)
    assert sum(isinstance(r, RepoLockBusy) for r in results) == 1


async def test_the_former_shared_worktree_is_adopted(
    scenario: Scenario, remote_repo: Path, pull_api: FakePullApi
) -> None:
    """An upgrade keeps what the per-repo checkout held: .env and unsaved work."""
    root = Path(settings.worktree_dir)
    bare, legacy = root / ".bare" / "demo", root / "demo"
    bare.parent.mkdir(parents=True)
    _clone(remote_repo, bare, "--bare")
    _git(bare, "worktree", "add", "-q", "-b", "agent/old-1", str(legacy), "main")
    (legacy / "unsaved.txt").write_text("precious\n")
    (bare / "info").mkdir(exist_ok=True)
    (bare / "info" / "exclude").write_text(".env\n")
    (legacy / ".env").write_text("KEY=1\n")
    scenario.script({"exit": 1})
    task_id = await _seed(remote_repo, max_retries=1)

    await run_task(task_id)

    assert _git(bare, "show", "agent/old-1:unsaved.txt") == "precious"
    assert (Path(git_ops.base_checkout_path("demo")) / ".env").read_text() == "KEY=1\n"
    assert (Path(git_ops.task_worktree_path("demo", "DEMO-1")) / ".env").read_text() == "KEY=1\n"


async def test_a_merged_and_deleted_branch_starts_over(
    scenario: Scenario, remote_repo: Path, pull_api: FakePullApi
) -> None:
    scenario.script(WORKS, {"exit": 1})
    task_id = await _seed(remote_repo, max_retries=1)
    assert await run_task(task_id) is True
    _git(remote_repo, "branch", "-D", "agent/demo-1")

    await run_task(task_id)

    assert not (Path(git_ops.task_worktree_path("demo", "DEMO-1")) / "feature.txt").exists()


async def test_the_base_checkout_can_be_mapped(remote_repo: Path) -> None:
    result = await git_ops.refresh_repo("demo", str(remote_repo), "main", provider="gitea")
    assert result["ok"], result
    _, stats = repo_map.build_repo_map(git_ops.base_checkout_path("demo"))
    assert "files" in stats
    assert (await git_ops.refresh_repo("demo", str(remote_repo), "main", provider="gitea"))["ok"]


async def test_sweep_removes_only_long_finished_worktrees(
    scenario: Scenario, remote_repo: Path
) -> None:
    scenario.script({"exit": 1})
    old = await _seed(remote_repo, task_key="OLD-1", max_retries=1)
    recent = await _seed(remote_repo, task_key="NEW-1", max_retries=1)
    review = await _seed(remote_repo, task_key="REVIEW-1", max_retries=1)
    for task_id in (old, recent, review):
        await run_task(task_id)
    async with async_session() as db:
        await db.execute(
            text("UPDATE tasks SET updated_at = NOW() - interval '30 days' WHERE id <> :recent"),
            {"recent": recent},
        )
        await db.execute(text("UPDATE tasks SET status = 'test' WHERE id = :id"), {"id": review})
        await db.commit()

    assert await worktree_sweep.sweep() == 1

    left = {p.name for p in Path(git_ops.worktrees_dir("demo")).iterdir()}
    assert left == {".base", "NEW-1", "REVIEW-1"}
    assert _git(Path(settings.bare_repo_dir) / "demo", "rev-parse", "agent/old-1")


# ── Committing and delivery ─────────────────────────────────────────────────


def _hook(repo: Path, body: str) -> None:
    hook = repo / ".git" / "hooks" / "pre-commit"
    hook.parent.mkdir(exist_ok=True)
    hook.write_text(f"#!/bin/sh\n{body}\n")
    hook.chmod(0o755)


async def test_a_failed_commit_is_retried_with_the_hook_output(
    scenario: Scenario, git_repo: Path
) -> None:
    _hook(git_repo, "test -f fixed.txt || { echo 'LINT: run the formatter' >&2; exit 1; }")
    scenario.script(WORKS, {"exit": 0, "write": {"fixed.txt": "ok\n"}})
    task_id = await seed_task(git_repo)

    assert await run_task(task_id) is True

    assert await run_statuses(task_id) == ["failed", "success"]
    assert "LINT: run the formatter" in scenario.calls[1]["prompt"]
    assert "feature.txt" in _git(git_repo, "ls-tree", "--name-only", "agent/demo-1")


@pytest.mark.parametrize("git_flow", ["branch", "commit"])
async def test_a_refused_push_fails_the_task_once(
    scenario: Scenario, remote_repo: Path, pull_api: FakePullApi, monkeypatch, git_flow: str
) -> None:
    failed = AsyncMock()
    monkeypatch.setattr(outcome.notify, "task_failed", failed)
    hook = remote_repo / "hooks" / "pre-receive"
    hook.parent.mkdir(exist_ok=True)
    hook.write_text("#!/bin/sh\necho 'branch is protected' >&2\nexit 1\n")
    hook.chmod(0o755)
    scenario.script(WORKS)
    task_id = await _seed(remote_repo, git_flow=git_flow, backup_model="fake-backup")

    assert await run_task(task_id) is False

    assert len(scenario.calls) == 1, "neither retried nor failed over"
    assert await task_status(task_id) == "failed"
    assert "protected" in failed.await_args.kwargs["error_context"]


async def test_a_pushed_branch_without_a_pr_is_a_failure(
    scenario: Scenario, remote_repo: Path, pull_api: FakePullApi
) -> None:
    pull_api.status = 403
    scenario.script(WORKS)
    task_id = await _seed(remote_repo)

    assert await run_task(task_id) is False

    (error,) = await event_payloads(task_id, "error")
    assert "403" in error["error"]


async def test_an_existing_pr_is_reused(
    scenario: Scenario, remote_repo: Path, pull_api: FakePullApi
) -> None:
    pull_api.status = 409
    pull_api.existing = [
        {"head": {"ref": "agent/other"}, "html_url": "https://git.test/other"},
        {"head": {"ref": "agent/demo-1"}, "html_url": "https://git.test/mine"},
    ]
    scenario.script(WORKS)
    task_id = await _seed(remote_repo)

    assert await run_task(task_id) is True

    async with async_session() as db:
        urls = await db.execute(text("SELECT pr_url FROM task_runs"))
        assert urls.scalars().all() == ["https://git.test/mine"]


class TestPush:
    """A rewritten branch may replace our own push, never someone else's."""

    async def _pushed(self, remote: Path) -> Path:
        path, branch = await git_ops.setup_worktree(
            "demo", str(remote), "main", "DEMO-1", provider="gitea"
        )
        (Path(path) / "a.txt").write_text("1\n")
        assert await git_ops.ensure_committed(path, "DEMO-1", "work")
        await git_ops._push_branch(path, branch)
        return Path(path)

    async def test_an_amended_commit_can_be_pushed_again(self, remote_repo: Path) -> None:
        path = await self._pushed(remote_repo)
        _git(path, "commit", "-q", "--amend", "-m", "better")
        await git_ops._push_branch(str(path), "agent/demo-1")
        assert _git(remote_repo, "log", "-1", "--format=%s", "agent/demo-1") == "better"

    async def test_a_reviewers_commit_is_not_overwritten(
        self, remote_repo: Path, tmp_path: Path
    ) -> None:
        path = await self._pushed(remote_repo)
        reviewer = tmp_path / "reviewer"
        _clone(remote_repo, reviewer, "-b", "agent/demo-1")
        identity = ["-c", "user.name=R", "-c", "user.email=r@example.com"]
        _git(reviewer, *identity, "commit", "-q", "--allow-empty", "-m", "review fix")
        _git(reviewer, "push", "-q")
        _git(path, "commit", "-q", "--amend", "-m", "rewritten")

        with pytest.raises(git_ops.DeliveryError):
            await git_ops._push_branch(str(path), "agent/demo-1")

        assert _git(remote_repo, "log", "-1", "--format=%s", "agent/demo-1") == "review fix"

    async def test_a_reviewers_commit_is_picked_up_by_the_next_run(
        self, remote_repo: Path, tmp_path: Path
    ) -> None:
        await self._pushed(remote_repo)
        reviewer = tmp_path / "reviewer"
        _clone(remote_repo, reviewer, "-b", "agent/demo-1")
        identity = ["-c", "user.name=R", "-c", "user.email=r@example.com"]
        _git(reviewer, *identity, "commit", "-q", "--allow-empty", "-m", "review fix")
        _git(reviewer, "push", "-q")

        path, _ = await git_ops.setup_worktree(
            "demo", str(remote_repo), "main", "DEMO-1", provider="gitea", continuation=True
        )
        assert _git(path, "log", "-1", "--format=%s") == "review fix"


def test_credentials_are_stripped_from_git_errors() -> None:
    message = "fatal: unable to access 'https://token:s3cret@git.test/a/b.git/': 403"
    error = git_ops._delivery_error("push failed", message)
    assert "s3cret" not in str(error)
    assert "git.test/a/b.git" in str(error)


@pytest.mark.parametrize("key", ["../..", "..", ".base", "a/../../b"])
def test_a_task_key_cannot_leave_or_shadow_the_repo_directory(key: str) -> None:
    root = Path(git_ops.worktrees_dir("demo")).resolve()
    path = Path(git_ops.task_worktree_path("demo", key)).resolve()
    assert path.parent == root
    assert path.name != ".base"
