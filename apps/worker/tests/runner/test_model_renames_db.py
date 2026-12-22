"""Migration 005 against a real database: which stored models it rewrites."""

from pathlib import Path

import asyncpg
import pytest
from sqlalchemy import text

from models.base import async_session

from .conftest import MIGRATIONS_DIR, TEST_DSN
from .support import seed_task

pytestmark = pytest.mark.usefixtures("db_engine", "quiet_world")


async def _task(
    repo: Path,
    key: str,
    vendor: str,
    model: str,
    *,
    backup: tuple[str | None, str | None] = (None, None),
    status: str = "queued",
) -> None:
    task_id = await seed_task(repo, task_key=key, claude_model=model, status=status)
    async with async_session() as db:
        await db.execute(
            text(
                "UPDATE tasks SET agent_vendor = :v, backup_vendor = :bv, backup_model = :bm"
                " WHERE id = :id"
            ),
            {"v": vendor, "bv": backup[0], "bm": backup[1], "id": task_id},
        )
        await db.commit()


async def _models() -> dict[str, tuple[str | None, str | None]]:
    async with async_session() as db:
        rows = await db.execute(text("SELECT task_key, claude_model, backup_model FROM tasks"))
        return {r[0]: (r[1], r[2]) for r in rows}


async def _execute(sql: str) -> None:
    async with async_session() as db:
        await db.execute(text(sql))
        await db.commit()


async def _scalar(sql: str) -> object:
    async with async_session() as db:
        return (await db.execute(text(sql))).scalar_one()


async def _migrate() -> None:
    conn = await asyncpg.connect(TEST_DSN)
    try:
        await conn.execute((MIGRATIONS_DIR / "005_model_renames.sql").read_text())
    finally:
        await conn.close()


# Feature: F-MODEL-02
async def test_live_google_selections_move_and_everything_else_stays(git_repo: Path) -> None:
    await _task(
        git_repo,
        "LIVE",
        "google",
        "gemini-4-argon-medium",
        backup=("google", "gemini-3.8-flash-low"),
    )
    await _task(
        git_repo, "INHERIT", "google", "gemini-flash-latest", backup=(None, "claude-sonnet-4-6")
    )
    await _task(git_repo, "CLAUDE", "anthropic", "claude-sonnet-4-6", backup=("openai", "gpt-5.2"))
    await _task(git_repo, "DONE", "google", "gemini-4-argon-high", status="done")

    await _migrate()
    expected = {
        "LIVE": ("gemini-4-carbon-medium", "gemini-4-hydrogen-low"),
        "INHERIT": ("gemini-hydrogen-latest", "claude-sonnet-5-5-high"),
        "CLAUDE": ("claude-sonnet-4-6", "gpt-5.2"),
        "DONE": ("gemini-4-argon-high", None),
    }
    assert await _models() == expected

    await _migrate()
    assert await _models() == expected


# Feature: F-MODEL-02
@pytest.mark.parametrize(
    ("before", "after"),
    [
        ("gemini-3.1-pro-high", "gemini-4-carbon-high"),
        # No vendor on a repo: this one most likely means Anthropic.
        ("claude-sonnet-4-6", "claude-sonnet-4-6"),
    ],
)
async def test_repo_default_moves_only_for_gemini_slugs(
    git_repo: Path, before: str, after: str
) -> None:
    await seed_task(git_repo)
    await _execute(f"UPDATE repos SET claude_model = '{before}'")
    await _migrate()
    assert await _scalar("SELECT claude_model FROM repos") == after


# Feature: F-MODEL-02
async def test_templates_and_a2a_peers_move() -> None:
    await _execute(
        "INSERT INTO task_templates (name, agent_vendor, claude_model)"
        " VALUES ('ren005', 'google', 'gemini-3.8-flash-high')"
    )
    await _execute(
        "INSERT INTO a2a_peers (name, slug, token_sha256, default_agent_vendor, default_model)"
        " VALUES ('ren005', 'ren005', 'ren005', 'google', 'gemini-argon-latest')"
    )
    try:
        await _migrate()
        assert (
            await _scalar("SELECT claude_model FROM task_templates WHERE name = 'ren005'")
            == "gemini-4-hydrogen-high"
        )
        assert (
            await _scalar("SELECT default_model FROM a2a_peers WHERE name = 'ren005'")
            == "gemini-carbon-latest"
        )
    finally:
        await _execute("DELETE FROM task_templates WHERE name = 'ren005'")
        await _execute("DELETE FROM a2a_peers WHERE name = 'ren005'")


# Feature: F-MODEL-02
@pytest.mark.parametrize(
    ("mode", "after"),
    [
        (None, "gemini-4-carbon-high"),  # unset = subscription, through agy
        ("max", "gemini-4-carbon-high"),
        ("api", "gemini-3.1-pro"),  # Google's HTTP API has its own names
    ],
)
async def test_system_llm_moves_only_when_it_runs_through_agy(mode: str | None, after: str) -> None:
    rows = {"system_llm_vendor": "google", "system_llm_model": "gemini-3.1-pro"}
    if mode:
        rows["system_llm_mode"] = mode
    for key, value in rows.items():
        await _execute(
            f"INSERT INTO settings (key, value) VALUES ('{key}', to_jsonb('{value}'::text))"
            " ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value"
        )
    await _migrate()
    assert await _scalar("SELECT value #>> '{}' FROM settings WHERE key = 'system_llm_model'") == (
        after
    )
