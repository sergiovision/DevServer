"""Provider failures, rejected keys and context overflow in the attempt loop."""

from __future__ import annotations

import json
from collections.abc import Iterator
from datetime import timedelta
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import text

from models.base import async_session
from services import agent_backends, llm_client, queue_consumer
from services.agent_runner import run_task
from services.retry import Backoff
from services.runner import failures
from services.runner.parking import ResumeState, TaskParked

from .conftest import FakeBackend, Scenario
from .support import event_payloads, event_types, lock_owner, run_statuses, seed_task, task_status

pytestmark = pytest.mark.usefixtures("db_engine", "quiet_world")

RATE_LIMITED = {"exit": 1, "errors": ["API Error: 429 rate_limit_error"]}
QUOTA_2H = {"exit": 1, "errors": ["You've hit your usage limit. Try again in 2 hours."]}
KEY_REJECTED = {"exit": 1, "errors": ["Invalid API key"]}
OVERFLOW = {"exit": 1, "errors": ["Prompt is too long"]}
WORKS = {"exit": 0, "write": {"feature.txt": "x\n"}}


class SecondVendor(FakeBackend):
    vendor = "fake2"
    api_key_env = "FAKE2_API_KEY"


@pytest.fixture
def second_vendor(scenario: Scenario) -> Iterator[None]:
    agent_backends.register_backend(SecondVendor(scenario.path))
    yield
    agent_backends.unregister_backend("fake2")


@pytest.fixture
def no_waiting(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(failures, "ATTEMPT_RATE_LIMIT_BACKOFF", Backoff(delays=(0, 0, 0)))


def _models(scenario: Scenario) -> list[str]:
    return [call["model"] for call in scenario.calls]


async def test_rate_limit_switches_to_the_backup_at_once(scenario, git_repo) -> None:
    scenario.script(RATE_LIMITED, WORKS)
    task_id = await seed_task(git_repo, backup_model="fake-backup", max_retries=3)

    assert await run_task(task_id) is True

    assert _models(scenario) == ["fake-primary", "fake-backup"]


@pytest.mark.usefixtures("no_waiting")
async def test_provider_failures_do_not_use_up_attempts(scenario, git_repo) -> None:
    scenario.script(RATE_LIMITED, RATE_LIMITED, {"exit": 1}, WORKS)
    task_id = await seed_task(git_repo, max_retries=2)

    assert await run_task(task_id) is True

    assert await run_statuses(task_id) == ["failed", "failed", "failed", "success"]


@pytest.mark.usefixtures("no_waiting")
async def test_an_endless_outage_ends_as_rotation_exhausted(
    scenario, git_repo, monkeypatch
) -> None:
    failed = AsyncMock()
    monkeypatch.setattr("services.runner.outcome.notify.task_failed", failed)
    scenario.script({"exit": 1, "errors": ["API Error: 529 overloaded_error"]})
    task_id = await seed_task(git_repo)

    assert await run_task(task_id) is False

    assert await task_status(task_id) == "failed"
    assert len(scenario.calls) == 4  # the first try and three waits
    assert "rotation_exhausted" in failed.await_args.kwargs["error_context"]


async def test_quota_with_a_reset_time_parks_the_task(scenario, git_repo) -> None:
    scenario.script({**QUOTA_2H, "session_id": "s1", "num_turns": 4})
    task_id = await seed_task(git_repo)

    with pytest.raises(TaskParked) as parked:
        await run_task(task_id)

    request = parked.value.request
    assert timedelta(minutes=119) < request.delay <= timedelta(hours=2)
    assert request.resume.session_id == "s1"
    assert request.resume.primary_attempts == 0
    assert await task_status(task_id) == "queued"
    assert await lock_owner() is None
    assert (await event_types(task_id))[-1] == "waiting_for_quota"


async def test_waiting_is_capped(scenario, git_repo) -> None:
    scenario.script(QUOTA_2H)
    task_id = await seed_task(git_repo)

    assert await run_task(task_id, resume=ResumeState(waited_seconds=5 * 3600)) is False

    assert await task_status(task_id) == "failed"


async def test_a_parked_run_continues_with_its_session_and_spend(scenario, git_repo) -> None:
    scenario.script(
        {"exit": 1, "cost_usd": 0.5}, {**QUOTA_2H, "session_id": "s1", "num_turns": 3}, WORKS
    )
    task_id = await seed_task(git_repo, max_retries=3, max_cost_usd=Decimal("9"))
    with pytest.raises(TaskParked) as parked:
        await run_task(task_id, claude_mode="api")
    resume = ResumeState.from_payload(
        json.loads(json.dumps(parked.value.request.resume.to_payload()))
    )
    assert resume is not None
    assert resume.cost == Decimal("0.5")
    assert resume.primary_attempts == 1

    assert await run_task(task_id, claude_mode="api", resume=resume) is True

    assert (await event_types(task_id)).count("repo_map_built") == 1
    assert "## Task Description" not in scenario.calls[-1]["prompt"]


async def test_rejected_key_stops_without_retry_or_failover(
    scenario, git_repo, monkeypatch
) -> None:
    monkeypatch.setattr(FakeBackend, "api_key_env", "FAKE_API_KEY")
    scenario.script(KEY_REJECTED)
    task_id = await seed_task(git_repo, backup_model="fake-backup")

    assert await run_task(task_id, claude_mode="api") is False

    assert _models(scenario) == ["fake-primary"]
    assert await task_status(task_id) == "failed"
    assert "api_key_rejected" in await event_types(task_id)


@pytest.mark.usefixtures("second_vendor")
async def test_api_run_never_fails_over_to_a_vendor_without_a_key(
    scenario, git_repo, monkeypatch
) -> None:
    monkeypatch.delenv("FAKE2_API_KEY", raising=False)
    scenario.script({"exit": 1})
    task_id = await seed_task(git_repo, backup_vendor="fake2", backup_model="b", max_retries=1)
    assert await run_task(task_id, claude_mode="api") is False
    assert _models(scenario) == ["fake-primary"]

    monkeypatch.setenv("FAKE2_API_KEY", "k")
    await run_task(task_id, claude_mode="api")
    assert _models(scenario) == ["fake-primary", "fake-primary", "b"]


async def test_context_overflow_compacts_and_reruns_the_attempt(
    scenario, git_repo, monkeypatch
) -> None:
    monkeypatch.setattr(llm_client, "complete", AsyncMock(return_value="THE SUMMARY"))
    scenario.script(OVERFLOW, WORKS)
    task_id = await seed_task(git_repo, max_retries=1)

    assert await run_task(task_id) is True

    assert "THE SUMMARY" in scenario.calls[1]["prompt"]


async def test_second_overflow_moves_to_the_backup_in_a_fresh_session(
    scenario, git_repo, monkeypatch
) -> None:
    monkeypatch.setattr(llm_client, "complete", AsyncMock(side_effect=ValueError("flag rejected")))
    scenario.script(OVERFLOW, OVERFLOW, WORKS)
    task_id = await seed_task(git_repo, max_retries=1, backup_model="fake-backup")

    assert await run_task(task_id) is True

    assert _models(scenario) == ["fake-primary", "fake-primary", "fake-backup"]
    assert "## Task Description" in scenario.calls[2]["prompt"]


# ── The queue side ──────────────────────────────────────────────────────────


def _job(task_id: int, **payload: object) -> SimpleNamespace:
    data = {"taskId": task_id, "taskKey": "DEMO-1", **payload}
    return SimpleNamespace(id=7, priority=3, payload=json.dumps(data).encode())


async def test_parked_job_is_deferred_until_the_reset(scenario, git_repo) -> None:
    scenario.script(QUOTA_2H)
    task_id = await seed_task(git_repo)
    queries = SimpleNamespace(enqueue=AsyncMock(return_value=[99]))

    await queue_consumer.execute_job(_job(task_id), queries)

    call = queries.enqueue.await_args
    assert call.kwargs["execute_after"] > timedelta(minutes=119)
    payload = json.loads(call.args[1])
    assert payload["taskKey"] == "DEMO-1"
    assert payload["resume"]["waited_seconds"] > 7000


async def test_parked_job_of_a_cancelled_task_does_not_run(scenario, git_repo) -> None:
    task_id = await seed_task(git_repo, status="cancelled")

    await queue_consumer.execute_job(_job(task_id, resume={"waited_seconds": 60}), AsyncMock())

    assert scenario.calls == []
    assert await task_status(task_id) == "cancelled"


async def test_a_crash_outside_the_runner_fails_only_that_task(git_repo, monkeypatch) -> None:
    task_id = await seed_task(git_repo)
    monkeypatch.setattr(queue_consumer, "run_task", AsyncMock(side_effect=KeyError("boom")))

    with pytest.raises(queue_consumer.JobFailedError):
        await queue_consumer.execute_job(_job(task_id), AsyncMock())

    assert await task_status(task_id) == "failed"
    assert "error" in await event_types(task_id)


async def test_token_usage_is_published_per_attempt_and_in_total(scenario, git_repo) -> None:
    usage = {
        "input_tokens": 10,
        "output_tokens": 20,
        "cache_read_tokens": 300,
        "cache_write_tokens": 100,
    }
    scenario.script(
        {"exit": 1, "usage": usage, "num_turns": 4}, {**WORKS, "usage": usage, "num_turns": 4}
    )
    task_id = await seed_task(git_repo)

    assert await run_task(task_id) is True

    first, second = await event_payloads(task_id, "token_usage")
    assert (first["attempt_total"], first["task_total"], first["resident_est"]) == (430, 430, 100)
    assert (second["attempt"], second["task_total"]) == (2, 860)
    (total,) = await event_payloads(task_id, "token_usage_total")
    assert total["task_total"] == 860


async def test_task_runs_get_an_empty_mcp_config_unless_opted_in(scenario, git_repo) -> None:
    backend = agent_backends.get_backend("fake")
    assert isinstance(backend, FakeBackend)
    await run_task(await seed_task(git_repo))
    assert backend.mcp_configs == [{"mcpServers": {}}]

    async with async_session() as db:
        await db.execute(text("UPDATE repos SET inherit_mcp = TRUE"))
        await db.commit()
    await run_task(await seed_task(git_repo, task_key="DEMO-2"))
    assert backend.mcp_configs[1:] == [None]


async def test_repo_map_size_is_tunable(scenario, git_repo: Path) -> None:
    # Many files: symbols per file are capped, so one big file never fills the map.
    for n in range(60):
        (git_repo / f"module_{n}.py").write_text(f"def function_{n}(): ...\n")
    async with async_session() as db:
        await db.execute(text("INSERT INTO settings VALUES ('repo_map_max_chars', '600'::jsonb)"))
        await db.commit()
    task_id = await seed_task(git_repo, git_flow="untracked")

    await run_task(task_id)

    (stats,) = await event_payloads(task_id, "repo_map_built")
    assert 0 < stats["chars"] <= 700
