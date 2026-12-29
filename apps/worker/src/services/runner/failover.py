"""Which model takes over when the primary cannot go on."""

from __future__ import annotations

import logging

from services import agent_backends, git_ops
from services.agent_backends import AgentBackend
from services.notify import notify

from . import store
from .context import TaskContext

logger = logging.getLogger(__name__)


def _target(ctx: TaskContext) -> tuple[str, str] | None:
    """The configured backup ``(vendor, model)``; None when it changes nothing."""
    vendor = ctx.task.backup_vendor or ctx.task.vendor
    model = ctx.task.backup_model or ctx.model
    return None if (vendor, model) == (ctx.task.vendor, ctx.model) else (vendor, model)


def missing_key(vendor: str, billing_mode: str) -> str:
    """Why ``vendor`` cannot be billed in this mode, '' when it can.

    An ``api`` run must never land on a vendor's subscription login because
    its key happens to be missing.
    """
    backend = agent_backends.get_backend(vendor)
    if not backend.requires_api_key(billing_mode) or backend.has_api_key():
        return ""
    return f"{backend.label} has no API key configured ({backend.api_key_env})"


def has_backup(ctx: TaskContext) -> bool:
    """True while a usable backup model is still in reserve."""
    if ctx.failover_label is not None:
        return False
    target = _target(ctx)
    return target is not None and _blocked(ctx, target[0]) == ""


def _blocked(ctx: TaskContext, vendor: str) -> str:
    # Staying on the same vendor cannot change how the run is billed.
    return "" if vendor == ctx.task.vendor else missing_key(vendor, ctx.billing_mode)


async def switch_to_backup(ctx: TaskContext) -> AgentBackend | None:
    """Fail over to the backup vendor/model; None when none is usable."""
    task = ctx.task
    target = _target(ctx)
    if target is None:
        return None
    to_vendor, to_model = target
    if blocked := _blocked(ctx, to_vendor):
        logger.warning("Backup of %s skipped: %s", task.key, blocked)
        ctx.log.note("vendor_failover", f"backup skipped — {blocked}")
        await store.emit_event(
            task.id, None, "log_line", {"line": f"[failover] backup skipped: {blocked}"}
        )
        return None

    vendor_switch = to_vendor != task.vendor
    from_label, to_label = f"{task.vendor}/{ctx.model}", f"{to_vendor}/{to_model}"
    logger.info("Primary %s exhausted — failing over to %s", from_label, to_label)
    ctx.log.banner(f"[vendor_failover] switching {from_label} → {to_label}")
    if vendor_switch:
        await store.emit_event(
            task.id,
            None,
            "vendor_failover",
            {
                "from_vendor": task.vendor,
                "from_model": ctx.model,
                "to_vendor": to_vendor,
                "to_model": to_model,
            },
        )
        await notify.vendor_failover(
            task_key=task.key,
            repo_name=ctx.repo.name,
            from_vendor=task.vendor,
            from_model=ctx.model,
            to_vendor=to_vendor,
            to_model=to_model,
        )
        ctx.session_id = None  # sessions do not carry across vendors
    else:
        await store.emit_event(
            task.id, None, "backup_model_switch", {"from_model": ctx.model, "to_model": to_model}
        )
        await notify.text(f"🔄 *{task.key}* primary model failed — switching to backup: {to_model}")

    ctx.failover_label = to_label if vendor_switch else to_model
    ctx.model = to_model
    ctx.vendor = to_vendor
    ctx.error_class_counts.clear()
    await save_wip(ctx)
    return agent_backends.get_backend(to_vendor)


async def save_wip(ctx: TaskContext) -> bool:
    """Commit unfinished work so the next model or a continuation can use it."""
    if ctx.git_flow == "untracked":
        return False
    try:
        return await git_ops.ensure_committed(
            ctx.worktree_path, ctx.task.key, f"WIP: {ctx.task.title}"
        )
    except git_ops.CommitFailedError as exc:
        # The edits stay in the working tree, which is kept as well.
        logger.warning("WIP commit for %s failed: %s", ctx.task.key, exc)
        ctx.log.note("wip", f"could not commit unfinished work: {exc}")
        return False
