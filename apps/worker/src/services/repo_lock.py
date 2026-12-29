"""Admission to a repository: leases stored in the ``repo_locks`` table.

Every running task holds a lease row naming its owner (the task key), a mode
and an expiry. The mode decides who may run beside it (:func:`conflicts`):
tasks with their own worktree run in parallel, and only work that truly cannot
overlap waits. While the owner is alive a heartbeat keeps pushing the expiry
forward, so:

- a crashed worker's lock simply expires and the repo becomes free again;
- stale-task recovery can tell a live task (fresh lock) from a dead one;
- releasing a lock only ever deletes the caller's own row, never someone
  else's.

This module is the only place that writes to ``repo_locks``.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import timedelta
from enum import StrEnum

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from models.base import async_session

logger = logging.getLogger(__name__)

#: How long a lock survives without a heartbeat.
LOCK_TTL = timedelta(minutes=5)
#: How often a held lock is renewed. Well inside the TTL so one missed beat
#: (a slow DB round-trip) never lets the lock lapse.
HEARTBEAT_INTERVAL_SECONDS = 60.0


class LeaseMode(StrEnum):
    """What a task does to the repository, and so who it can run beside."""

    #: Own worktree, own branch.
    PARALLEL = "parallel"
    #: Own worktree, but merges straight to the default branch.
    COMMIT = "commit"
    #: Edits files in the operator's folder without switching branches.
    SHARED_FOLDER = "shared_folder"
    #: Needs the whole repository: it switches branches in the folder.
    EXCLUSIVE = "exclusive"


@dataclass(frozen=True)
class Claim:
    repo_name: str
    owner: str
    mode: LeaseMode = LeaseMode.EXCLUSIVE
    #: Every agent vendor the task may use, its backup included.
    vendors: frozenset[str] = frozenset()


def conflicts(claim: Claim, held_mode: LeaseMode, held_vendors: frozenset[str]) -> bool:
    """Whether ``claim`` must wait for a live lease of another task."""
    modes = {claim.mode, held_mode}
    if LeaseMode.EXCLUSIVE in modes:
        return True
    if modes == {LeaseMode.COMMIT}:
        return True
    if modes == {LeaseMode.SHARED_FOLDER}:
        # Two agents of one vendor would share its per-folder session store.
        return bool(claim.vendors & held_vendors)
    return False


class RepoLockBusy(Exception):
    """A lease of another task is in the way; try again later."""

    def __init__(self, repo_name: str) -> None:
        super().__init__(f"repository {repo_name!r} is busy with another task")
        self.repo_name = repo_name


async def try_acquire(db: AsyncSession, claim: Claim) -> bool:
    """Take the lease unless a live one conflicts with it. Commits.

    A per-repo advisory lock spans the check and the insert, so two workers
    can never both see the repository free and both claim it.
    """
    await db.execute(
        text("SELECT pg_advisory_xact_lock(hashtextextended('repo_lease:' || :repo, 0))"),
        {"repo": claim.repo_name},
    )
    await db.execute(
        text("DELETE FROM repo_locks WHERE repo_name = :repo AND expires_at < NOW()"),
        {"repo": claim.repo_name},
    )
    held = await db.execute(
        text("SELECT task_key, mode, vendors FROM repo_locks WHERE repo_name = :repo"),
        {"repo": claim.repo_name},
    )
    if any(
        row.task_key == claim.owner or conflicts(claim, LeaseMode(row.mode), frozenset(row.vendors))
        for row in held
    ):
        await db.commit()
        return False
    await db.execute(
        text(
            """
            INSERT INTO repo_locks (repo_name, task_key, mode, vendors, acquired_at, expires_at)
            VALUES (:repo, :owner, :mode, :vendors, NOW(), NOW() + CAST(:ttl AS interval))
            """
        ),
        {
            "repo": claim.repo_name,
            "owner": claim.owner,
            "mode": claim.mode.value,
            "vendors": sorted(claim.vendors),
            "ttl": LOCK_TTL,
        },
    )
    await db.commit()
    return True


async def renew(db: AsyncSession, *, repo_name: str, owner: str) -> bool:
    """Push the expiry of ``owner``'s lock forward. False if it is not held."""
    renewed = await db.execute(
        text(
            "UPDATE repo_locks SET expires_at = NOW() + CAST(:ttl AS interval) "
            "WHERE repo_name = :repo AND task_key = :owner RETURNING repo_name"
        ),
        {"repo": repo_name, "owner": owner, "ttl": LOCK_TTL},
    )
    await db.commit()
    return renewed.first() is not None


async def release(db: AsyncSession, *, repo_name: str, owner: str) -> None:
    """Delete ``owner``'s lock on ``repo_name``. Does not commit."""
    await db.execute(
        text("DELETE FROM repo_locks WHERE repo_name = :repo AND task_key = :owner"),
        {"repo": repo_name, "owner": owner},
    )


async def release_all_owned_by(db: AsyncSession, *, owner: str) -> None:
    """Delete every lock ``owner`` holds, whatever the repo. Does not commit."""
    await db.execute(text("DELETE FROM repo_locks WHERE task_key = :owner"), {"owner": owner})


async def _heartbeat(repo_name: str, owner: str) -> None:
    while True:
        await asyncio.sleep(HEARTBEAT_INTERVAL_SECONDS)
        async with async_session() as db:
            if not await renew(db, repo_name=repo_name, owner=owner):
                logger.warning("Lock on %s is no longer held by %s", repo_name, owner)


@contextlib.asynccontextmanager
async def hold(claim: Claim) -> AsyncIterator[None]:
    """Hold the lease for the duration of the block, renewing it.

    Raises :class:`RepoLockBusy` when a conflicting lease is live.
    """
    repo_name, owner = claim.repo_name, claim.owner
    async with async_session() as db:
        if not await try_acquire(db, claim):
            raise RepoLockBusy(repo_name)

    heartbeat = asyncio.create_task(_heartbeat(repo_name, owner), name=f"lock:{repo_name}")
    try:
        yield
    finally:
        heartbeat.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await heartbeat
        async with async_session() as db:
            await release(db, repo_name=repo_name, owner=owner)
            await db.commit()
