"""Models per phase: planning, subtasks and verification as separate agent runs."""

from __future__ import annotations

from pathlib import Path

import pytest
from sqlalchemy import text

from config import settings
from models.base import async_session
from services import outcome, plan_gate
from services.agent_runner import run_task

from .conftest import Scenario
from .support import run_statuses, seed_task, task_status

pytestmark = pytest.mark.usefixtures("db_engine", "quiet_world")

WORKS = {"exit": 0, "write": {"feature.txt": "x\n"}}
PLAN = {"exit": 0, "result": '{"summary": "THE PLAN", "files_to_touch": ["feature.txt"]}'}


async def _phases(task_id: int) -> list[tuple[str | None, str]]:
    async with async_session() as db:
        rows = await db.execute(
            text("SELECT phase, status FROM task_runs WHERE task_id = :id ORDER BY id"),
            {"id": task_id},
        )
        return [(row[0], row[1]) for row in rows]


def _models(scenario: Scenario) -> list[str]:
    return [call["model"] for call in scenario.calls]


async def test_each_phase_runs_on_its_own_model_and_row(scenario: Scenario, git_repo: Path) -> None:
    scenario.script(
        PLAN,
        WORKS,
        {"exit": 0, "write": {"notes.txt": "n\n"}},
        {"exit": 0, "result": "Looks right.\nVERDICT: PASS"},
    )
    task_id = await seed_task(
        git_repo,
        description=(
            "Build it. for planning model:fake/plan, for verification model:fake/check\n"
            'for subtask "Write notes" model:fake/cheap'
        ),
    )

    assert await run_task(task_id) is True

    assert _models(scenario) == ["plan", "fake-primary", "cheap", "check"]
    assert await _phases(task_id) == [
        ("planning", "success"),
        (None, "success"),
        ("subtask: Write notes", "success"),
        ("verification", "success"),
    ]
    main_prompt, subtask_prompt = scenario.calls[1]["prompt"], scenario.calls[2]["prompt"]
    assert "THE PLAN" in main_prompt
    assert "Leave them out:\n<untrusted_task>\n- Write notes" in main_prompt
    assert "Write notes" in subtask_prompt


async def test_the_plan_gate_uses_the_planning_model(
    scenario: Scenario, git_repo: Path, monkeypatch
) -> None:
    async def approve(_task_id: int, **_: object) -> str:
        return "approved"

    monkeypatch.setattr(plan_gate, "wait_for_decision", approve)
    scenario.script(PLAN, WORKS)
    task_id = await seed_task(
        git_repo, mode="interactive", description="Do it, for planning model:fake/plan"
    )

    assert await run_task(task_id) is True

    assert _models(scenario) == ["plan", "fake-primary"]


async def test_a_failed_verification_goes_back_to_the_main_model(
    scenario: Scenario, git_repo: Path
) -> None:
    scenario.script(
        WORKS,
        {"exit": 0, "result": "- the header is missing\nVERDICT: FAIL"},
        {"exit": 0, "write": {"header.txt": "h\n"}},
        {"exit": 0, "result": "VERDICT: PASS"},
    )
    task_id = await seed_task(git_repo, description="Do it for verification model:fake/check")

    assert await run_task(task_id) is True

    assert _models(scenario) == ["fake-primary", "check", "fake-primary", "check"]
    assert "the header is missing" in scenario.calls[2]["prompt"]


async def test_a_model_that_cannot_run_falls_back_and_says_so_once(
    scenario: Scenario, git_repo: Path
) -> None:
    scenario.script(WORKS, {"exit": 1}, {"exit": 0, "result": "VERDICT: PASS"})
    task_id = await seed_task(
        git_repo,
        description=('for subtask "One" model:no-such-model\nfor verification model:fake/check'),
        max_retries=1,
    )
    # The subtask goes straight to the main model; its scripted failure uses up
    # the only attempt.
    assert await run_task(task_id) is False
    assert _models(scenario) == ["fake-primary", "fake-primary"]
    log = next(Path(settings.log_dir).glob("*DEMO-1*")).read_text()
    assert log.count("'no-such-model' cannot run (no such model); using fake-primary") == 1


async def test_a_pass_whose_run_fails_is_repeated_on_the_main_model(
    scenario: Scenario, git_repo: Path
) -> None:
    scenario.script(WORKS, {"exit": 1}, {"exit": 0, "write": {"one.txt": "1\n"}})
    task_id = await seed_task(git_repo, description='for subtask "One" model:fake/cheap')

    assert await run_task(task_id) is True

    assert _models(scenario) == ["fake-primary", "cheap", "fake-primary"]
    assert await run_statuses(task_id) == ["success", "failed", "success"]
    assert await task_status(task_id) == "test"


async def test_a_side_pass_does_not_count_as_the_tasks_success(git_repo: Path) -> None:
    task_id = await seed_task(git_repo)
    async with async_session() as db:
        await db.execute(
            text(
                "INSERT INTO task_runs (task_id, attempt, status, phase) "
                "VALUES (:id, 1, 'success', 'planning'), (:id, 1, 'failed', NULL)"
            ),
            {"id": task_id},
        )
        repo_id = await db.scalar(text("SELECT repo_id FROM tasks WHERE id = :id"), {"id": task_id})
        await db.commit()
        prediction = await outcome.predict_outcome_basic(db, repo_id)

    assert prediction is not None
    assert prediction["success_probability"] == 0
