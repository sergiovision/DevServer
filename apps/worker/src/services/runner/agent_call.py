"""One invocation of a vendor's coding-agent CLI.

Vendor specifics (argv, environment, output format, what a 429 looks like)
live in :mod:`services.agent_backends`. This module holds the shared
machinery: install-on-first-use, spawning with a timeout, retrying the same
call when the vendor rate-limits it, and surfacing stderr as task events.
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass

from config import settings
from services import agent_cli_installer, agent_mcp, provider_failure
from services import proc as proc_util
from services.agent_backends import AgentBackend, AgentResult, resolve_model
from services.retry import Backoff, RetryNotice, retry_async

from . import store

logger = logging.getLogger(__name__)

#: A vendor 429 burns no agent progress, so the same call is retried after a
#: pause instead of spending one of the task's attempts on it.
RATE_LIMIT_BACKOFF = Backoff(delays=(30, 60, 120), jitter=10)


def _failed(backend_message: str, session_id: str | None) -> AgentResult:
    return AgentResult(exit_code=-1, session_id=session_id, error=backend_message)


def _not_installed(message: str, session_id: str | None) -> AgentResult:
    result = _failed(message, session_id)
    result.not_installed = True
    return result


def worker_url() -> str:
    """Base URL an agent subprocess uses to reach this worker's lanes."""
    host = settings.worker_host if settings.worker_host not in ("0.0.0.0", "::") else "127.0.0.1"
    return f"http://{host}:{settings.worker_port}"


def lane_env(env: dict[str, str] | None, task_key: str | None) -> dict[str, str] | None:
    """Expose the agent lanes (memory, messaging, gate) to a task's agent.

    The prompt teaches the agent to ``curl
    $DEVSERVER_WORKER_URL/internal/tasks/$DEVSERVER_TASK_KEY/...``; these two
    variables make those commands work. An operator-set
    ``DEVSERVER_WORKER_URL`` (e.g. a worker behind a proxy) is kept.
    """
    if not task_key:
        return env
    env = dict(env if env is not None else os.environ)
    env.setdefault("DEVSERVER_WORKER_URL", worker_url())
    env["DEVSERVER_TASK_KEY"] = task_key
    return env


def _subprocess_env(
    backend: AgentBackend, billing_mode: str, task_key: str | None = None
) -> dict[str, str] | None:
    """The backend's env, the agent-lane variables and the Azure/OpenAI overrides.

    pydantic-settings reads the OpenAI overrides from ``.env`` but does not
    export them, so they are forwarded explicitly for the Codex CLI.
    """
    env = lane_env(backend.build_env(billing_mode=billing_mode), task_key)
    if backend.vendor != "openai" or not (settings.openai_base_url or settings.openai_api_version):
        return env
    env = dict(env if env is not None else os.environ)
    if settings.openai_base_url:
        env["OPENAI_BASE_URL"] = settings.openai_base_url
        env.setdefault("AZURE_OPENAI_ENDPOINT", settings.openai_base_url)
    if settings.openai_api_version:
        env["OPENAI_API_VERSION"] = settings.openai_api_version
        env.setdefault("AZURE_OPENAI_API_VERSION", settings.openai_api_version)
    if settings.openai_api_key:
        env.setdefault("AZURE_OPENAI_API_KEY", settings.openai_api_key)
    return env


@dataclass(frozen=True)
class AgentInvocation:
    """Everything needed to run the agent CLI once."""

    backend: AgentBackend
    worktree_path: str
    prompt: str
    model: str
    allowed_tools: str
    session_id: str | None
    timeout_minutes: int
    task_id: int
    run_id: int | None
    billing_mode: str
    max_turns: int | None
    #: Set for task runs: exposes the agent lanes via ``DEVSERVER_TASK_KEY``.
    task_key: str | None = None
    #: Opt-in per repo: let the CLI load the host's and the repo's MCP servers.
    inherit_mcp: bool = False
    #: False when the caller can switch models instead of waiting out a 429.
    wait_out_rate_limits: bool = True

    async def emit(self, event_type: str, payload: dict) -> None:
        await store.emit_event(self.task_id, self.run_id, event_type, payload)


async def run_agent(call: AgentInvocation) -> AgentResult:
    """Run the agent CLI once (plus rate-limit retries) and parse its output.

    Never raises for an agent-side failure: a missing CLI, a timeout or a
    non-zero exit all come back as an :class:`AgentResult` with a non-zero
    ``exit_code``. Cancellation propagates (and kills the CLI).
    """
    backend = call.backend
    if not await agent_cli_installer.ensure_cli(backend, on_event=call.emit):
        message = backend.not_installed_message()
        logger.error(message)
        await call.emit("log_line", {"line": message, "stream": "stderr"})
        return _not_installed(message, call.session_id)

    logger.info(
        "Running %s CLI in %s (model=%s, timeout=%dm, billing=%s)",
        backend.label,
        call.worktree_path,
        call.model,
        call.timeout_minutes,
        call.billing_mode,
    )
    retries = len(RATE_LIMIT_BACKOFF.delays) if call.wait_out_rate_limits else 0
    try:
        with agent_mcp.task_config(inherit=call.inherit_mcp) as mcp_config_path:
            exit_code, stdout, stderr = await retry_async(
                lambda: _spawn(call, mcp_config_path),
                attempts=retries + 1,
                backoff=RATE_LIMIT_BACKOFF,
                retry_on=lambda out: _is_short_rate_limit(call, *out),
                on_retry=lambda notice: _announce_backoff(call, notice),
            )
    except TimeoutError:
        message = f"{backend.label} CLI timed out after {call.timeout_minutes}m"
        return _failed(message, call.session_id)
    except FileNotFoundError:
        # The binary vanished between the availability check and the spawn.
        message = backend.not_installed_message()
        logger.error(message)
        return _not_installed(message, call.session_id)

    for line in stderr.splitlines():
        if line.strip():
            await call.emit("log_line", {"line": line, "stream": "stderr"})
    result = backend.parse_output(stdout, call.session_id)
    result.exit_code = exit_code
    result.stderr = stderr
    return result


def _is_short_rate_limit(call: AgentInvocation, exit_code: int, stdout: str, stderr: str) -> bool:
    """A 429 worth waiting out here; one that names its reset time is not."""
    if not call.backend.is_rate_limit_error(stdout, stderr, exit_code):
        return False
    result = call.backend.parse_output(stdout, call.session_id)
    result.exit_code, result.stderr = exit_code, stderr
    failure = provider_failure.detect(call.backend, result)
    return failure is None or failure.reset_at is None


async def _spawn(call: AgentInvocation, mcp_config_path: str | None) -> tuple[int, str, str]:
    """One subprocess run; returns ``(exit_code, stdout, stderr)``."""
    cmd = call.backend.build_command(
        prompt=call.prompt,
        # A floating alias ("claude-opus-latest") becomes a concrete ID here,
        # at spawn time, so stored selections follow new releases.
        model=resolve_model(call.backend.vendor, call.model),
        allowed_tools=call.allowed_tools,
        session_id=call.session_id,
        max_turns=call.max_turns,
        mcp_config_path=mcp_config_path,
    )
    stdin_payload = call.backend.stdin_payload(call.prompt)
    # stdin=DEVNULL unless the prompt goes on stdin: an inherited TTY can
    # block the CLI or leak stray bytes into the prompt.
    exit_code, stdout, stderr = await proc_util.run(
        cmd,
        cwd=call.worktree_path,
        env=_subprocess_env(call.backend, call.billing_mode, call.task_key),
        timeout=call.timeout_minutes * 60,
        stdin_devnull=stdin_payload is None,
        stdin_input=stdin_payload,
    )
    return exit_code, stdout.decode(errors="replace"), stderr.decode(errors="replace")


async def _announce_backoff(call: AgentInvocation, notice: RetryNotice) -> None:
    logger.warning(
        "%s 429 (attempt %d/%d) — sleeping %.0fs before retrying",
        call.backend.label,
        notice.retry_number,
        notice.max_retries,
        notice.sleep_seconds,
    )
    await call.emit(
        "rate_limit_backoff",
        {
            "vendor": call.backend.vendor,
            "attempt": notice.retry_number,
            "max_attempts": notice.max_retries,
            "sleep_seconds": round(notice.sleep_seconds, 1),
        },
    )
