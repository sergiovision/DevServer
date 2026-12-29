"""Waiting out a quota without occupying a worker slot.

When every usable model is out of quota and a provider said when it resets,
the task goes back to ``queued`` and its job is deferred until then. What the
run has learned so far (attempts used, spend, session, approved plan) travels
in the job payload as a :class:`ResumeState`, so the wait costs nothing and a
fresh start by the operator is not affected by it.
"""

from __future__ import annotations

import dataclasses
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal, InvalidOperation

#: Total time one task may spend waiting for quota before it fails.
MAX_TOTAL_WAIT = timedelta(hours=6)
_MIN_WAIT = timedelta(seconds=30)
_MAX_TEXT_CHARS = 20_000

#: Failure reason prefix when no model is left and waiting is not an option.
ROTATION_EXHAUSTED = "rotation_exhausted"


@dataclass(frozen=True)
class ResumeState:
    """The part of a parked run that its next job needs."""

    waited_seconds: int = 0
    primary_attempts: int = 0
    backup_attempts: int = 0
    cost_usd: str = "0"
    wall_ms: int = 0
    tokens: int = 0
    session_id: str | None = None
    error_context: str = ""
    plan_text: str = ""
    allowlist: list[str] | None = None
    finished_subtasks: list[str] = dataclasses.field(default_factory=list)

    @property
    def cost(self) -> Decimal:
        try:
            return Decimal(self.cost_usd)
        except InvalidOperation:
            return Decimal("0")

    def to_payload(self) -> dict:
        data = dataclasses.asdict(self)
        data["error_context"] = self.error_context[-_MAX_TEXT_CHARS:]
        return data

    @classmethod
    def from_payload(cls, data: object) -> ResumeState | None:
        """Read the state back; None when the job was never parked."""
        if not isinstance(data, dict):
            return None
        known = {field.name for field in dataclasses.fields(cls)}
        return cls(**{key: value for key, value in data.items() if key in known})


@dataclass(frozen=True)
class ParkRequest:
    delay: timedelta
    resume: ResumeState


class TaskParked(Exception):
    """The run stopped to wait for quota; the caller must defer its job."""

    def __init__(self, request: ParkRequest) -> None:
        super().__init__(f"parked for {request.delay}")
        self.request = request


def wait_until(
    resets: list[datetime], *, waited_seconds: int, now: datetime | None = None
) -> timedelta | None:
    """How long to wait for the earliest reset; None when it is not worth it."""
    if not resets:
        return None
    wait = max(min(resets) - (now or datetime.now(UTC)), _MIN_WAIT)
    if timedelta(seconds=waited_seconds) + wait > MAX_TOTAL_WAIT:
        return None
    return wait
