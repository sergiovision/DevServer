"""Agent backend abstraction — decouples DevServer from Anthropic's CLI.

Historically ``agent_runner._run_claude`` was hard-coded to shell out to
``claude -p "..."``. That works while Anthropic is the only vendor, and
breaks the moment you want a wingman that survives an Anthropic outage,
rate limit, or policy change.

This module introduces a narrow :class:`AgentBackend` protocol that
covers everything a coding-agent CLI needs to do from DevServer's
perspective:

    1. Build the CLI command for a given (prompt, model, tools, session)
       tuple.
    2. Build the subprocess environment (per-vendor API key, or stripped
       of the API key to force an OAuth / subscription login).
    3. Detect a rate-limit failure in the combined stdout+stderr+exit_code
       shape — each vendor has a different 429 format.
    4. Parse the CLI's JSON output into a normalised :class:`AgentResult`.

The actual subprocess spawning, timeout handling, rate-limit retry loop,
and task-event emission all live in ``agent_runner._run_agent`` which
calls into the backend through this interface. That keeps vendor-specific
knowledge in one file per vendor and lets the runner stay vendor-agnostic.

Current backends:
    - :class:`ClaudeBackend` (Anthropic) — fully implemented, production tested
    - :class:`AntigravityBackend` (Google) — ``agy`` CLI, verified on 1.0.10
    - :class:`OpenAIBackend` (Codex CLI) — verified against Codex JSONL/CLI contract
    - :class:`GLMBackend`    (Zhipu AI)   — wraps Claude Code CLI via ``glm`` launcher

Only ``claude`` is exercised end-to-end against a live account as of this commit.
The Codex command, authentication environment, and JSONL parser have regression
coverage; the remaining backends are structurally complete so that adding a real fallback is a small change
(swap the CLI binary name, verify the JSON shape, done) rather than a
full refactor.

The registry is available as :data:`VENDOR_MODELS` and :data:`VENDOR_LABELS`
— the web UI reads these via a lightweight HTTP endpoint to populate the
two-step "vendor → model" combobox on the task form.
"""

from __future__ import annotations

import contextlib
import json
import logging
import os
import re
import shutil
import sys
import tomllib
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import ClassVar

from config import settings
from services import model_aliases

logger = logging.getLogger(__name__)

#: Windows needs two CLI-spawning workarounds that are unnecessary — and that
#: we deliberately keep *off* — on macOS / Linux: delivering the prompt on
#: stdin (cmd.exe's ~8191-char command-line limit) and resolving the npm
#: ``.CMD`` shim to a full path (``CreateProcess`` ignores ``PATHEXT``). Both
#: are gated on this flag so the POSIX spawn path stays exactly as it was
#: before Windows support landed: prompt passed as an argv element, binary
#: spawned by its bare name via the OS ``PATH`` lookup.
_IS_WINDOWS = sys.platform == "win32"


def _running_as_root() -> bool:
    """True when the worker process runs as uid 0 (the Docker default).

    Used to decide whether the Claude/GLM CLI needs ``IS_SANDBOX=1`` to be
    allowed to run ``--dangerously-skip-permissions`` (which it otherwise
    refuses under root for security reasons).
    """
    try:
        return hasattr(os, "geteuid") and os.geteuid() == 0
    except Exception:
        return False


class CLINotInstalledError(RuntimeError):
    """Raised/surfaced when a vendor's CLI binary is not on $PATH."""


# ── Model registry: the single source of model IDs ──────────────────────────
#
# Every model ID the worker or the dashboard knows lives here. The web app
# reads it through ``GET /internal/agent-registry``; other Python modules use
# the lookup helpers below instead of string literals, so a model release is
# one edit in one file.
#
# ``deprecated`` models are two or more generations old: hidden from the
# picker, but still accepted wherever a task or repo already stores them.
# Users may also type any free-form model string — this is a menu, not an
# allow-list. A stored selection may also be a floating alias such as
# ``claude-opus-latest`` (see ``services.model_aliases``); ``resolve_model``
# turns it into the newest matching ID here at call time.


@dataclass(frozen=True)
class ModelInfo:
    id: str
    label: str
    is_default: bool = False
    deprecated: bool = False


def _model(id: str, label: str, *, default: bool = False) -> ModelInfo:
    return ModelInfo(id=id, label=label, is_default=default)


def _legacy(id: str, label: str) -> ModelInfo:
    return ModelInfo(id=id, label=label, deprecated=True)


VENDOR_MODELS: dict[str, tuple[ModelInfo, ...]] = {
    # Anthropic models page, 2026-12. The Mythos tier is deliberately absent:
    # it is only served to approved organisations. Opus / Sonnet 5.6 need
    # Claude Code >= 2.1.355 (the ``claude_code_version`` pin).
    "anthropic": (
        _model("claude-sonnet-5-6", "Claude Sonnet 5.6 (default, Max)", default=True),
        _model("claude-opus-5-6", "Claude Opus 5.6 (flagship — agentic coding, long-horizon)"),
        _model("claude-fable-5-2", "Claude Fable 5.2 (most capable, premium)"),
        _model("claude-haiku-5-5", "Claude Haiku 5.5 (fast, affordable)"),
        _model("claude-sonnet-5-5", "Claude Sonnet 5.5"),
        _model("claude-opus-5-5", "Claude Opus 5.5"),
        _model("claude-fable-5-1", "Claude Fable 5.1"),
        _legacy("claude-sonnet-5", "Claude Sonnet 5"),
        _legacy("claude-opus-5", "Claude Opus 5"),
        _legacy("claude-fable-5", "Claude Fable 5"),
        _legacy("claude-opus-4-8", "Claude Opus 4.8"),
        _legacy("claude-opus-4-7", "Claude Opus 4.7"),
        _legacy("claude-opus-4-6", "Claude Opus 4.6"),
        _legacy("claude-sonnet-4-6", "Claude Sonnet 4.6"),
        _legacy("claude-haiku-4-5-20251001", "Claude Haiku 4.5"),
        _legacy("claude-opus-4-5", "Claude Opus 4.5"),
        _legacy("claude-sonnet-4-5", "Claude Sonnet 4.5"),
    ),
    # The picker rows are exactly what ``agy models`` lists (Antigravity CLI
    # 1.6.1, 2026-12-22): ``--model`` is validated strictly, so offering
    # anything else kills the task at spawn. The reasoning effort is part of
    # the slug; Helium carries no generation number. 1.6.1 renamed Argon to
    # Carbon and dropped 3.8 Flash and GPT-OSS; the ``_legacy`` rows are slugs
    # agy no longer serves, which ``AntigravityBackend`` remaps at spawn. agy
    # also serves Claude under its own effort-suffixed slugs.
    "google": (
        _model(
            "gemini-4-hydrogen-high",
            "Gemini 4 Hydrogen (High) — fast coding & reasoning, default",
            default=True,
        ),
        _model("gemini-4-hydrogen-xhigh", "Gemini 4 Hydrogen (XHigh) — deeper reasoning"),
        _model("gemini-4-hydrogen-medium", "Gemini 4 Hydrogen (Medium) — balanced"),
        _model("gemini-4-hydrogen-low", "Gemini 4 Hydrogen (Low) — fastest"),
        _model("gemini-4-neon-high", "Gemini 4 Neon (High) — frontier agentic coding"),
        _model("gemini-4-neon-xhigh", "Gemini 4 Neon (XHigh) — maximum Neon effort"),
        _model("gemini-4-neon-medium", "Gemini 4 Neon (Medium) — balanced"),
        _model("gemini-4-neon-low", "Gemini 4 Neon (Low) — faster"),
        _model("gemini-4-carbon-high", "Gemini 4 Carbon (High) — deep reasoning, ex-Argon"),
        _model("gemini-4-carbon-medium", "Gemini 4 Carbon (Medium) — balanced"),
        _model("gemini-4-carbon-low", "Gemini 4 Carbon (Low) — faster"),
        _model("gemini-helium-high", "Gemini Helium (High) — newest Gemini line"),
        _model("gemini-helium-xhigh", "Gemini Helium (XHigh) — maximum Helium effort"),
        _model("gemini-helium-medium", "Gemini Helium (Medium) — balanced"),
        _model("gemini-helium-low", "Gemini Helium (Low) — faster"),
        _model("gemini-pro-orchestrator-neon", "Orchestrator (Neon) — multi-model planner"),
        _model("gemini-pro-orchestrator", "Orchestrator (Carbon) — deep-reasoning planner"),
        _model("claude-opus-5-5-high", "Claude Opus 5.5 (High) — via Antigravity"),
        _model("claude-opus-5-5-medium", "Claude Opus 5.5 (Medium) — via Antigravity"),
        _model("claude-opus-5-5-low", "Claude Opus 5.5 (Low) — via Antigravity"),
        _model("claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High) — via Antigravity"),
        _model("claude-sonnet-5-5-medium", "Claude Sonnet 5.5 (Medium) — via Antigravity"),
        _model("claude-sonnet-5-5-low", "Claude Sonnet 5.5 (Low) — via Antigravity"),
        _legacy("gemini-4-argon-high", "Gemini 4 Argon (High)"),
        _legacy("gemini-4-argon-medium", "Gemini 4 Argon (Medium)"),
        _legacy("gemini-4-argon-low", "Gemini 4 Argon (Low)"),
        _legacy("gemini-3.8-flash-high", "Gemini 3.8 Flash (High)"),
        _legacy("gemini-3.8-flash-medium", "Gemini 3.8 Flash (Medium)"),
        _legacy("gemini-3.8-flash-low", "Gemini 3.8 Flash (Low)"),
        _legacy("gemini-3.7-flash-high", "Gemini 3.7 Flash (High)"),
        _legacy("gemini-3.7-flash-low", "Gemini 3.7 Flash (Low)"),
        _legacy("gemini-3.6-flash-high", "Gemini 3.6 Flash (High)"),
        _legacy("gemini-3.6-flash-medium", "Gemini 3.6 Flash (Medium)"),
        _legacy("gemini-3.6-flash-low", "Gemini 3.6 Flash (Low)"),
        _legacy("gemini-3.1-pro-high", "Gemini 3.1 Pro (High)"),
        _legacy("gemini-3.1-pro-low", "Gemini 3.1 Pro (Low)"),
        _legacy("gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"),
    ),
    # Slugs from the model catalog bundled in codex-cli 0.179.0
    # (``codex debug models --bundled``), so the ``codex_version`` pin decides
    # what a container accepts — keep the two together. Which of them an
    # account can actually run depends on its ChatGPT plan / API tier. Of the
    # ``_legacy`` rows only GPT-5.5 is still in that catalog; ``OpenAIBackend``
    # remaps the others at spawn.
    "openai": (
        _model("gpt-6.3-astra", "GPT-6.3 Astra — most capable, complex work", default=True),
        _model("gpt-6.2-sol", "GPT-6.2 Sol — fast, go-to model for coding"),
        _model("gpt-6.2-astra", "GPT-6.2 Astra — previous-generation Astra"),
        _model("gpt-6.1-terra", "GPT-6.1 Terra — efficient, visual + computer use"),
        _model("gpt-6.1-sol", "GPT-6.1 Sol — previous-generation Sol"),
        _model("gpt-6-astra", "GPT-6 Astra — older Astra"),
        _model("gpt-6-sol", "GPT-6 Sol — older workhorse"),
        _model("gpt-6-luna", "GPT-6 Luna — fast + affordable, easier tasks"),
        _model("gpt-5.6-sol", "GPT-5.6 Sol — older workhorse"),
        _model("gpt-5.6-terra", "GPT-5.6 Terra — older balanced model"),
        _model("gpt-5.6-luna", "GPT-5.6 Luna — older fast + efficient model"),
        _legacy("gpt-5.5", "GPT-5.5"),
        _legacy("gpt-5.4", "GPT-5.4"),
        _legacy("gpt-5.3-codex", "GPT-5.3 Codex"),
        _legacy("gpt-5.4-mini", "GPT-5.4 Mini"),
        _legacy("gpt-5.2", "GPT-5.2"),
    ),
    # ``GET https://open.bigmodel.cn/api/paas/v4/models`` (2026-08-19). GLM runs
    # through the Claude Code CLI (see GLMBackend).
    "glm": (
        _model(
            "glm-5.3",
            "GLM-5.3 (thinking, latest flagship — best open-weights coding)",
            default=True,
        ),
        _model("glm-5.2", "GLM-5.2 (thinking, previous flagship)"),
        _model("glm-5.1", "GLM-5.1 (thinking, SWE-bench Pro leader, 8x cheaper)"),
        _model("glm-5-turbo", "GLM-5 Turbo (fast, cheap)"),
        _model("glm-5", "GLM-5"),
        _legacy("glm-4.7", "GLM-4.7"),
        _legacy("glm-4.5-air", "GLM-4.5 Air"),
    ),
}

VENDOR_LABELS: dict[str, str] = {
    "anthropic": "Anthropic",
    "google": "Google (Antigravity)",
    "openai": "OpenAI",
    "glm": "GLM (Zhipu)",
}

DEFAULT_VENDOR = "anthropic"

#: The model ``tasks.backup_model`` defaults to when a task is created.
DEFAULT_BACKUP_MODEL = "claude-sonnet-4-6"
#: The system LLM (task generation, compaction, decomposition, the assistant)
#: when the operator has not chosen one on the settings page.
SYSTEM_LLM_DEFAULT_VENDOR = "glm"
SYSTEM_LLM_DEFAULT_MODEL = "glm-5.1"
#: Model stamped on tasks generated by the devtask skill when it names none.
GENERATED_TASK_DEFAULT_MODEL = "claude-opus-5-6"

#: Model-family prefixes for request shaping in ``services.llm_client``.
#: GLM-5 models need thinking switched on explicitly.
GLM_THINKING_MODEL_PREFIXES: tuple[str, ...] = ("glm-5",)
#: OpenAI reasoning-era models reject ``max_tokens`` for ``max_completion_tokens``.
OPENAI_COMPLETION_TOKENS_PREFIXES: tuple[str, ...] = ("gpt-5", "gpt-6", "o1", "o3", "o4")


def picker_models(vendor: str) -> tuple[ModelInfo, ...]:
    """Current (non-deprecated) models of ``vendor``, default first."""
    models = VENDOR_MODELS.get(vendor, ())
    current = [m for m in models if not m.deprecated]
    return tuple(sorted(current, key=lambda m: not m.is_default))


def default_model(vendor: str) -> str:
    """The vendor's default model id ('' for an unknown vendor)."""
    for model in VENDOR_MODELS.get(vendor, ()):
        if model.is_default:
            return model.id
    return ""


def is_known_model(model_id: str) -> bool:
    """True for any registered id, deprecated ones included."""
    return any(m.id == model_id for models in VENDOR_MODELS.values() for m in models)


def _catalogue(vendor: str) -> tuple[str, ...]:
    return tuple(m.id for m in VENDOR_MODELS.get(vendor, ()))


def resolve_model(vendor: str, model: str) -> str:
    """The concrete model a stored selection runs as.

    A floating alias (``claude-opus-latest``, ``gpt-latest``) becomes the
    newest matching registry ID; anything else is returned unchanged.
    """
    return model_aliases.resolve(vendor, model, _catalogue(vendor))


def model_aliases_for(vendor: str) -> tuple[model_aliases.ModelAlias, ...]:
    """The vendor's floating aliases with the model each one names today."""
    return model_aliases.latest_aliases(vendor, _catalogue(vendor))


def registry_payload() -> dict[str, dict]:
    """JSON-ready registry for ``/internal/agent-registry``."""
    return {
        vendor: {
            "label": VENDOR_LABELS[vendor],
            "default_model": default_model(vendor),
            "models": [
                {
                    "id": m.id,
                    "label": m.label,
                    "is_default": m.is_default,
                    "deprecated": m.deprecated,
                }
                for m in models
            ],
            "aliases": [
                {"id": a.id, "label": a.label, "resolves_to": a.resolves_to}
                for a in model_aliases_for(vendor)
            ],
        }
        for vendor, models in VENDOR_MODELS.items()
    }


# ── Result dataclass — normalised across vendors ────────────────────────────


def _usage_count(usage: dict, key: str) -> int:
    """A non-negative int from a usage block; malformed values count as 0."""
    try:
        return max(int(usage.get(key) or 0), 0)
    except TypeError, ValueError, OverflowError:
        return 0


def _apply_claude_usage(result: AgentResult, usage: object) -> None:
    """Copy Claude Code's ``usage`` block (``--output-format json``) onto *result*."""
    if not isinstance(usage, dict):
        return
    result.input_tokens = _usage_count(usage, "input_tokens")
    result.cache_read_tokens = _usage_count(usage, "cache_read_input_tokens")
    result.cache_write_tokens = _usage_count(usage, "cache_creation_input_tokens")
    result.output_tokens = _usage_count(usage, "output_tokens")


@dataclass
class AgentResult:
    """Normalised return shape from any backend invocation.

    Mirrors the historical dict shape that ``_run_claude`` returned, so the
    refactor inside ``agent_runner`` is a narrow replacement rather than a
    rewrite of every downstream call site. Consumers still read the same
    fields: ``result``, ``cost_usd``, ``num_turns``, ``session_id``,
    ``exit_code``, ``raw_output``, ``subtype``, ``errors``.
    """

    result: str = ""
    cost_usd: float = 0.0
    num_turns: int = 0
    session_id: str | None = None
    exit_code: int = 0
    raw_output: str = ""
    subtype: str = ""
    errors: list[str] = field(default_factory=list)
    error: str | None = None  # populated on timeout / hard CLI failure
    #: The CLI flagged its own ``result`` text as an error message.
    is_error: bool = False
    #: The vendor CLI could not be found or installed; nothing ran.
    not_installed: bool = False
    stderr: str = ""
    # Token usage as the CLI reported it (0 when the vendor reports none).
    # Feeds the dashboard's tokens/s and tokens-per-task analytics via the
    # ``cost_update`` event; never used for billing decisions.
    input_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    output_tokens: int = 0

    @property
    def total_tokens(self) -> int:
        return (
            self.input_tokens
            + self.output_tokens
            + self.cache_read_tokens
            + self.cache_write_tokens
        )

    @property
    def resident_tokens(self) -> int:
        """Estimated context carried on each turn: cached tokens per turn."""
        return (self.cache_read_tokens + self.cache_write_tokens) // max(self.num_turns, 1)

    def to_dict(self) -> dict:
        """Return the legacy dict shape agent_runner already consumes."""
        return {
            "result": self.result,
            "cost_usd": self.cost_usd,
            "num_turns": self.num_turns,
            "session_id": self.session_id,
            "exit_code": self.exit_code,
            "raw_output": self.raw_output,
            "subtype": self.subtype,
            "errors": self.errors,
            **({"error": self.error} if self.error is not None else {}),
        }


# ── Backend protocol ────────────────────────────────────────────────────────


class AgentBackend(ABC):
    """Abstract interface every vendor-specific backend implements."""

    #: Short identifier matching ``tasks.agent_vendor`` values.
    vendor: str = ""
    #: Human-readable label for logs and the dashboard.
    label: str = ""
    #: Default CLI binary name on $PATH.
    cli_bin: str = ""
    #: Name of the ``config.settings`` attribute that overrides ``cli_bin``
    #: per deployment (e.g. ``"claude_bin"`` ← ``CLAUDE_BIN`` env). May be an
    #: absolute path to the binary — required on hosts where the CLI is not on
    #: the worker process's PATH. Empty → no override, always use ``cli_bin``.
    bin_setting: str = ""
    #: One-line shell command that installs this CLI. Shown to the operator
    #: when the binary is missing so the fix is copy-pasteable.
    install_hint: str = ""
    #: When True, this CLI *can* read its prompt from stdin in print mode, so
    #: on Windows we deliver it that way to dodge cmd.exe's ~8191-char
    #: command-line limit (a repo-map+memory prompt blows it via the npm
    #: ``.CMD`` shim → "The command line is too long." → exit 1). On
    #: macOS / Linux the prompt is always passed as an argv element instead —
    #: see ``_deliver_prompt_on_stdin`` — preserving the original behaviour.
    prompt_on_stdin: bool = False

    def _deliver_prompt_on_stdin(self) -> bool:
        """True only when the prompt must go on stdin (Windows + capable CLI).

        ``build_command`` consults this to decide whether to embed the prompt
        as an argv element, and the spawn site calls :meth:`stdin_payload`
        which agrees with it. POSIX → always False → argv delivery.
        """
        return self.prompt_on_stdin and _IS_WINDOWS

    def stdin_payload(self, prompt: str) -> bytes | None:
        """Bytes to feed the CLI on stdin, or ``None`` to pass via argv."""
        if self._deliver_prompt_on_stdin():
            return prompt.encode("utf-8")
        return None

    # ── Availability ────────────────────────────────────────────────────
    def _configured_bin(self) -> str:
        """The CLI name or path: the settings override if set, else ``cli_bin``."""
        if self.bin_setting:
            override = (getattr(settings, self.bin_setting, "") or "").strip()
            if override:
                return override
        return self.cli_bin

    @property
    def configured_bin(self) -> str:
        """Public read of the configured CLI name/path.

        ``services/agent_cli_installer`` needs this to decide whether the
        binary is the stock one it knows how to fetch or a deployment override
        it must leave alone.
        """
        return self._configured_bin()

    def resolve_bin(self) -> str | None:
        """Resolve the CLI to a runnable path, or ``None`` if not found.

        On Windows an npm-installed CLI is a ``.CMD`` shim. ``CreateProcess``
        (what subprocess uses with ``shell=False``) does not apply ``PATHEXT``,
        so spawning the bare name ``claude`` raises ``FileNotFoundError`` even
        when ``claude.CMD`` is on PATH. We therefore resolve the *full* path
        (including the ``.CMD`` extension via ``shutil.which``) and spawn that.
        An explicit override that is already a path is used verbatim.
        """
        name = self._configured_bin()
        if os.path.isfile(name):
            return name
        return shutil.which(name)

    def bin_argv0(self) -> str:
        """argv[0] for spawning the CLI.

        On macOS / Linux this is the bare configured name (``"claude"``), spawned
        through the OS ``PATH`` lookup exactly as before Windows support landed.
        On Windows we must spawn the *full* resolved path: ``CreateProcess``
        does not apply ``PATHEXT``, so the bare name ``claude`` raises
        ``FileNotFoundError`` even when ``claude.CMD`` is on ``PATH``. Falls
        back to the configured name so a later spawn failure still names it.
        """
        if _IS_WINDOWS:
            return self.resolve_bin() or self._configured_bin()
        return self._configured_bin()

    def is_available(self) -> bool:
        """True if this vendor's CLI binary can be resolved to a runnable path."""
        return self.resolve_bin() is not None

    def not_installed_message(self) -> str:
        """Human-readable error explaining the CLI is missing + how to fix it."""
        name = self._configured_bin()
        msg = (
            f"{self.label} CLI not found: '{name}' is not installed or not on "
            f"the worker's PATH. Install it, or set {self.bin_setting or 'the CLI path'}"
            f" to an absolute path in .env, before running {self.label} tasks."
        )
        if self.install_hint:
            msg += f" Install with: {self.install_hint}"
        return msg

    # ── Command construction ────────────────────────────────────────────
    @abstractmethod
    def build_command(
        self,
        *,
        prompt: str,
        model: str,
        allowed_tools: str,
        session_id: str | None,
        max_turns: int | None,
        mcp_config_path: str | None = None,
        stream_json: bool = False,
        extra_args: list[str] | None = None,
        disallowed_tools: str = "",
    ) -> list[str]:
        """Return argv for a subprocess.exec invocation.

        The last four arguments are optional capabilities, all off by default:

        - ``mcp_config_path`` — mount a specific MCP server file and *only*
          that file, so the agent sees exactly the tools DevServer granted
          it rather than whatever the operator has configured globally. Task
          runs pass an empty file: every inherited tool schema would be
          re-billed on each turn.
        - ``stream_json`` — ask for incremental structured output instead of a
          single JSON blob at exit, so the panel can render tokens and tool
          activity as they happen.
        - ``extra_args`` — escape hatch for vendor-specific flags.
        - ``disallowed_tools`` — comma-separated tools to remove from the
          agent's context altogether (one-shot completions need none).

        A backend whose CLI cannot do one of these ignores it; callers must
        treat all four as best-effort.
        """

    #: Name of the env var this vendor uses for its API key. Subclasses
    #: override so that ``billing_mode='max'`` can strip it uniformly.
    api_key_env: str = ""

    #: Other env vars this vendor's CLI accepts instead of ``api_key_env``.
    api_key_fallback_envs: tuple[str, ...] = ()

    def requires_api_key(self, billing_mode: str) -> bool:
        """Whether a run in ``billing_mode`` is billed to an API key."""
        return billing_mode != "max" and bool(self.api_key_env)

    def has_api_key(self) -> bool:
        """True when a key actually reaches the CLI's environment.

        Without one the CLI silently uses its stored subscription login.
        """
        env = self.build_env("api")
        env = os.environ if env is None else env
        return any(env.get(name) for name in (self.api_key_env, *self.api_key_fallback_envs))

    # ── Environment ─────────────────────────────────────────────────────
    def build_env(self, billing_mode: str = "api") -> dict[str, str] | None:
        """Return the env mapping for the subprocess, or None to inherit.

        The billing mode is vendor-agnostic:

        - ``'api'``  — inherit the full environment including the
                       vendor's API-key env var. The CLI bills against
                       the key's account.
        - ``'max'``  — strip the vendor's API-key env var so the CLI
                       falls back to its own OAuth / subscription login
                       (Claude Max, ChatGPT Plus via ``codex login``,
                       Google account OAuth for Gemini, GLM stored auth).

        Subclasses only need to set ``api_key_env`` for this default
        implementation to work correctly for every vendor.
        """
        if billing_mode == "max" and self.api_key_env:
            return {k: v for k, v in os.environ.items() if k != self.api_key_env}
        return None

    # ── Rate-limit detection ────────────────────────────────────────────
    def is_rate_limit_error(self, stdout: str, stderr: str, exit_code: int) -> bool:
        """Vendor-specific 429 detector. Default: no detection."""
        if exit_code == 0:
            return False
        return False

    # ── Error channel ───────────────────────────────────────────────────
    def error_text(self, result: AgentResult) -> str:
        """What the CLI itself said went wrong — never the agent's transcript.

        Provider failures (quota, rejected key, context overflow) are matched
        against this text only: a transcript may quote any of those phrases
        from the code or logs the agent was reading.
        """
        return "\n".join(filter(None, [result.error, *result.errors, result.stderr]))

    # ── Output parsing ──────────────────────────────────────────────────
    @abstractmethod
    def parse_output(self, raw_output: str, prior_session_id: str | None) -> AgentResult:
        """Turn the CLI's stdout into an :class:`AgentResult`."""


# ── Anthropic — Claude Code CLI ─────────────────────────────────────────────

_CLAUDE_RATE_LIMIT_RE = re.compile(
    r"rate_limit_error|rate limit of \d+\s*(?:input\s+)?tokens? per minute|429",
    re.IGNORECASE,
)


class ClaudeBackend(AgentBackend):
    """Anthropic Claude Code CLI — the original and, currently, only
    production-tested backend.

    Command shape:
        claude -p <prompt> --dangerously-skip-permissions --output-format json
               --model <model> [--max-turns N] [--allowedTools <list>]
               [--resume <session_id>]

    Billing modes:
        'max' — strip ``ANTHROPIC_API_KEY`` from the env so the CLI falls
                back to the OAuth login from ``claude login``.
        'api' — pass the full env through; the CLI uses the API key.
    """

    vendor = "anthropic"
    label = "Anthropic"
    cli_bin = "claude"
    bin_setting = "claude_bin"
    api_key_env = "ANTHROPIC_API_KEY"
    install_hint = "npm install -g @anthropic-ai/claude-code"
    # The CLI can read its prompt from stdin in ``-p`` print mode. We only use
    # that on Windows (cmd.exe command-line limit); POSIX passes it via argv.
    # See AgentBackend.prompt_on_stdin / _deliver_prompt_on_stdin.
    prompt_on_stdin = True

    def build_env(self, billing_mode: str = "api") -> dict[str, str] | None:
        """Claude/GLM env, with the root-sandbox escape hatch.

        Claude Code CLI refuses ``--dangerously-skip-permissions`` when it
        detects it is running as root/sudo — which is exactly how the worker
        runs inside the Docker image. Setting ``IS_SANDBOX=1`` tells the CLI
        the environment is already isolated and lets the flag through. This
        is safe here: DevServer always runs the agent inside a locked,
        throwaway git worktree. Without it, every task (and every system-LLM
        subscription call) fails in Docker with
        "--dangerously-skip-permissions cannot be used with root/sudo
        privileges for security reasons".

        Only materialised when actually running as root, so non-root hosts
        (the typical local dev box) keep inheriting the parent environment
        unchanged.
        """
        env = super().build_env(billing_mode)
        if _running_as_root():
            if env is None:
                env = dict(os.environ)
            env["IS_SANDBOX"] = "1"
        return env

    def build_command(
        self,
        *,
        prompt: str,
        model: str,
        allowed_tools: str,
        session_id: str | None,
        max_turns: int | None,
        mcp_config_path: str | None = None,
        stream_json: bool = False,
        extra_args: list[str] | None = None,
        disallowed_tools: str = "",
    ) -> list[str]:
        # POSIX (macOS/Linux): prompt is the positional after ``-p`` — the
        # original, proven delivery. Windows: prompt goes on stdin (see
        # _deliver_prompt_on_stdin) to avoid cmd.exe's command-line limit, so
        # ``-p`` is given with no positional and the spawn site supplies stdin.
        cmd = [self.bin_argv0(), "-p"]
        if not self._deliver_prompt_on_stdin():
            cmd.append(prompt)
        if stream_json:
            # --verbose is REQUIRED by the CLI alongside stream-json in print
            # mode; --include-partial-messages upgrades the output from one
            # line per finished message to real token deltas.
            cmd += [
                "--output-format",
                "stream-json",
                "--verbose",
                "--include-partial-messages",
            ]
        else:
            cmd += ["--output-format", "json"]
        # Autonomous task runs auto-approve every tool. The assistant panel
        # deliberately does NOT pass this: --dangerously-skip-permissions
        # overrides --allowedTools entirely, which would hand a browser chat
        # box Bash and Write. Callers that omit it get deny-by-default.
        if not (extra_args and "--permission-mode" in extra_args):
            cmd.append("--dangerously-skip-permissions")
        cmd += ["--model", model]
        if max_turns is not None:
            cmd.extend(["--max-turns", str(max_turns)])
        if allowed_tools:
            cmd.extend(["--allowedTools", allowed_tools])
        if mcp_config_path:
            # --strict-mcp-config suppresses ~/.claude.json and any project
            # .mcp.json, so the subprocess sees only this file's servers.
            cmd.extend(["--mcp-config", mcp_config_path, "--strict-mcp-config"])
        if disallowed_tools:
            cmd.extend(["--disallowedTools", disallowed_tools])
        if session_id:
            cmd.extend(["--resume", session_id])
        if extra_args:
            cmd.extend(extra_args)
        return cmd

    def is_rate_limit_error(self, stdout: str, stderr: str, exit_code: int) -> bool:
        if exit_code == 0:
            return False
        return bool(_CLAUDE_RATE_LIMIT_RE.search(stdout)) or bool(
            _CLAUDE_RATE_LIMIT_RE.search(stderr)
        )

    def error_text(self, result: AgentResult) -> str:
        # Claude Code reports API errors as the ``result`` of a run flagged
        # ``is_error``, or as bare text when it never took a turn. Otherwise
        # ``result`` is the agent's own last message and is left out.
        text = super().error_text(result)
        if result.is_error or result.num_turns == 0:
            text = f"{text}\n{result.result}"
        return text

    def parse_output(self, raw_output: str, prior_session_id: str | None) -> AgentResult:
        res = AgentResult(
            raw_output=raw_output,
            session_id=prior_session_id,
        )
        try:
            data = json.loads(raw_output)
            res.result = data.get("result", "") or ""
            res.cost_usd = float(data.get("total_cost_usd") or data.get("cost_usd") or 0)
            res.num_turns = int(data.get("num_turns", 0) or 0)
            res.session_id = data.get("session_id", prior_session_id) or prior_session_id
            res.subtype = data.get("subtype", "") or ""
            res.is_error = data.get("is_error") is True
            errors = data.get("errors", [])
            if isinstance(errors, list):
                res.errors = [str(e) for e in errors]
            _apply_claude_usage(res, data.get("usage"))
        except json.JSONDecodeError, TypeError, ValueError:
            res.result = raw_output
            snippet = (raw_output or "").strip()[:500] or "<empty>"
            logger.warning(
                "Claude output was not valid JSON, using raw text. First 500 chars: %s",
                snippet,
            )
        return res


# ── Google — Antigravity CLI (``agy``) ──────────────────────────────────────
#
# Google retired the Gemini CLI on 2026-06-18 (auth endpoint returns HTTP
# 410 Gone) and replaced it with the **Antigravity CLI**, a closed-source Go
# binary invoked as ``agy``. It is NOT a drop-in rename — different binary,
# different flags, plain-text (not JSON) print output. Verified against
# ``agy`` 1.0.10 on a real machine; the command shape below is what the
# installed ``--help`` actually exposes, not what third-party blogs claim.
#
# Command shape (headless / non-interactive):
#     agy -p <prompt> --model <slug> --dangerously-skip-permissions
#         --print-timeout <dur>
#
#   -p / --print                    single-prompt headless mode (fully
#                                   agentic — it edits files & runs tools,
#                                   verified by creating files in a temp repo)
#   --model <slug>                  e.g. ``gemini-4-carbon-high`` /
#                                   ``gemini-4-hydrogen-low`` (agy bakes
#                                   the reasoning effort into the slug and
#                                   validates it strictly)
#   --dangerously-skip-permissions  auto-approve every tool call (required
#                                   for an unattended worker; the only
#                                   auto-approve flag ``agy`` has)
#   --print-timeout <go-duration>   internal wait cap; default 5m would cut
#                                   off long agent runs, so we raise it well
#                                   above the worker's own subprocess timeout
#
# NOT available in ``agy`` 1.0.10 (intentionally dropped vs. the old Gemini
# backend): ``--output-format`` (print mode emits plain text), ``--max-turns``
# (no turn cap flag), ``--skip-trust`` (no trust gate), ``-y/--yolo``. Session
# resume exists only as ``--continue`` / ``--conversation <ID>``, but print
# mode emits no conversation ID to capture, so each call runs fresh (like the
# Codex backend). An unknown ``--model`` is *silently ignored* (falls back to
# the default and exits 0) — there is no model-validation error to detect.
#
# Auth: per the user's requirement, this backend keeps the *same* auth as the
# old Gemini backend — the Google AI Pro/Ultra **subscription** (browser
# OAuth, used in ``max`` mode) and the **same key**, ``GEMINI_API_KEY`` (used
# in ``api`` mode). ``agy``'s own documented key var is ``ANTIGRAVITY_API_KEY``,
# so in ``api`` mode we mirror ``GEMINI_API_KEY`` into it when it isn't
# already set, and in ``max`` mode strip both so the OAuth subscription wins.
#
# Rate-limit detection: Google surfaces 429s as a literal "429" or a
# ``RESOURCE_EXHAUSTED`` / quota-exceeded line.

_GEMINI_RATE_LIMIT_RE = re.compile(
    r"RESOURCE_EXHAUSTED|429|quota.*exceeded|rate.?limit",
    re.IGNORECASE,
)


class AntigravityBackend(AgentBackend):
    """Google Antigravity CLI (``agy``) backend — the Gemini CLI successor.

    Verified end-to-end against ``agy`` 1.0.10: headless ``-p`` runs are
    fully agentic (edit files, run tools) and print plain text. Keeps the
    Gemini backend's auth model: Google AI Pro/Ultra subscription via OAuth
    (``max``) and ``GEMINI_API_KEY`` (``api``).
    """

    vendor = "google"
    label = "Google (Antigravity)"
    cli_bin = "agy"
    bin_setting = "gemini_bin"
    install_hint = "curl -fsSL https://antigravity.google/cli/install.sh | bash"
    # Per the operator's requirement we reuse the *old Gemini* key here so no
    # new secret is needed. ``agy`` itself reads ``ANTIGRAVITY_API_KEY``; we
    # bridge the two in :meth:`build_env`.
    api_key_env = "GEMINI_API_KEY"
    api_key_fallback_envs = ("ANTIGRAVITY_API_KEY",)

    #: ``agy``'s own documented API-key env var. In ``api`` mode we populate
    #: it from ``GEMINI_API_KEY`` so the existing key keeps working.
    _AGY_API_KEY_ENV = "ANTIGRAVITY_API_KEY"

    #: Slugs agy 1.6.1 does not serve -> the served model that replaced them,
    #: so stored tasks keep running instead of failing with "model … is not
    #: recognized". Argon was renamed Carbon (and stands in for the retired
    #: Pro line), every Flash folded into Hydrogen, effort kept where the slug
    #: names one. Bare names get the High tier. Applied once, never chained:
    #: each target must be a current picker row. Migration 005 rewrites stored
    #: rows with the same list — keep them in sync (tests/unit/test_registry.py).
    _LEGACY_MODEL_ALIASES: ClassVar[dict[str, str]] = {
        "gemini-4": "gemini-4-hydrogen-high",
        "gemini-4-neon": "gemini-4-neon-high",
        "gemini-4-hydrogen": "gemini-4-hydrogen-high",
        "gemini-4-flash": "gemini-4-hydrogen-high",
        "gemini-4-carbon": "gemini-4-carbon-high",
        "gemini-4-pro": "gemini-4-carbon-high",
        "gemini-4-argon": "gemini-4-carbon-high",
        "gemini-4-argon-pro": "gemini-4-carbon-high",
        "gemini-4-argon-high": "gemini-4-carbon-high",
        "gemini-4-argon-medium": "gemini-4-carbon-medium",
        "gemini-4-argon-low": "gemini-4-carbon-low",
        "gemini-pro-orchestrator-g1-pro": "gemini-pro-orchestrator",
        "gemini-helium": "gemini-helium-high",
        "gemini-4-helium": "gemini-helium-high",
        "gemini-4-helium-high": "gemini-helium-high",
        "gemini-4-helium-xhigh": "gemini-helium-xhigh",
        "gemini-4-helium-medium": "gemini-helium-medium",
        "gemini-4-helium-low": "gemini-helium-low",
        "gemini-3.8": "gemini-4-hydrogen-high",
        "gemini-3.8-flash": "gemini-4-hydrogen-high",
        "gemini-3.8-flash-high": "gemini-4-hydrogen-high",
        "gemini-3.8-flash-medium": "gemini-4-hydrogen-medium",
        "gemini-3.8-flash-low": "gemini-4-hydrogen-low",
        "gemini-3.8-pro": "gemini-4-hydrogen-high",
        "gemini-3.8-pro-high": "gemini-4-hydrogen-high",
        "gemini-3.8-pro-low": "gemini-4-hydrogen-low",
        "gemini-3.7-pro": "gemini-4-hydrogen-high",
        "gemini-3.7-pro-high": "gemini-4-hydrogen-high",
        "gemini-3.7-pro-low": "gemini-4-hydrogen-low",
        "gemini-3.7-flash": "gemini-4-hydrogen-high",
        "gemini-3.7-flash-high": "gemini-4-hydrogen-high",
        "gemini-3.7-flash-medium": "gemini-4-hydrogen-medium",
        "gemini-3.7-flash-low": "gemini-4-hydrogen-low",
        "gemini-3.6-flash": "gemini-4-hydrogen-high",
        "gemini-3.6-flash-high": "gemini-4-hydrogen-high",
        "gemini-3.6-flash-medium": "gemini-4-hydrogen-medium",
        "gemini-3.6-flash-low": "gemini-4-hydrogen-low",
        "gemini-3.5-flash": "gemini-4-hydrogen-high",
        "gemini-3.5-flash-high": "gemini-4-hydrogen-high",
        "gemini-3.5-flash-medium": "gemini-4-hydrogen-medium",
        "gemini-3.5-flash-low": "gemini-4-hydrogen-low",
        "gemini-3.5-pro": "gemini-4-carbon-high",
        "gemini-3.1-pro": "gemini-4-carbon-high",
        "gemini-3.1-pro-high": "gemini-4-carbon-high",
        "gemini-3.1-pro-preview": "gemini-4-carbon-high",
        "gemini-3.1-pro-low": "gemini-4-carbon-low",
        "gpt-oss-120b-medium": "gemini-4-hydrogen-medium",
        "claude-sonnet-4-6": "claude-sonnet-5-5-high",
        "claude-opus-4-6-thinking": "claude-opus-5-5-high",
    }

    #: Internal print-mode wait cap handed to ``--print-timeout``. ``agy``
    #: defaults to 5m, which would abort long agent runs; set it well above
    #: any worker subprocess timeout so the real bound stays in agent_runner.
    _PRINT_TIMEOUT = "180m"

    #: Every env var that would override the OAuth "Login with Google"
    #: subscription path. In ``max`` (subscription) mode all of these must be
    #: absent or the CLI prefers key / Vertex auth and the user's Google AI
    #: Pro / Ultra subscription is never used.
    _SUBSCRIPTION_BLOCKING_ENV = (
        "ANTIGRAVITY_API_KEY",  # agy's native API key
        "GEMINI_API_KEY",  # AI Studio API key (bridged in api mode)
        "GOOGLE_API_KEY",
        "GOOGLE_GENAI_USE_VERTEXAI",  # forces Vertex AI auth
        "GOOGLE_CLOUD_PROJECT",  # Vertex / ADC project selector
        "GOOGLE_CLOUD_LOCATION",
        "GOOGLE_APPLICATION_CREDENTIALS",  # ADC service-account file
    )

    def build_env(self, billing_mode: str = "api") -> dict[str, str] | None:
        """Subscription-aware env for ``agy``.

        ``'max'`` means "use my Google AI Pro / Ultra subscription" — the
        browser-OAuth login ``agy`` stores on first run. That path is only
        chosen when *none* of the key / Vertex env vars are set, so we strip
        the whole :data:`_SUBSCRIPTION_BLOCKING_ENV` set. ``'api'`` keeps the
        full environment and bridges ``GEMINI_API_KEY`` → ``ANTIGRAVITY_API_KEY``
        (the var ``agy`` actually reads) when the latter isn't already set.
        """
        if billing_mode == "max":
            return {k: v for k, v in os.environ.items() if k not in self._SUBSCRIPTION_BLOCKING_ENV}
        # api mode: reuse the old Gemini key with the new CLI.
        key = os.environ.get(self.api_key_env)
        if key and not os.environ.get(self._AGY_API_KEY_ENV):
            env = dict(os.environ)
            env[self._AGY_API_KEY_ENV] = key
            return env
        return None

    def build_command(
        self,
        *,
        prompt: str,
        model: str,
        allowed_tools: str,
        session_id: str | None,
        max_turns: int | None,
        mcp_config_path: str | None = None,
        stream_json: bool = False,
        extra_args: list[str] | None = None,
        disallowed_tools: str = "",
    ) -> list[str]:
        # AUTONOMOUS / HEADLESS — these flags are mandatory. Do not remove:
        #   -p <prompt>                     non-interactive print mode (else a TUI).
        #   --dangerously-skip-permissions  auto-approve every tool call; without
        #                                   it the agent deadlocks waiting for a
        #                                   confirmation no headless worker can give.
        #   --print-timeout                 raised above the default 5m so long
        #                                   agent runs aren't cut off internally.
        #
        # session_id: ``agy`` print mode emits no conversation ID to capture, so
        #   each invocation runs fresh (resume is interactive-only). Same as Codex.
        # max_turns / allowed_tools / disallowed_tools: ``agy`` has no equivalent
        #   flags — ignored.
        # mcp_config_path: ``agy`` has no per-run MCP flag either. Its servers come
        #   from its own global config (``agy mcp disable <name>`` turns one off),
        #   so a task run on this vendor still sees the host's servers.
        cmd = [
            self.bin_argv0(),
            "-p",
            prompt,
            "--model",
            self._LEGACY_MODEL_ALIASES.get(model, model),
            "--dangerously-skip-permissions",
            "--print-timeout",
            self._PRINT_TIMEOUT,
        ]
        if extra_args:
            cmd.extend(extra_args)
        return cmd

    def is_rate_limit_error(self, stdout: str, stderr: str, exit_code: int) -> bool:
        if exit_code == 0:
            return False
        return bool(_GEMINI_RATE_LIMIT_RE.search(stdout)) or bool(
            _GEMINI_RATE_LIMIT_RE.search(stderr)
        )

    #: ``agy`` mixes its errors into the plain-text reply. A run that died on
    #: one prints little else; anything longer is treated as the agent's answer.
    _ERROR_ONLY_OUTPUT_CHARS = 500

    def error_text(self, result: AgentResult) -> str:
        text = super().error_text(result)
        if len(result.result) <= self._ERROR_ONLY_OUTPUT_CHARS:
            text = f"{text}\n{result.result}"
        return text

    def parse_output(self, raw_output: str, prior_session_id: str | None) -> AgentResult:
        """``agy`` print mode emits the assistant's reply as plain text.

        There is no JSON envelope (no ``--output-format`` in 1.0.10), so the
        whole stdout *is* the result. Cost is 0 (subscription/OAuth bills
        flat) and turn count is unavailable.
        """
        return AgentResult(
            raw_output=raw_output,
            result=(raw_output or "").strip(),
            session_id=prior_session_id,
        )


# ── OpenAI — Codex CLI ──────────────────────────────────────────────────────
#
# Command shape (openai/codex ≥ 0.120, Rust rewrite):
#     codex exec [OPTIONS] [PROMPT]
#
# Supported flags (what we use):
#   --json                         JSONL event stream on stdout
#   --model <MODEL>                model name (or Azure deployment name)
#   --sandbox workspace-write      allow edits inside the task worktree
#   --skip-git-repo-check          let codex run in existing git worktree
#   -C, --cd <DIR>                 working root
#   -c key=value                   TOML config override (repeatable)
#
# NOT supported by current codex (intentionally dropped):
#   --output-format, --max-turns, --resume, --tools
#   Session resume is a distinct subcommand (``codex exec resume``) with a
#   different shape — skipped here; each invocation runs fresh.
#
# Auth: reads ``CODEX_API_KEY`` for automation, or uses the ChatGPT OAuth login
# stored by ``codex login``. DevServer mirrors its existing OPENAI_API_KEY to
# CODEX_API_KEY for standard OpenAI runs. For Azure AI Foundry, OPENAI_API_KEY is the
# Azure resource key and extra ``-c`` overrides route codex through the
# Azure provider (see build_command below).
#
# Rate-limit detection: OpenAI returns ``rate_limit_exceeded`` in the error
# JSON or a literal 429.

_OPENAI_RATE_LIMIT_RE = re.compile(
    r"rate_limit_exceeded|429|RateLimitError",
    re.IGNORECASE,
)


#: Server names Codex accepts; anything else cannot be a ``-c`` dotted path.
_CODEX_MCP_NAME_RE = re.compile(r"^[A-Za-z0-9_-]+$")


def _codex_host_mcp_servers() -> list[str]:
    """MCP servers defined in the host's ``$CODEX_HOME/config.toml``."""
    home = os.environ.get("CODEX_HOME") or os.path.expanduser("~/.codex")
    try:
        with open(os.path.join(home, "config.toml"), "rb") as config:
            servers = tomllib.load(config).get("mcp_servers")
    except (OSError, tomllib.TOMLDecodeError) as exc:
        logger.debug("No readable Codex config: %s", exc)
        return []
    if not isinstance(servers, dict):
        return []
    return [name for name in servers if _CODEX_MCP_NAME_RE.match(name)]


class OpenAIBackend(AgentBackend):
    """OpenAI Codex CLI backend (codex-cli ≥ 0.120)."""

    vendor = "openai"
    label = "OpenAI"
    cli_bin = "codex"
    bin_setting = "codex_bin"
    install_hint = "npm install -g @openai/codex"
    # OPENAI_API_KEY remains the project's direct HTTP/Azure setting. Codex's
    # documented automation variable is CODEX_API_KEY; build_env bridges them.
    api_key_env = "OPENAI_API_KEY"
    api_key_fallback_envs = ("CODEX_API_KEY",)

    def build_env(self, billing_mode: str = "api") -> dict[str, str] | None:
        """Build a Codex environment without leaking API auth into Max runs."""
        env = dict(os.environ)
        if billing_mode == "max":
            env.pop("OPENAI_API_KEY", None)
            env.pop("CODEX_API_KEY", None)
            return env

        if env.get("OPENAI_API_KEY") and not env.get("CODEX_API_KEY"):
            env["CODEX_API_KEY"] = env["OPENAI_API_KEY"]
        return env

    #: ``gpt-5.5-codex`` shipped as this backend's default for a while but is
    #: not in Codex's model catalog and is rejected by the CLI. Tasks and
    #: templates created back then still carry it, so remap onto the real
    #: slug instead of failing the run. The GPT-5.2–5.4 slugs left the
    #: catalog by codex-cli 0.179.0 and move to the successors its upgrade
    #: notices named. Skipped when OPENAI_BASE_URL points at
    #: Azure, where the "model" is a user-chosen deployment name.
    _LEGACY_MODEL_ALIASES: ClassVar[dict[str, str]] = {
        "gpt-5.5-codex": "gpt-5.5",
        "gpt-5.4": "gpt-5.6-terra",
        "gpt-5.4-mini": "gpt-5.6-luna",
        "gpt-5.3-codex": "gpt-5.6-sol",
        "gpt-5.2": "gpt-6-sol",
    }

    def build_command(
        self,
        *,
        prompt: str,
        model: str,
        allowed_tools: str,
        session_id: str | None,
        max_turns: int | None,
        mcp_config_path: str | None = None,
        stream_json: bool = False,
        extra_args: list[str] | None = None,
        disallowed_tools: str = "",
    ) -> list[str]:
        # mcp_config_path means "only these servers". Codex has no strict flag
        # and no config-file argument, so the host's servers are switched off
        # one by one (`-c mcp_servers.<name>.enabled=false`). The file's own
        # servers are not mounted: that needs a translation into TOML
        # overrides, and until then the assistant treats codex as text-only.
        # Azure AI Foundry routing. When OPENAI_BASE_URL is set we assume
        # the user wants an OpenAI-compatible alternative endpoint (Azure
        # is the only supported case today). Rather than ask the user to
        # maintain ``~/.codex/config.toml``, we synthesise an ``azure``
        # provider via repeatable ``-c key=value`` TOML overrides. This is
        # the same shape documented at
        # https://github.com/openai/codex (Azure provider section).
        try:
            from config import settings  # local import to avoid cycles at module load
        except Exception:
            settings = None  # type: ignore[assignment]

        base_url = getattr(settings, "openai_base_url", "") if settings else ""
        api_version = getattr(settings, "openai_api_version", "") if settings else ""

        cmd: list[str] = [
            self.bin_argv0(),
            "exec",
            "--json",  # JSONL event stream on stdout
            "--skip-git-repo-check",  # worktrees are valid repos but already on a branch
            "--sandbox",
            "workspace-write",  # explicit, supported automation sandbox
        ]
        if model:
            resolved = model if base_url else self._LEGACY_MODEL_ALIASES.get(model, model)
            cmd.extend(["--model", resolved])

        if mcp_config_path:
            for name in _codex_host_mcp_servers():
                cmd.extend(["-c", f"mcp_servers.{name}.enabled=false"])

        if base_url:
            # Azure wants the ``/openai`` suffix appended when it's not
            # already present; accept either form from the user.
            endpoint = base_url.rstrip("/")
            if not endpoint.endswith("/openai"):
                endpoint = f"{endpoint}/openai"
            cmd.extend(
                [
                    "-c",
                    'model_provider="azure"',
                    "-c",
                    'model_providers.azure.name="Azure OpenAI"',
                    "-c",
                    f'model_providers.azure.base_url="{endpoint}"',
                    "-c",
                    'model_providers.azure.env_key="OPENAI_API_KEY"',
                    "-c",
                    'model_providers.azure.wire_api="responses"',
                ]
            )
            if api_version:
                cmd.extend(
                    [
                        "-c",
                        f'model_providers.azure.query_params={{api-version="{api_version}"}}',
                    ]
                )

        # extra_args must go BEFORE the prompt — codex mis-parses if the
        # positional prompt is not last.
        if extra_args:
            cmd.extend(extra_args)
        # Prompt is positional and must come last.
        cmd.append(prompt)
        return cmd

    def is_rate_limit_error(self, stdout: str, stderr: str, exit_code: int) -> bool:
        if exit_code == 0:
            return False
        return bool(_OPENAI_RATE_LIMIT_RE.search(stdout)) or bool(
            _OPENAI_RATE_LIMIT_RE.search(stderr)
        )

    def parse_output(self, raw_output: str, prior_session_id: str | None) -> AgentResult:
        """Parse codex's JSONL event stream.

        codex 0.120 emits dot-namespaced event types on stdout, one JSON
        object per line. Observed shapes:

            {"type":"thread.started","thread_id":"019d9172-..."}
            {"type":"turn.started"}
            {"type":"agent.message","message":"..."}           (speculative)
            {"type":"turn.completed","usage":{"total_tokens":123}}  (speculative)
            {"type":"error","message":"..."}

        We also tolerate underscore-namespaced variants (older codex) and
        an optional ``msg`` envelope. Cost isn't reported directly — codex
        only gives tokens — so ``cost_usd`` stays 0 and the budget gate
        treats OpenAI runs as free until we wire a tokens→$ table.
        """
        res = AgentResult(
            raw_output=raw_output,
            session_id=prior_session_id,
        )

        last_message = ""
        errors: list[str] = []
        turns = 0
        total_tokens = 0
        for line in raw_output.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            payload = event.get("msg") if isinstance(event.get("msg"), dict) else event
            etype = (payload.get("type") or event.get("type") or "").replace("_", ".")

            if etype in ("thread.started", "task.started"):
                sid = (
                    payload.get("thread_id")
                    or payload.get("session_id")
                    or event.get("thread_id")
                    or event.get("session_id")
                )
                if sid:
                    res.session_id = sid
            elif etype == "item.completed":
                item = payload.get("item") or {}
                if item.get("type") in ("agent_message", "agent.message"):
                    msg = item.get("text") or item.get("message") or ""
                    if isinstance(msg, str) and msg:
                        last_message = msg
                        turns += 1
            elif etype in ("agent.message", "agent_message", "message"):
                msg = payload.get("message") or payload.get("content") or ""
                if isinstance(msg, str) and msg:
                    last_message = msg
                    turns += 1
            elif etype in ("turn.completed", "token_count"):
                usage = payload.get("usage") or {}
                tt = usage.get("total_tokens") or usage.get("total")
                if tt is None:
                    tt = (usage.get("input_tokens") or 0) + (usage.get("output_tokens") or 0)
                with contextlib.suppress(TypeError, ValueError):
                    total_tokens = int(tt) or total_tokens
            elif etype in ("task.complete", "task_complete", "thread.completed"):
                final = payload.get("last_agent_message") or payload.get("message")
                if isinstance(final, str) and final:
                    last_message = final
            elif etype in ("error", "turn.failed"):
                err_msg = payload.get("message") or payload.get("error") or ""
                if isinstance(err_msg, dict):
                    err_msg = err_msg.get("message") or str(err_msg)
                if isinstance(err_msg, str) and err_msg:
                    errors.append(err_msg)

        if last_message:
            res.result = last_message
        elif errors:
            # Surface the first error so the dashboard shows something
            # actionable (e.g. Azure 404s) instead of a silent failure.
            res.result = "\n".join(errors[:3])
            res.error = errors[0]
            logger.warning("OpenAI Codex reported errors: %s", errors[0])
        elif raw_output:
            res.result = raw_output[:2000]
            logger.warning(
                "OpenAI Codex produced no agent.message events; storing raw output",
            )

        res.num_turns = turns
        # Surface token counts + any non-fatal errors in ``errors`` so the
        # dashboard can display them without a new AgentResult field.
        if total_tokens:
            res.errors.append(f"total_tokens={total_tokens}")
        res.errors.extend(errors)
        return res


# ── Zhipu AI — GLM-5 via the Claude Code CLI + Zhipu endpoint ───────────────
#
# DevServer runs GLM by invoking the *real* ``claude`` binary with its API
# redirected to Zhipu's Anthropic-compatible endpoint at
# ``open.bigmodel.cn/api/anthropic`` — exactly what the standalone ``glm``
# launcher (github.com/xqsit94/glm) does internally (set ANTHROPIC_BASE_URL +
# ANTHROPIC_AUTH_TOKEN, then exec ``claude``).
#
# We deliberately do NOT shell out to the ``glm`` launcher: newer ``glm``
# releases are an interactive Claude launcher whose own flags are only
# ``-m/--model`` / ``--yolo`` / subcommands — it does not forward Claude
# CLI args, so ``glm -p ... --output-format json`` fails with
# ``unknown command "json" for "glm"``. Driving ``claude`` directly with the
# GLM endpoint env vars is launcher-version-independent and the right shape
# for programmatic (``-p``) runs.
#
# Because the underlying CLI is Claude Code, the command shape, JSON output,
# tool set, and session resume all work identically — GLMBackend inherits
# everything from ClaudeBackend and only overrides the env wiring.
#
# API key: register at https://open.bigmodel.cn, go to Console → API Keys,
#   set ``GLM_API_KEY`` in ``.env``. See .env.example for full instructions.


class GLMBackend(ClaudeBackend):
    """Zhipu GLM-5 via the Claude Code CLI pointed at Zhipu's endpoint.

    Runs the real ``claude`` binary (not the ``glm`` launcher) with
    ``ANTHROPIC_BASE_URL`` → ``open.bigmodel.cn/api/anthropic`` and
    ``ANTHROPIC_AUTH_TOKEN`` → ``GLM_API_KEY``. Same flags, same JSON
    output, same tools, same session resume — only the env differs.

    GLM-5.1 scores 58.4% on SWE-bench Pro (beats Claude Opus 4.6 at
    57.3%) and costs ~$0.95/1M input vs ~$5/1M for Claude — making it
    the best cost/quality tradeoff for overnight batch workloads.

    Billing mode
    ------------
    GLM has no OAuth/subscription path (the ``glm`` ecosystem *is* the
    key-authenticated Zhipu endpoint), so both ``'api'`` and ``'max'``
    behave the same: the request is always authenticated with
    ``GLM_API_KEY`` via ``ANTHROPIC_AUTH_TOKEN``.

    GLM-5.1 thinking mode
    ---------------------
    Per https://docs.z.ai/guides/overview/migrate-to-glm-new, GLM-5.1
    supports deep thinking via ``thinking={"type": "enabled"}`` in the
    API request body — enabled by default on the Zhipu side for GLM-5.1.
    """

    vendor = "glm"
    label = "GLM (Zhipu)"
    # The real Claude Code CLI; the ``glm`` launcher is not used (see above).
    cli_bin = "claude"
    api_key_env = "GLM_API_KEY"
    install_hint = (
        "npm install -g @anthropic-ai/claude-code and set GLM_API_KEY in .env "
        "(register at https://open.bigmodel.cn)"
    )

    def requires_api_key(self, billing_mode: str) -> bool:
        return True  # there is no subscription login to fall back to

    #: Zhipu's Anthropic-compatible endpoint. Overridable via ``GLM_BASE_URL``.
    default_base_url = "https://open.bigmodel.cn/api/anthropic"

    def build_env(self, billing_mode: str = "api") -> dict[str, str] | None:
        """Route the Claude CLI to Zhipu, authenticated with ``GLM_API_KEY``.

        Always uses the key path (GLM has no subscription/OAuth fallback),
        so ``billing_mode`` is ignored beyond inheriting ClaudeBackend's
        root-sandbox (``IS_SANDBOX``) handling.
        """
        # Force 'api' into the parent so it never strips GLM_API_KEY; this
        # also gives us the IS_SANDBOX escape hatch when running as root.
        env = super().build_env("api")
        if env is None:
            env = dict(os.environ)
        env["ANTHROPIC_BASE_URL"] = os.environ.get("GLM_BASE_URL", self.default_base_url)
        token = os.environ.get(self.api_key_env)
        if token:
            env["ANTHROPIC_AUTH_TOKEN"] = token
        # A stray real-Anthropic key would otherwise shadow the GLM token
        # against the redirected endpoint and 401.
        env.pop("ANTHROPIC_API_KEY", None)
        return env


# ── Registry + lookup ───────────────────────────────────────────────────────

_BACKENDS: dict[str, AgentBackend] = {
    "anthropic": ClaudeBackend(),
    "google": AntigravityBackend(),
    "openai": OpenAIBackend(),
    "glm": GLMBackend(),
}


def register_backend(backend: AgentBackend) -> AgentBackend | None:
    """Register ``backend`` under its ``vendor`` id; return what it replaced.

    The built-in vendors are registered at import time. This hook exists so
    tests (and future vendors) can plug in a backend without editing the
    registry dict directly. Pass the returned value back to restore it.
    """
    previous = _BACKENDS.get(backend.vendor)
    _BACKENDS[backend.vendor] = backend
    return previous


def unregister_backend(vendor: str) -> None:
    """Remove a backend previously added with :func:`register_backend`."""
    _BACKENDS.pop(vendor, None)


def get_backend(vendor: str | None) -> AgentBackend:
    """Return the backend instance for a vendor string.

    Falls back to the Anthropic backend on an unknown or empty vendor so a
    malformed database row never crashes the worker — it just behaves the
    way every pre-AgentBackend task did.
    """
    if vendor and vendor in _BACKENDS:
        return _BACKENDS[vendor]
    if vendor:
        logger.warning("Unknown agent vendor %r, falling back to anthropic", vendor)
    return _BACKENDS[DEFAULT_VENDOR]


def find_model(alias: str, *, preferred_vendor: str) -> tuple[str, str] | None:
    """The ``(vendor, model)`` a short name in a task's text stands for.

    Accepts a registry ID, a floating alias, a bare family name (``haiku``,
    ``gpt-luna``) and an explicit ``vendor/model``. When several vendors serve
    the model, ``preferred_vendor`` wins. None when nothing matches.
    """
    token = alias.strip().lower()
    vendor, slash, model = token.partition("/")
    if slash and vendor in _BACKENDS and model:
        return vendor, model
    for candidate in dict.fromkeys((preferred_vendor, *VENDOR_MODELS)):
        catalogue = _catalogue(candidate)
        if token in catalogue:
            return candidate, token
        for spelling in (token, f"{token}-latest", f"gpt-{token}-latest"):
            if resolve_model(candidate, spelling) in catalogue:
                return candidate, spelling
    return None


def list_vendors() -> list[dict]:
    """UI-ready vendor entries with their picker models."""
    return [
        {
            "id": vendor_id,
            "label": VENDOR_LABELS[vendor_id],
            "models": [{"id": m.id, "label": m.label} for m in picker_models(vendor_id)],
        }
        for vendor_id in VENDOR_MODELS
    ]
