"""The phases of a coding-task run, in the order the orchestrator calls them.

1. :func:`prepare_workspace` — mark the task running, check out the code.
2. :func:`gather_evidence`   — repo map, reality signal, memory recall, the
   optional plan gate; may stop the run before any agent attempt.
3. :func:`run_all_attempts`  — the primary model's attempts, then the backup
   model's, through one shared :func:`run_attempts`; parks the task when every
   model is out of quota.
4. :func:`finalise`          — save unfinished work and tidy the checkout.
"""

from __future__ import annotations

import logging
from dataclasses import replace
from datetime import datetime

from models.base import async_session
from services import (
    agent_backends,
    app_settings,
    compaction,
    corpus,
    git_ops,
    plan_gate,
    post_completion,
    side_effect_gate,
    skills,
    telemetry,
)
from services.agent_backends import AgentBackend
from services.notify import notify

from . import evidence, failover, parking, spend, store
from .attempt import run_attempt
from .context import TaskContext
from .failures import wait_out_provider
from .results import AttemptResult, Verdict

logger = logging.getLogger(__name__)

#: After this many attempts with one model the transcript is summarised and
#: the next attempt starts a fresh session from the summary.
COMPACT_AFTER_ATTEMPTS = 3
#: Outcomes of the primary model that hand the task to the backup.
_FAILOVER_VERDICTS = (Verdict.RETRY, Verdict.ESCALATE, Verdict.PROVIDER_FAILED)

_CONTINUATION_NUDGE = (
    "## Continuation — human-initiated\n"
    "The operator has resumed this task. Resume where "
    "you left off and finish the implementation. Commit "
    "your changes when done."
)


async def prepare_workspace(ctx: TaskContext) -> None:
    task, repo = ctx.task, ctx.repo
    await store.set_task_status(task.id, "running")
    # The OTel root span must open before the first event so events attach.
    telemetry.start_task_span(
        task.id, task.key, vendor=task.vendor, model=ctx.model, mode=task.mode, repo_name=repo.name
    )
    await store.emit_event(task.id, None, "status_change", {"status": "running"})
    await notify.task_start(
        task_key=task.key,
        title=task.title,
        repo_name=repo.name,
        mode=task.mode,
        vendor=task.vendor,
        model=ctx.model,
    )

    if repo.is_local:
        # Local repos run inside the operator's own folder; never a copy.
        local_root = git_ops.resolve_local_root(repo.gitea_url)
        ctx.local_original_branch = await git_ops.get_current_branch(local_root)
        ctx.worktree_path, ctx.branch_name = await git_ops.setup_local_repo(
            local_root=repo.gitea_url,
            task_key=task.key,
            git_flow=ctx.git_flow,
            continuation=ctx.keeps_checkout,
        )
    else:
        ctx.worktree_path, ctx.branch_name = await git_ops.setup_worktree(
            repo_name=repo.name,
            clone_url=repo.clone_url,
            default_branch=repo.default_branch,
            task_key=task.key,
            gitea_token=repo.gitea_token,
            provider=repo.provider,
            continuation=ctx.keeps_checkout,
        )


async def gather_evidence(ctx: TaskContext) -> bool:
    """Collect the prompt's context blocks. False means: stop, task is blocked."""
    task = ctx.task
    if task.is_continuation:
        ctx.log.note("continuation", "skipping Phase 1 evidence pipeline")
        if ctx.session_id:
            ctx.error_context = _CONTINUATION_NUDGE
    elif ctx.resume is not None and ctx.session_id:
        ctx.log.note("resume", "back after the quota wait; the session already has the evidence")
    else:
        await evidence.build_repo_map(ctx)
        await evidence.run_reality_gate(ctx)
        # A parked run passed the abstain gate before it was parked.
        if ctx.resume is None and await evidence.abstains(ctx):
            return False
        await evidence.recall_memory(ctx)

    async with async_session() as db:
        ctx.agent_lanes = await app_settings.get_bool_setting(db, "agent_lanes_prompt", False)
        if await side_effect_gate.is_enabled(db):
            ctx.gate_prompt = "\n".join(side_effect_gate.render_gate_prompt_block())
        ctx.skill_prompt = await skills.get_skill_body_for_task(db, task.id)

    if ctx.keeps_checkout:
        return True  # already planned (a parked run brings its plan along)
    if task.mode == "interactive":
        plan = await plan_gate.await_approved_plan(ctx)
        if plan is None:
            return False
        ctx.approved_plan_text = plan.render_for_prompt()
        ctx.preflight_allowlist = list(plan.files_to_touch) or None
        ctx.log.note("plan_gate", "plan approved, proceeding to implementation")
    elif task.phase_models.planning:
        plan = await plan_gate.draft_plan_only(ctx)
        ctx.approved_plan_text = plan.render_for_prompt(approved=False) if plan else ""
    return True


async def run_attempts(ctx: TaskContext, backend: AgentBackend) -> AttemptResult:
    """Up to ``max_retries`` attempts with the current model.

    Only failed *work* uses up an attempt. A provider failure is waited out
    when it may pass and no other model is available, else handed upwards.
    """
    result = AttemptResult(Verdict.RETRY)
    while _attempts_used(ctx) < ctx.repo.max_retries:
        attempt = _attempts_used(ctx) + 1
        if attempt > COMPACT_AFTER_ATTEMPTS and not ctx.auto_compacted:
            await _compact_transcript(
                ctx, why=f"attempt {attempt} > threshold {COMPACT_AFTER_ATTEMPTS}"
            )
        result = await run_attempt(
            ctx, backend, attempt=attempt, is_backup=ctx.failover_label is not None
        )
        match result.verdict:
            case Verdict.RETRY:
                _use_attempt(ctx)
            case Verdict.CONTEXT_OVERFLOW:
                if ctx.overflow_recovered or ctx.failover_label is not None:
                    ctx.session_id = None  # too long for this model; do not carry it over
                    return replace(result, verdict=Verdict.PROVIDER_FAILED)
                ctx.overflow_recovered = True
                await _compact_transcript(ctx, why="context overflow")
                ctx.session_id = None  # even without a summary, start over small
            case Verdict.PROVIDER_FAILED:
                if failover.has_backup(ctx) or not await wait_out_provider(ctx, result):
                    return result
            case Verdict.ESCALATE:
                _use_attempt(ctx)
                return result
            case _:
                return result
    return result


def _attempts_used(ctx: TaskContext) -> int:
    return ctx.primary_attempts if ctx.failover_label is None else ctx.backup_attempts


def _use_attempt(ctx: TaskContext) -> None:
    if ctx.failover_label is None:
        ctx.primary_attempts += 1
    else:
        ctx.backup_attempts += 1


async def run_all_attempts(ctx: TaskContext) -> AttemptResult:
    """The primary model's attempts, then the backup model's if they all fail."""
    result = await run_attempts(ctx, agent_backends.get_backend(ctx.vendor))
    if result.verdict not in _FAILOVER_VERDICTS:
        return result
    resets = [result.reset_at] if result.reset_at else []
    backup = await failover.switch_to_backup(ctx)
    if backup is not None:
        result = await run_attempts(ctx, backup)
        if result.reset_at:
            resets.append(result.reset_at)
    if result.verdict is Verdict.PROVIDER_FAILED:
        return _park_or_give_up(ctx, result, resets)
    return result


def _park_or_give_up(
    ctx: TaskContext, result: AttemptResult, resets: list[datetime]
) -> AttemptResult:
    """No model is left: wait for the earliest quota reset, or fail."""
    waited = ctx.resume.waited_seconds if ctx.resume else 0
    wait = parking.wait_until(resets, waited_seconds=waited)
    if wait is None:
        return replace(result, reason=f"{parking.ROTATION_EXHAUSTED}: {result.reason}")
    ctx.park_request = parking.ParkRequest(
        delay=wait, resume=ctx.resume_state(waited_seconds=waited + int(wait.total_seconds()))
    )
    return replace(result, verdict=Verdict.PARKED)


async def _compact_transcript(ctx: TaskContext, *, why: str) -> None:
    """Summarise earlier attempts so the context window stays bounded. Once."""
    ctx.auto_compacted = True
    ctx.log.write(f"\n[auto-compact] {why}; summarising transcript\n")
    async with async_session() as db:
        result = await compaction.compact_task(db, task_id=ctx.task.id, reason="auto_after_retries")
    if result["ok"]:
        ctx.compacted_context = result["summary"]
        ctx.session_id = None  # the summary is now the whole history
        ctx.log.write(f"[auto-compact] OK — {result['chars_in']} → {result['chars_out']} chars\n")


async def finalise(ctx: TaskContext, *, success: bool) -> None:
    """Save unfinished work and tidy up what the task no longer needs."""
    telemetry.end_task_span(ctx.task.id, success=success)
    ctx.log.finished(ctx.task.key, success=success)
    if ctx.park_request is None:
        await spend.publish_token_total(ctx)
        # The terminal status is already written. Never raises; the follow-up
        # itself (if one is configured) runs in the background.
        await post_completion.after_completion(ctx.task.id)
    if not ctx.worktree_path:
        return  # failed before the checkout existed

    # A WIP commit lets a continuation resume from the agent's work.
    if not success and await failover.save_wip(ctx):
        logger.info("Saved uncommitted work as WIP commit on %s", ctx.branch_name)

    if ctx.repo.is_local:
        # The operator's own checkout: never reset; just restore their branch.
        if ctx.git_flow != "untracked":
            await git_ops.restore_local_branch(ctx.repo.gitea_url, ctx.local_original_branch)
    else:
        # After a failure the worktree stays for inspection and Continue; with
        # the untracked flow its uncommitted edits are the deliverable.
        if success and ctx.git_flow != "untracked":
            await git_ops.remove_task_worktree(ctx.repo.name, ctx.task.key)
        await git_ops.sync_base_checkout(ctx.repo.name, ctx.repo.default_branch)

    if success:
        # After the restore/sync: the corpus must index the default/operator
        # branch, never the task's agent/* branch.
        kinds = await corpus.auto_index(
            ctx.repo.id,
            provider=ctx.repo.provider,
            local_root=ctx.repo.gitea_url,
            name=ctx.repo.name,
        )
        if kinds:
            ctx.log.note("corpus", f"re-indexing {', '.join(kinds)} in the background")
