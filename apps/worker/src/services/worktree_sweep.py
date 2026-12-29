"""Delete the worktrees of tasks that finished a while ago.

A failed task keeps its worktree for inspection and Continue, and so does an
``untracked`` one, whose dirty tree is the result. Once such a task has been
finished for ``worktree_retention_days`` (default 14, 0 = keep forever) only
the checkout goes: commits stay on the task branch in the bare repo. A task in
``test`` still waits for its review and is left alone.
"""

from __future__ import annotations

import asyncio
import logging
import os

from sqlalchemy import text

from models.base import async_session
from services import app_settings, git_ops

logger = logging.getLogger(__name__)

DEFAULT_RETENTION_DAYS = 14

_FINISHED_TASKS = text(
    """
    SELECT t.task_key, r.name AS repo_name
    FROM tasks t
    JOIN repos r ON r.id = t.repo_id
    WHERE r.provider <> 'local'
      AND t.status IN ('done', 'failed', 'cancelled', 'retired')
      AND t.updated_at < NOW() - make_interval(days => :days)
      AND NOT EXISTS (
          SELECT 1 FROM repo_locks l
          WHERE l.repo_name = r.name AND l.task_key = t.task_key AND l.expires_at > NOW()
      )
    """
)


async def sweep() -> int:
    """Remove expired worktrees; returns how many."""
    async with async_session() as db:
        days = await app_settings.get_int_setting(
            db, "worktree_retention_days", DEFAULT_RETENTION_DAYS
        )
        if days <= 0:
            return 0
        tasks = (await db.execute(_FINISHED_TASKS, {"days": days})).all()

    removed = 0
    for task_key, repo_name in tasks:
        path = git_ops.task_worktree_path(repo_name, task_key)
        if await asyncio.to_thread(os.path.isdir, path):
            removed += await git_ops.remove_task_worktree(repo_name, task_key)
    return removed
