"""What the compaction prompt quotes from a task's earlier runs."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import text

from models.base import async_session
from services import compaction, llm_client

from .support import seed_task

pytestmark = pytest.mark.usefixtures("db_engine", "quiet_world")


async def test_only_the_tail_of_the_latest_three_runs_is_sent(git_repo: Path, monkeypatch) -> None:
    complete = AsyncMock(return_value="summary")
    monkeypatch.setattr(llm_client, "complete", complete)
    task_id = await seed_task(git_repo)
    async with async_session() as db:
        for n in range(1, 6):
            output = f"HEAD-{n} " + "x" * 30_000 + f" TAIL-{n}"
            await db.execute(
                text(
                    "INSERT INTO task_runs (task_id, attempt, status, claude_output) "
                    "VALUES (:id, :n, 'failed', :out)"
                ),
                {"id": task_id, "n": n, "out": output},
            )
        await db.commit()
        assert (await compaction.compact_task(db, task_id=task_id))["ok"]

    prompt = complete.await_args.kwargs["prompt"]
    assert [n for n in range(1, 6) if f"TAIL-{n}" in prompt] == [3, 4, 5]
    assert "HEAD-" not in prompt
    assert len(prompt) < 30_000
    assert "the 3 most recent of 5 runs" in prompt
    assert "attempt 6 about to start" in prompt
