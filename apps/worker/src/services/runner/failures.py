"""How a failed attempt turns into the next step.

A *provider* failure (:mod:`services.provider_failure`: quota, outage, missing
CLI) says nothing about the work, so it never spends an attempt; the loop in
:mod:`.phases` switches model or waits. A rejected API key stops the run.

Everything else is failed *work*. It is classified (:mod:`services.error_classifier`) into a targeted
hint for the next attempt's prompt. The same error class twice, or a "hard"
class, means retrying the same model will not help, so the attempt loop is
told to escalate (to the backup model, or to a failed task).
"""

from __future__ import annotations

import asyncio
import logging

from services import error_classifier, git_ops, provider_failure
from services.agent_backends import AgentBackend, AgentResult
from services.retry import Backoff

from . import store
from .context import TaskContext
from .preflight import PreflightOutcome, PreflightVerdict
from .results import AttemptResult, Verdict

logger = logging.getLogger(__name__)

#: Pauses for a provider limit that named no reset time, with no backup left.
ATTEMPT_RATE_LIMIT_BACKOFF = Backoff(delays=(60, 120, 240))
#: The same error class this many times means retrying will not help.
ESCALATE_AFTER_REPEATS = 2
#: Claude Code's words when ``--resume`` names a session it does not have.
_LOST_SESSION = "No conversation found"


def _is_max_turns(backend: AgentBackend, result: AgentResult) -> bool:
    # Antigravity signals "turn limit reached" with exit code 53 only.
    google_turn_limit = backend.vendor == "google" and result.exit_code == 53
    return google_turn_limit or result.subtype == "error_max_turns"


async def agent_failed(
    ctx: TaskContext,
    backend: AgentBackend,
    result: AgentResult,
    *,
    run_id: int,
    attempt: int,
    duration_ms: int,
) -> AttemptResult:
    if _is_max_turns(backend, result):
        # Progress was made; resume the same session on the next attempt.
        ctx.session_id = result.session_id
        ctx.log.write(
            f"\n[Attempt {attempt}] PAUSED: max_turns reached (turns={result.num_turns})"
            f" — will resume session {result.session_id}\n"
        )
        await store.finish_run(
            run_id,
            status="failed",
            error_log="max_turns reached, resuming",
            duration_ms=duration_ms,
        )
        return AttemptResult(Verdict.RETRY)

    failure = provider_failure.detect(backend, result)
    if failure is not None and not _is_login_problem(ctx, backend, failure):
        return await _provider_failed(
            ctx, backend, result, failure, run_id=run_id, attempt=attempt, duration_ms=duration_ms
        )
    if _LOST_SESSION in backend.error_text(result):
        ctx.session_id = None  # resuming it again would fail the same way

    reason = "; ".join(result.errors) if result.errors else f"exit code {result.exit_code}"
    if result.subtype:
        reason = f"{result.subtype}: {reason}"
    logger.error("Agent failed on attempt %d/%d: %s", attempt, ctx.repo.max_retries, reason)
    ctx.log.write(f"\n[Attempt {attempt}] FAILED: {reason}\n")

    error_class = await _classify(ctx, result.raw_output, run_id=run_id, source=None)
    await store.finish_run(run_id, status="failed", error_log=reason[:500], duration_ms=duration_ms)
    return _retry_or_escalate(ctx, error_class)


def _is_login_problem(
    ctx: TaskContext, backend: AgentBackend, failure: provider_failure.ProviderFailure
) -> bool:
    """A credential error on a subscription run: there is no API key to reject."""
    return failure.key == provider_failure.KEY_REJECTED and not backend.requires_api_key(
        ctx.billing_mode
    )


async def _provider_failed(
    ctx: TaskContext,
    backend: AgentBackend,
    result: AgentResult,
    failure: provider_failure.ProviderFailure,
    *,
    run_id: int,
    attempt: int,
    duration_ms: int,
) -> AttemptResult:
    """Record a provider failure. ``ctx.error_context`` stays about the work."""
    logger.warning("Provider failure on attempt %d: %s (%s)", attempt, failure.key, failure.detail)
    ctx.log.write(f"\n[Attempt {attempt}] {failure.key}: {failure.detail}\n")
    await store.emit_event(
        ctx.task.id,
        run_id,
        "error_classified",
        {
            "class": failure.key,
            "severity": "provider",
            "hint": failure.detail,
            "vendor": backend.vendor,
            "reset_at": failure.reset_at.isoformat() if failure.reset_at else None,
        },
    )
    await store.finish_run(
        run_id,
        status="failed",
        error_log=f"{failure.key}: {failure.detail}"[:500],
        duration_ms=duration_ms,
        claude_output=result.raw_output[-50_000:],
    )

    if failure.key == provider_failure.KEY_REJECTED:
        reason = (
            f"{backend.label} rejected the API key (wrong, revoked or out of credit). "
            f"Fix {backend.api_key_env} and run the task again. {failure.detail}"
        )
        await store.emit_event(
            ctx.task.id, run_id, "api_key_rejected", {"vendor": backend.vendor, "error": reason}
        )
        return AttemptResult(Verdict.KEY_REJECTED, reason=reason)

    reason = f"{failure.key} on {backend.vendor}/{ctx.model}: {failure.detail}"
    if failure.key == provider_failure.CONTEXT_OVERFLOW:
        return AttemptResult(Verdict.CONTEXT_OVERFLOW, reason=reason)
    if result.num_turns > 0:
        ctx.session_id = result.session_id  # the work so far is in this session
    return AttemptResult(
        Verdict.PROVIDER_FAILED,
        reason=reason,
        reset_at=failure.reset_at,
        transient=failure.key in (provider_failure.RATE_LIMIT, provider_failure.OUTAGE),
    )


async def wait_out_provider(ctx: TaskContext, result: AttemptResult) -> bool:
    """Pause for a passing limit or outage. False when waiting is pointless."""
    if not result.transient or result.reset_at is not None:
        return False
    if ctx.provider_waits >= len(ATTEMPT_RATE_LIMIT_BACKOFF.delays):
        logger.warning("Provider still unavailable after %d waits", ctx.provider_waits)
        return False
    wait_seconds = ATTEMPT_RATE_LIMIT_BACKOFF.delay(ctx.provider_waits)
    ctx.provider_waits += 1
    await store.emit_event(
        ctx.task.id,
        None,
        "log_line",
        {
            "line": f"[provider] waiting {wait_seconds:.0f}s (#{ctx.provider_waits})",
            "stream": "stderr",
        },
    )
    ctx.log.note("provider", f"sleeping {wait_seconds:.0f}s before trying again")
    await asyncio.sleep(wait_seconds)
    return True


async def commit_failed(
    ctx: TaskContext, error: git_ops.CommitFailedError, *, run_id: int, attempt: int
) -> AttemptResult:
    """The agent finished but its changes could not be committed."""
    logger.error("Commit failed on attempt %d: %s", attempt, error)
    ctx.log.write(f"\n[Attempt {attempt}] COMMIT FAILED: {error}\n")
    ctx.error_context = (
        "## Previous Attempt Not Committed\n"
        "Your changes are still in the working tree, but committing them failed. Make the "
        "commit succeed (fix what the hook reports) without discarding the work.\n\n"
        f"{str(error)[-3000:]}"
    )
    await store.finish_run(run_id, status="failed", error_log=str(error)[:5000])
    await store.emit_event(
        ctx.task.id, run_id, "error", {"error": str(error)[:2000], "attempt": attempt}
    )
    return AttemptResult(Verdict.RETRY)


async def delivery_failed(
    ctx: TaskContext, error: git_ops.DeliveryError, *, run_id: int
) -> AttemptResult:
    """The remote refused verified work; no other attempt or model can fix that."""
    logger.error("Delivery of %s failed: %s", ctx.task.key, error)
    ctx.log.note("delivery", f"FAILED — {error}")
    await store.finish_run(run_id, status="failed", error_log=f"delivery failed: {error}"[:5000])
    await store.emit_event(ctx.task.id, run_id, "error", {"error": f"delivery failed: {error}"})
    return AttemptResult(Verdict.DELIVERY_FAILED, reason=f"Delivery failed: {error}")


async def _classify(
    ctx: TaskContext, output: str, *, run_id: int, source: str | None
) -> error_classifier.ErrorClass | None:
    """Turn a failure into a targeted hint for the next attempt's prompt."""
    error_class = error_classifier.classify(output)
    ctx.error_context = error_classifier.build_remediation_block(error_class, output)
    if error_class is None:
        return None
    ctx.error_class_counts[error_class.key] += 1
    payload = {
        "class": error_class.key,
        "severity": error_class.severity,
        "hint": error_class.hint,
        "repeat": ctx.error_class_counts[error_class.key],
    }
    if source:
        payload["source"] = source
    await store.emit_event(ctx.task.id, run_id, "error_classified", payload)
    return error_class


def _retry_or_escalate(
    ctx: TaskContext, error_class: error_classifier.ErrorClass | None
) -> AttemptResult:
    if error_class is None:
        return AttemptResult(Verdict.RETRY)
    repeats = ctx.error_class_counts[error_class.key]
    if repeats >= ESCALATE_AFTER_REPEATS or error_class.severity == "hard":
        logger.warning(
            "Escalating: error class %s repeated %d times (severity=%s)",
            error_class.key,
            repeats,
            error_class.severity,
        )
        return AttemptResult(Verdict.ESCALATE)
    return AttemptResult(Verdict.RETRY)


async def verify_failed(
    ctx: TaskContext, error: str, *, run_id: int, attempt: int
) -> AttemptResult:
    logger.error("Verification failed on attempt %d", attempt)
    error_class = await _classify(ctx, error, run_id=run_id, source="verifier")
    await store.finish_run(
        run_id, status="failed", error_log=f"Verification failed: {error[:5000]}"
    )
    await store.set_task_status(ctx.task.id, "running")
    await store.emit_event(
        ctx.task.id, run_id, "error", {"error": error[:2000], "attempt": attempt}
    )
    return _retry_or_escalate(ctx, error_class)


async def preflight_failed(
    ctx: TaskContext, preflight: PreflightOutcome, *, run_id: int
) -> AttemptResult:
    if preflight.verdict is PreflightVerdict.HARD_FAILURE:
        logger.error("PR preflight hard failure on %s: %s", ctx.task.key, preflight.violations_text)
        await store.finish_run(
            run_id,
            status="failed",
            error_log=f"pr_preflight hard failure: {preflight.violations_text[:500]}",
        )
        return AttemptResult(
            Verdict.BLOCKED, reason=preflight.violations_text, violations=preflight.violations
        )

    # Scope creep only: recoverable, with a targeted hint for the retry.
    ctx.error_context = preflight.hint
    await store.finish_run(
        run_id,
        status="failed",
        error_log=f"pr_preflight scope creep: {preflight.violations_text[:500]}",
    )
    await store.set_task_status(ctx.task.id, "running")
    return AttemptResult(Verdict.RETRY)
