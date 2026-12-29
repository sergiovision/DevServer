"""One attempt: budget → agent → commit → subtasks → verify → preflight → handover.

Every exit from an attempt is an :class:`AttemptResult` whose verdict tells
the attempt loop what to do next. The attempt records its own ``task_runs``
row; the task's terminal status is left to :mod:`.outcome`.
"""

from __future__ import annotations

import logging
import time

from models.base import async_session
from services import git_ops, task_notes, verifier
from services.agent_backends import AgentBackend, AgentResult

from . import agent_call, failover, side_passes, spend, store
from .context import TaskContext
from .delivery import AttemptMetrics, hand_over
from .failures import (
    agent_failed,
    commit_failed,
    delivery_failed,
    preflight_failed,
    verify_failed,
)
from .preflight import PreflightVerdict, run_preflight
from .prompt import build_prompt
from .results import AttemptResult, Success, Verdict

logger = logging.getLogger(__name__)


def _now_ms() -> int:
    return time.monotonic_ns() // 1_000_000


async def run_attempt(
    ctx: TaskContext, backend: AgentBackend, *, attempt: int, is_backup: bool
) -> AttemptResult:
    budget_stop = await spend.budget_stop(ctx, attempt=attempt)
    if budget_stop is not None:
        return budget_stop

    label = "Backup attempt" if is_backup else "Attempt"
    logger.info("--- %s %d/%d (%s) ---", label, attempt, ctx.repo.max_retries, ctx.model)
    run_id = await store.start_run(ctx.task.id, attempt=attempt, branch=ctx.branch_name)
    progress: dict = {"attempt": attempt, "max_retries": ctx.repo.max_retries}
    if is_backup:
        progress["backup_model"] = True
    await store.emit_event(ctx.task.id, run_id, "progress", progress)

    result, duration_ms = await _call_agent(ctx, backend, run_id=run_id)
    await spend.record(
        ctx, result, duration_ms, run_id=run_id, attempt=attempt, what=f"{label.lower()} {attempt}"
    )
    _log_agent_result(ctx, result, label=f"{label} {attempt}", duration_ms=duration_ms)

    if await side_passes.suspended_for_gate(ctx, run_id=run_id):
        return AttemptResult(Verdict.SUSPENDED)
    if result.exit_code != 0:
        return await agent_failed(
            ctx, backend, result, run_id=run_id, attempt=attempt, duration_ms=duration_ms
        )
    return await _verify_and_deliver(
        ctx,
        result,
        run_id=run_id,
        attempt=attempt,
        duration_ms=duration_ms,
        vendor=backend.vendor,
    )


async def _call_agent(
    ctx: TaskContext, backend: AgentBackend, *, run_id: int
) -> tuple[AgentResult, int]:
    async with async_session() as db:
        notes = await task_notes.take_unread(db, task_id=ctx.task.id)
    if notes:
        ctx.log.note("notes", f"{len(notes)} operator note(s) added to this attempt's prompt")
    prompt = build_prompt(ctx, notes_block=task_notes.render_notes_block(notes))

    started_ms = _now_ms()
    result = await agent_call.run_agent(
        agent_call.AgentInvocation(
            backend=backend,
            worktree_path=ctx.worktree_path,
            prompt=prompt,
            model=ctx.model,
            allowed_tools=ctx.repo.allowed_tools,
            session_id=ctx.session_id,
            timeout_minutes=ctx.repo.timeout_minutes,
            task_id=ctx.task.id,
            run_id=run_id,
            billing_mode=ctx.billing_mode,
            max_turns=ctx.max_turns,
            task_key=ctx.task.key,
            inherit_mcp=ctx.repo.inherit_mcp,
            wait_out_rate_limits=ctx.failover_label is not None or not failover.has_backup(ctx),
        )
    )
    return result, _now_ms() - started_ms


def _log_agent_result(
    ctx: TaskContext, result: AgentResult, *, label: str, duration_ms: int
) -> None:
    raw_cost = float(spend.reported_cost(result))
    cost_label = (
        f"~${raw_cost:.4f} (Max, not charged)" if ctx.billing_mode == "max" else f"${raw_cost:.4f}"
    )
    rule = "─" * 60
    ctx.log.write(
        f"\n{rule}\n{label} — exit={result.exit_code} turns={result.num_turns} "
        f"duration={duration_ms / 1000:.0f}s cost={cost_label}\n{rule}\n"
    )
    if result.result:
        ctx.log.write(f"RESULT:\n{result.result}\n")
    else:
        ctx.log.write(f"RAW OUTPUT:\n{result.raw_output[:20_000]}\n")


async def _verify_and_deliver(
    ctx: TaskContext,
    result: AgentResult,
    *,
    run_id: int,
    attempt: int,
    duration_ms: int,
    vendor: str,
) -> AttemptResult:
    ctx.session_id = result.session_id
    cost_usd = spend.charged_cost(ctx, result)
    metrics = AttemptMetrics(attempt, result.num_turns, cost_usd, duration_ms)
    logger.info(
        "Agent completed: turns=%d, cost=$%s (billing=%s), duration=%dms",
        result.num_turns,
        spend.reported_cost(result),
        ctx.billing_mode,
        duration_ms,
    )
    await store.update_run(
        run_id,
        status="verifying",
        session_id=ctx.session_id,
        cost_usd=cost_usd,
        duration_ms=duration_ms,
        turns=result.num_turns,
        claude_output=result.raw_output[:50_000],
    )
    await store.emit_event(
        ctx.task.id,
        run_id,
        "cost_update",
        _cost_update_payload(
            result, cost_usd=float(cost_usd), duration_ms=duration_ms, vendor=vendor
        ),
    )

    if ctx.git_flow != "untracked":
        try:
            await git_ops.ensure_committed(ctx.worktree_path, ctx.task.key, ctx.task.title)
        except git_ops.CommitFailedError as exc:
            return await commit_failed(ctx, exc, run_id=run_id, attempt=attempt)

    stopped = await side_passes.run_subtasks(ctx, run_id=run_id, attempt=attempt)
    if stopped is not None:
        return stopped

    verify_failure = await _verify(ctx)
    if verify_failure is not None:
        return await verify_failed(ctx, verify_failure, run_id=run_id, attempt=attempt)

    stopped = await side_passes.run_verification(ctx, run_id=run_id, attempt=attempt)
    if stopped is not None:
        return stopped

    preflight = await run_preflight(ctx, run_id=run_id)
    if preflight.verdict is not PreflightVerdict.PASSED:
        return await preflight_failed(ctx, preflight, run_id=run_id)

    try:
        handover = await hand_over(ctx, summary=result.result, metrics=metrics)
    except git_ops.DeliveryError as exc:
        return await delivery_failed(ctx, exc, run_id=run_id)
    await store.finish_run(run_id, status="success", pr_url=handover.pr_url)
    success = Success(metrics, handover, result.result, preflight.files_changed)
    return AttemptResult(Verdict.SUCCEEDED, success=success)


def _cost_update_payload(
    result: AgentResult, *, cost_usd: float, duration_ms: int, vendor: str
) -> dict[str, object]:
    """The ``cost_update`` event body.

    Token keys are present only when the CLI reported usage: the dashboard's
    tokens/s analytics selects events by ``output_tokens``, so writing zeros
    for silent vendors would drag their throughput toward 0.
    """
    payload: dict[str, object] = {
        "cost_usd": cost_usd,
        "turns": result.num_turns,
        "duration_ms": duration_ms,
        "vendor": vendor,
    }
    if result.output_tokens > 0:
        payload.update(
            input_tokens=result.input_tokens,
            cache_read_tokens=result.cache_read_tokens,
            cache_write_tokens=result.cache_write_tokens,
            output_tokens=result.output_tokens,
        )
    return payload


async def _verify(ctx: TaskContext) -> str | None:
    """Run the repo's build/test/lint commands; return the failure, if any."""
    if ctx.task.verifier_off:
        why = (
            f"{ctx.task.task_type} task runs its own checks"
            if ctx.task.runs_own_checks
            else "skip_verify flag set"
        )
        logger.info("Skipping worker verifier (%s)", why)
        ctx.log.write(f"\n[Worker verification skipped — {why}]\n")
        return None

    await store.set_task_status(ctx.task.id, "verifying")
    started_ms = _now_ms()
    ok, error = await verifier.run_verify(
        worktree_path=ctx.worktree_path,
        pre_cmd=ctx.repo.pre_cmd,
        build_cmd=ctx.repo.build_cmd,
        test_cmd=ctx.repo.test_cmd,
        lint_cmd=ctx.repo.lint_cmd,
        log_file=ctx.log,
    )
    ctx.spend.wall_ms += _now_ms() - started_ms  # verifier time counts too
    return None if ok else error
