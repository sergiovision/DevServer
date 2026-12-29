"""What a run has consumed so far: the budget check and the token record."""

from __future__ import annotations

import logging
from decimal import Decimal

from services.agent_backends import AgentResult
from services.budget import BudgetState, check_budget
from services.notify import notify

from . import store
from .context import TaskContext
from .results import AttemptResult, Verdict

logger = logging.getLogger(__name__)


async def budget_stop(ctx: TaskContext, *, attempt: int) -> AttemptResult | None:
    """The verdict that ends the run when a cap is reached; warns once at 80%."""
    verdict = check_budget(
        cost_usd=ctx.spend.cost_usd, wall_ms=ctx.spend.wall_ms, limits=ctx.budget_limits
    )
    spent = {
        "cum_cost_usd": float(ctx.spend.cost_usd),
        "cum_wall_seconds": ctx.spend.wall_ms / 1000,
    }
    if verdict.state is BudgetState.EXCEEDED:
        logger.warning("Budget exceeded before attempt %d: %s", attempt, verdict.reason)
        limits = ctx.budget_limits
        await store.emit_event(
            ctx.task.id,
            None,
            "budget_exceeded",
            {
                "reason": verdict.reason,
                **spent,
                "max_cost_usd": float(limits.max_cost_usd) if limits.max_cost_usd else None,
                "max_wall_seconds": limits.max_wall_seconds,
            },
        )
        ctx.log.note("budget_exceeded", verdict.reason)
        return AttemptResult(Verdict.BUDGET_EXCEEDED, reason=verdict.reason)

    if verdict.state is BudgetState.WARN and not ctx.budget_warned:
        ctx.budget_warned = True
        await store.emit_event(
            ctx.task.id, None, "budget_warning", {"reason": verdict.reason, **spent}
        )
        ctx.log.note("budget_warning", verdict.reason)
        await notify.budget_warning(
            task_key=ctx.task.key,
            repo_name=ctx.repo.name,
            reason=verdict.reason,
            cum_cost=ctx.spend.cost_usd,
            cum_wall_ms=ctx.spend.wall_ms,
            max_cost=ctx.task.max_cost_usd,
            max_wall=ctx.task.max_wall_seconds,
        )
    return None


def reported_cost(result: AgentResult) -> Decimal:
    return Decimal(str(result.cost_usd or 0))


def charged_cost(ctx: TaskContext, result: AgentResult) -> Decimal:
    """Subscription billing has no per-token cost; count 0, not the estimate."""
    return Decimal("0") if ctx.billing_mode == "max" else reported_cost(result)


async def record(
    ctx: TaskContext, result: AgentResult, duration_ms: int, *, run_id: int, attempt: int, what: str
) -> None:
    """Add one agent call to the run's totals and publish its token usage.

    Every call, failed or not, consumes real wall time and real cost. A CLI
    that reports no usage gets no ``token_usage`` event: zeros would read as
    "free".
    """
    ctx.spend.cost_usd += charged_cost(ctx, result)
    ctx.spend.wall_ms += duration_ms
    if not result.total_tokens:
        return
    ctx.spend.tokens += result.total_tokens
    message = (
        f"{what}: input={result.input_tokens} output={result.output_tokens} "
        f"cache_write={result.cache_write_tokens} cache_read={result.cache_read_tokens} "
        f"total={result.total_tokens} task_total={ctx.spend.tokens} "
        f"resident_est={result.resident_tokens}"
    )
    await store.emit_event(
        ctx.task.id,
        run_id,
        "token_usage",
        {
            "message": message,
            "attempt": attempt,
            "input_tokens": result.input_tokens,
            "output_tokens": result.output_tokens,
            "cache_write_tokens": result.cache_write_tokens,
            "cache_read_tokens": result.cache_read_tokens,
            "attempt_total": result.total_tokens,
            "task_total": ctx.spend.tokens,
            "resident_est": result.resident_tokens,
        },
    )
    ctx.log.note("tokens", message)


async def publish_token_total(ctx: TaskContext) -> None:
    """The task's token total, once, when it ends."""
    if not ctx.spend.tokens:
        return
    message = f"task total: {ctx.spend.tokens} tokens"
    await store.emit_event(
        ctx.task.id,
        None,
        "token_usage_total",
        {"message": message, "task_total": ctx.spend.tokens},
    )
    ctx.log.note("tokens", message)
