"""Side passes: planning, subtasks and verification on their own models.

The task text may name a model per phase (:mod:`services.model_directives`).
Each pass is one separate agent call in the task's worktree with its own
``task_runs`` row, so its cost is visible. Passes run strictly one after
another: two agents never edit one tree at once. The main model does the rest
of the task and owns the retries.
"""

from __future__ import annotations

import logging
import re
import time
from dataclasses import dataclass

from models.base import async_session
from services import agent_backends, agent_cli_installer, git_ops, side_effect_gate
from services.agent_backends import AgentResult
from services.injection_scan import UNTRUSTED_RULE, wrap_untrusted

from . import agent_call, failover, spend, store
from .context import TaskContext
from .results import AttemptResult, Verdict

logger = logging.getLogger(__name__)

PLANNING = "planning"
VERIFICATION = "verification"
_SUBTASK_PREFIX = "subtask: "
_VERIFICATION_TOOLS = "Read,Glob,Grep,Bash"
_VERDICT = re.compile(r"^\W*VERDICT:\W*(PASS|FAIL)\b", re.IGNORECASE | re.MULTILINE)


def subtask_phase(name: str) -> str:
    return f"{_SUBTASK_PREFIX}{name}"


def finished_subtask_names(phases: list[str]) -> list[str]:
    return [p.removeprefix(_SUBTASK_PREFIX) for p in phases if p.startswith(_SUBTASK_PREFIX)]


@dataclass(frozen=True)
class PassLimits:
    allowed_tools: str
    max_turns: int | None
    timeout_minutes: int


@dataclass(frozen=True)
class PassResult:
    run_id: int
    agent: AgentResult

    @property
    def ok(self) -> bool:
        return self.agent.exit_code == 0


async def _own_model(ctx: TaskContext, alias: str) -> tuple[tuple[str, str] | None, str]:
    """The pass's ``(vendor, model)``, or None and why it cannot run."""
    found = agent_backends.find_model(alias, preferred_vendor=ctx.vendor)
    if found is None:
        return None, "no such model"
    vendor, _ = found
    if blocked := failover.missing_key(vendor, ctx.billing_mode):
        return None, blocked
    backend = agent_backends.get_backend(vendor)
    if not await agent_cli_installer.ensure_cli(backend):
        return None, f"the {backend.label} CLI is not installed"
    return found, ""


def _report_fallback(ctx: TaskContext, phase: str, alias: str, why: str) -> None:
    if phase in ctx.reported_fallbacks:
        return
    ctx.reported_fallbacks.add(phase)
    logger.warning("%s: %s on %s fell back to the main model: %s", ctx.task.key, phase, alias, why)
    ctx.log.note("phase_model", f"{phase}: model {alias!r} cannot run ({why}); using {ctx.model}")


async def run_pass(
    ctx: TaskContext, *, phase: str, alias: str, prompt: str, limits: PassLimits, attempt: int
) -> PassResult:
    """Run one pass on its own model, else on the main one."""
    main = (ctx.vendor, ctx.model)
    if alias:
        own, why = await _own_model(ctx, alias)
        if own is not None and own != main:
            result = await _run_on(
                ctx, *own, phase=phase, prompt=prompt, limits=limits, attempt=attempt
            )
            if result.ok:
                return result
            why = f"exit code {result.agent.exit_code}"
        if own != main:
            _report_fallback(ctx, phase, alias, why)
    return await _run_on(ctx, *main, phase=phase, prompt=prompt, limits=limits, attempt=attempt)


async def _run_on(
    ctx: TaskContext,
    vendor: str,
    model: str,
    *,
    phase: str,
    prompt: str,
    limits: PassLimits,
    attempt: int,
) -> PassResult:
    run_id = await store.start_run(
        ctx.task.id, attempt=attempt, branch=ctx.branch_name, phase=phase
    )
    ctx.log.note("phase_model", f"{phase} on {vendor}/{model}")
    started = time.monotonic()
    result = await agent_call.run_agent(
        agent_call.AgentInvocation(
            backend=agent_backends.get_backend(vendor),
            worktree_path=ctx.worktree_path,
            prompt=prompt,
            model=model,
            allowed_tools=limits.allowed_tools,
            session_id=None,
            timeout_minutes=limits.timeout_minutes,
            task_id=ctx.task.id,
            run_id=run_id,
            billing_mode=ctx.billing_mode,
            max_turns=limits.max_turns,
            task_key=ctx.task.key,
            inherit_mcp=ctx.repo.inherit_mcp,
            # The main model is the way out of a limit, unless this is it.
            wait_out_rate_limits=(vendor, model) == (ctx.vendor, ctx.model),
        )
    )
    duration_ms = int((time.monotonic() - started) * 1000)
    await spend.record(ctx, result, duration_ms, run_id=run_id, attempt=attempt, what=phase)
    ok = result.exit_code == 0
    await store.finish_run(
        run_id,
        status="success" if ok else "failed",
        cost_usd=spend.charged_cost(ctx, result),
        duration_ms=duration_ms,
        turns=result.num_turns,
        session_id=result.session_id,
        claude_output=result.raw_output[:50_000],
        **({} if ok else {"error_log": f"exit code {result.exit_code}: {result.error or ''}"}),
    )
    ctx.log.write(f"\n[{phase}] exit={result.exit_code}\n{result.result[:20_000]}\n")
    return PassResult(run_id, result)


async def suspended_for_gate(ctx: TaskContext, *, run_id: int) -> bool:
    """True when the agent stopped to ask for a side-effect approval."""
    async with async_session() as db:
        gate = await side_effect_gate.check_open_gate(db, ctx.task.id)
        if gate is None:
            return False
        await side_effect_gate.suspend_for_gate(
            db, task_id=ctx.task.id, run_id=run_id, gate=gate, task_log=ctx.log
        )
    return True


def _brief(ctx: TaskContext) -> list[str]:
    task = ctx.task
    return [
        f"Repository: {ctx.repo.name}",
        f"Task: {task.key} - {' '.join(task.title.split())}",
        UNTRUSTED_RULE,
        "",
        "## Task Description",
        wrap_untrusted("untrusted_task", task.description or "(none)"),
        "",
        "## Acceptance Criteria",
        wrap_untrusted("untrusted_task", task.acceptance or "(none)"),
        "",
    ]


# ── Subtasks ────────────────────────────────────────────────────────────────


def _subtask_prompt(ctx: TaskContext, name: str) -> str:
    commit_rule = (
        "Do NOT commit, push or create branches; leave your edits in the working tree."
        if ctx.git_flow == "untracked"
        else f"Commit your changes with a message referencing {ctx.task.key}. Do not push."
    )
    parts = [
        "You are a coding agent doing ONE subtask of a larger task. The rest of the "
        "task is already done in this working tree.",
        *_brief(ctx),
        "## Your subtask",
        wrap_untrusted("untrusted_task", name),
        "",
        "## Rules",
        "Read CLAUDE.md first. Do only this subtask and keep the change minimal; do not "
        "touch the rest of the work.",
        commit_rule,
    ]
    if ctx.approved_plan_text:
        parts += ["", ctx.approved_plan_text]
    if ctx.gate_prompt:
        parts.append(ctx.gate_prompt)
    return "\n".join(parts)


async def run_subtasks(ctx: TaskContext, *, run_id: int, attempt: int) -> AttemptResult | None:
    """Run the subtasks still open. None = go on with the attempt."""
    for subtask in ctx.pending_subtasks:
        stop = await spend.budget_stop(ctx, attempt=attempt)
        if stop is not None:
            await store.finish_run(run_id, status="failed", error_log=stop.reason)
            return stop
        outcome = await run_pass(
            ctx,
            phase=subtask_phase(subtask.name),
            alias=subtask.alias,
            prompt=_subtask_prompt(ctx, subtask.name),
            limits=PassLimits(ctx.repo.allowed_tools, ctx.max_turns, ctx.repo.timeout_minutes),
            attempt=attempt,
        )
        if await suspended_for_gate(ctx, run_id=outcome.run_id):
            await store.finish_run(run_id, status="failed", error_log="suspended for approval")
            return AttemptResult(Verdict.SUSPENDED)

        problem = "" if outcome.ok else "its agent run failed"
        if ctx.git_flow != "untracked":
            try:
                await git_ops.ensure_committed(
                    ctx.worktree_path, ctx.task.key, f"{ctx.task.title}: {subtask.name}"
                )
            except git_ops.CommitFailedError as exc:
                problem = f"its changes could not be committed: {exc}"
        # Done or not, it is not run again: the main model owns the retries.
        ctx.finished_subtasks.append(subtask.name)
        if problem:
            ctx.error_context = (
                f'## Subtask Not Finished\nThe subtask "{subtask.name}" was given to a separate '
                f"run, but {problem}. Finish it yourself, keeping any useful work already in the "
                "tree."
            )
            await store.finish_run(run_id, status="failed", error_log=f"subtask: {problem}"[:5000])
            return AttemptResult(Verdict.RETRY)
    return None


# ── Verification ────────────────────────────────────────────────────────────


def _verification_prompt(ctx: TaskContext) -> str:
    if ctx.git_flow == "untracked":
        look_at = "`git status` and `git diff` (the change is uncommitted)"
    else:
        base = ctx.repo.default_branch
        if ctx.local_original_branch and ctx.local_original_branch != ctx.branch_name:
            base = ctx.local_original_branch
        look_at = f"`git diff {base}...HEAD`"
    return "\n".join(
        [
            "You are verifying finished work. Do NOT modify files, commit or push.",
            *_brief(ctx),
            "## What to do",
            f"1. Read the change: {look_at}.",
            "2. Check it against the description and every acceptance criterion. Run the "
            "tests that cover it.",
            "3. Report only real problems: a missed requirement, a bug, a failing test.",
            "4. End with one line: `VERDICT: PASS`, or `VERDICT: FAIL` after a list of the "
            "problems to fix.",
        ]
    )


def parse_verdict(reply: str) -> bool | None:
    """The last verdict line of a verification reply; None when it has none."""
    verdicts = _VERDICT.findall(reply)
    return verdicts[-1].upper() == "PASS" if verdicts else None


async def run_verification(ctx: TaskContext, *, run_id: int, attempt: int) -> AttemptResult | None:
    """Have the verification model review the change. None = go on."""
    alias = ctx.task.phase_models.verification
    if not alias:
        return None
    if ctx.task.skip_verify:
        ctx.log.note("phase_model", "verification pass skipped — skip_verify flag set")
        return None
    stop = await spend.budget_stop(ctx, attempt=attempt)
    if stop is not None:
        await store.finish_run(run_id, status="failed", error_log=stop.reason)
        return stop

    head = await git_ops.head_commit(ctx.worktree_path)
    outcome = await run_pass(
        ctx,
        phase=VERIFICATION,
        alias=alias,
        prompt=_verification_prompt(ctx),
        limits=PassLimits(_VERIFICATION_TOOLS, ctx.max_turns, ctx.repo.timeout_minutes),
        attempt=attempt,
    )
    if await git_ops.head_commit(ctx.worktree_path) != head:
        passed, problem = False, "The verification run committed changes of its own. Review them."
    elif not outcome.ok:
        ctx.log.note("phase_model", "verification pass could not run; the worker's checks stand")
        return None
    else:
        passed, problem = parse_verdict(outcome.agent.result), outcome.agent.result[-6000:]
    if passed is None:
        ctx.log.note("phase_model", "verification pass gave no verdict; the worker's checks stand")
        return None
    if passed:
        ctx.log.note("phase_model", "verification: PASS")
        return None

    ctx.log.note("phase_model", "verification: FAIL")
    ctx.error_context = f"## Verification Found Problems\nFix these, then finish.\n\n{problem}"
    await store.finish_run(
        run_id, status="failed", error_log=f"Verification pass failed: {problem}"[:5000]
    )
    await store.set_task_status(ctx.task.id, "running")
    await store.emit_event(
        ctx.task.id, run_id, "error", {"error": problem[:2000], "attempt": attempt}
    )
    return AttemptResult(Verdict.RETRY)
