"""Everything one task run knows, in one place.

``TaskSpec`` and ``RepoSpec`` are frozen snapshots taken when the run starts,
so no phase holds an ORM object (and with it a database session) while it
waits on a subprocess. ``TaskContext`` adds the state that evolves over the
run: the workspace, gathered evidence, spend so far, the session to resume.
"""

from __future__ import annotations

import logging
from collections import Counter
from dataclasses import dataclass, field
from decimal import Decimal

from models.base import async_session
from models.repo import Repo
from models.task import Task
from services import agent_backends, git_ops, model_directives
from services.budget import BudgetLimits
from services.model_directives import PhaseModels

from .parking import ParkRequest, ResumeState
from .task_log import TaskLog

logger = logging.getLogger(__name__)

#: Turn cap when neither the job nor the task sets one.
DEFAULT_MAX_TURNS = 50
#: Job-payload sentinel for "no turn cap" (the long-running preset).
UNLIMITED_TURNS = -1


@dataclass(frozen=True)
class TaskSpec:
    id: int
    key: str
    title: str
    description: str
    acceptance: str
    task_type: str
    mode: str
    skip_verify: bool
    git_flow: str
    is_continuation: bool
    vendor: str
    model: str
    backup_vendor: str | None
    backup_model: str | None
    max_turns: int | None
    max_cost_usd: Decimal | None
    max_wall_seconds: int | None
    compacted_context: str
    #: ``model:`` directives in the task text.
    phase_models: PhaseModels = field(default_factory=PhaseModels)

    @property
    def runs_own_checks(self) -> bool:
        """Test and script tasks run their checks through the agent itself."""
        return self.task_type in ("test", "script")

    @property
    def verifier_off(self) -> bool:
        return self.skip_verify or self.runs_own_checks


@dataclass(frozen=True)
class RepoSpec:
    id: int
    name: str
    provider: str
    default_branch: str
    clone_url: str
    gitea_url: str
    gitea_owner: str
    gitea_repo: str
    gitea_token: str
    pre_cmd: str
    build_cmd: str
    test_cmd: str
    lint_cmd: str
    allowed_tools: str
    max_retries: int
    timeout_minutes: int
    inherit_mcp: bool

    @property
    def is_local(self) -> bool:
        """A folder on the worker host: no clone, no push, no PR."""
        return git_ops.is_local_provider(self.provider)


@dataclass
class Spend:
    """Agent-active cost and wall time (the budget check's inputs), and tokens."""

    cost_usd: Decimal = Decimal("0")
    wall_ms: int = 0
    tokens: int = 0


@dataclass
class Evidence:
    """Context blocks gathered once, before the first attempt."""

    repo_map_text: str = ""
    reality_signal: dict = field(default_factory=dict)
    reality_text: str = ""
    memory_text: str = ""


@dataclass
class TaskContext:
    task: TaskSpec
    repo: RepoSpec
    billing_mode: str
    max_turns: int | None
    log: TaskLog
    model: str
    branch_name: str
    git_flow: str
    #: The vendor in charge; changes with ``model`` on a failover.
    vendor: str = ""
    worktree_path: str = ""
    #: The branch a local repo had checked out before the run (restored after).
    local_original_branch: str | None = None
    evidence: Evidence = field(default_factory=Evidence)
    approved_plan_text: str = ""
    preflight_allowlist: list[str] | None = None
    gate_prompt: str = ""
    #: Opt-in ``agent_lanes_prompt`` setting: append ``prompt.AGENT_LANES_BLOCK``.
    agent_lanes: bool = False
    skill_prompt: str = ""
    error_context: str = ""
    session_id: str | None = None
    compacted_context: str = ""
    auto_compacted: bool = False
    spend: Spend = field(default_factory=Spend)
    error_class_counts: Counter[str] = field(default_factory=Counter)
    budget_warned: bool = False
    #: "vendor/model" once the run has failed over to the backup model.
    failover_label: str | None = None
    #: Attempts spent on failed work, per model; provider failures are free.
    primary_attempts: int = 0
    backup_attempts: int = 0
    #: Pauses already taken for a provider limit that named no reset time.
    provider_waits: int = 0
    #: The one free re-run after a context overflow has been used.
    overflow_recovered: bool = False
    #: Set when this run continues one that was parked for quota.
    resume: ResumeState | None = None
    #: Set when this run must be parked; the runner raises ``TaskParked``.
    park_request: ParkRequest | None = None
    finished_subtasks: list[str] = field(default_factory=list)
    #: Side-pass fallbacks already reported in the task log.
    reported_fallbacks: set[str] = field(default_factory=set)

    def __post_init__(self) -> None:
        self.vendor = self.vendor or self.task.vendor
        if self.resume is None:
            return
        self.primary_attempts = self.resume.primary_attempts
        self.backup_attempts = self.resume.backup_attempts
        self.spend = Spend(self.resume.cost, self.resume.wall_ms, self.resume.tokens)
        self.session_id = self.resume.session_id
        self.error_context = self.resume.error_context
        self.approved_plan_text = self.resume.plan_text
        self.preflight_allowlist = self.resume.allowlist
        self.finished_subtasks = list(self.resume.finished_subtasks)

    @property
    def keeps_checkout(self) -> bool:
        """Pick up an existing worktree as it is instead of starting clean."""
        return self.task.is_continuation or self.resume is not None

    @property
    def pending_subtasks(self) -> list[model_directives.Subtask]:
        return [s for s in self.task.phase_models.subtasks if s.name not in self.finished_subtasks]

    def resume_state(self, *, waited_seconds: int) -> ResumeState:
        return ResumeState(
            waited_seconds=waited_seconds,
            primary_attempts=self.primary_attempts,
            backup_attempts=self.backup_attempts,
            cost_usd=str(self.spend.cost_usd),
            wall_ms=self.spend.wall_ms,
            tokens=self.spend.tokens,
            # The next job starts on the primary again; a session of the
            # backup's vendor would mean nothing to it.
            session_id=self.session_id if self.vendor == self.task.vendor else None,
            error_context=self.error_context,
            plan_text=self.approved_plan_text,
            allowlist=self.preflight_allowlist,
            finished_subtasks=self.finished_subtasks,
        )

    @property
    def budget_limits(self) -> BudgetLimits:
        return BudgetLimits(
            max_cost_usd=self.task.max_cost_usd,
            max_wall_seconds=self.task.max_wall_seconds,
            billing_mode=self.billing_mode,
        )


def _task_spec(task: Task) -> TaskSpec:
    return TaskSpec(
        id=task.id,
        key=task.task_key,
        title=task.title,
        description=task.description or "",
        acceptance=task.acceptance or "",
        task_type=(task.task_type or "coding").lower(),
        mode=task.mode or "autonomous",
        skip_verify=bool(task.skip_verify),
        git_flow=task.git_flow or "branch",
        is_continuation=bool(task.is_continuation),
        vendor=task.agent_vendor or agent_backends.DEFAULT_VENDOR,
        model=task.claude_model or "",
        backup_vendor=task.backup_vendor,
        backup_model=task.backup_model,
        max_turns=task.max_turns,
        max_cost_usd=task.max_cost_usd,
        max_wall_seconds=task.max_wall_seconds,
        compacted_context=task.compacted_context or "",
        phase_models=model_directives.parse(f"{task.description or ''}\n{task.acceptance or ''}"),
    )


def _repo_spec(repo: Repo) -> RepoSpec:
    return RepoSpec(
        id=repo.id,
        name=repo.name,
        provider=repo.provider or "",
        default_branch=repo.default_branch,
        clone_url=repo.clone_url or "",
        gitea_url=repo.gitea_url or "",
        gitea_owner=repo.gitea_owner or "",
        gitea_repo=repo.gitea_repo or "",
        gitea_token=repo.gitea_token or "",
        pre_cmd=repo.pre_cmd or "",
        build_cmd=repo.build_cmd or "",
        test_cmd=repo.test_cmd or "",
        lint_cmd=repo.lint_cmd or "",
        allowed_tools=repo.claude_allowed_tools,
        max_retries=repo.max_retries,
        timeout_minutes=repo.timeout_minutes,
        inherit_mcp=bool(repo.inherit_mcp),
    )


async def load_specs(task_id: int) -> tuple[TaskSpec, RepoSpec | None, str] | None:
    """Snapshot the task and its repo. Returns ``(task, repo, repo_default_model)``."""
    async with async_session() as db:
        task = await db.get(Task, task_id)
        if task is None:
            logger.error("Task %d not found", task_id)
            return None
        repo = await db.get(Repo, task.repo_id) if task.repo_id is not None else None
        repo_model = repo.claude_model if repo is not None else ""
        return _task_spec(task), (_repo_spec(repo) if repo else None), repo_model or ""


def resolve_max_turns(job_max_turns: int | None, task_max_turns: int | None) -> int | None:
    """Job payload → task column → default; ``-1`` means unlimited (``None``)."""
    if job_max_turns is not None:
        turns = job_max_turns
    elif task_max_turns is not None:
        turns = task_max_turns
    else:
        turns = DEFAULT_MAX_TURNS
    return None if turns == UNLIMITED_TURNS else turns


def resolve_git_flow(task: TaskSpec, repo: RepoSpec) -> str:
    """Local repos support only 'patch' and 'untracked'; coerce the rest."""
    if repo.is_local and task.git_flow not in ("patch", "untracked"):
        logger.warning(
            "Task %s: git_flow=%r is not supported for local repos — using 'patch'",
            task.key,
            task.git_flow,
        )
        return "patch"
    return task.git_flow
