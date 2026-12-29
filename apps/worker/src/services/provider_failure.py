"""Tell a provider failure (quota, outage, rejected key) from failed work.

Retrying the agent fixes failed *work*. It does not fix a provider that will
not serve the request, so those failures are recognised here and never spend
one of the task's attempts. Matching runs on the CLI's own error channel
(:meth:`AgentBackend.error_text`), not on the transcript, which may quote any
of these phrases from the code the agent was reading.

Pure: no I/O, no clock beyond the ``now`` a caller may pass in.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta, tzinfo
from zoneinfo import ZoneInfo

from services.agent_backends import AgentBackend, AgentResult

RATE_LIMIT = "api.rate_limit"
OUTAGE = "api.outage"
CLI_MISSING = "cli.not_installed"
KEY_REJECTED = "api.key_rejected"
CONTEXT_OVERFLOW = "api.context_overflow"

#: First match wins: an overflow or a dead key may also mention a limit.
RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        CONTEXT_OVERFLOW,
        re.compile(
            r"prompt is too long|context_length_exceeded|maximum context length"
            r"|(?:exceeds?|exceeded|ran out of room in) (?:the |your )?(?:model'?s? )?"
            r"(?:maximum )?context (?:window|length|limit)"
            r"|input token count .{0,40}exceeds",
            re.I,
        ),
    ),
    (
        KEY_REJECTED,
        re.compile(
            r"invalid api key|invalid x-api-key|incorrect api key|invalid_api_key"
            r"|api key not valid|api_key_invalid|authentication_error"
            r"|api key (?:has been |was |is )?(?:revoked|expired|disabled)"
            r"|credit balance is too low|insufficient_quota|insufficient balance",
            re.I,
        ),
    ),
    (
        RATE_LIMIT,
        re.compile(
            r"rate_limit_error|rate_limit_exceeded|RateLimitError|RESOURCE_EXHAUSTED"
            r"|rate limit (?:of|reached|exceeded)|too many requests|API Error: 429|\b429\b"
            r"|(?:usage|session|weekly|\d+-hour) limit (?:reached|exceeded|will reset)"
            r"|hit your (?:[\w-]+ ){0,2}limit|quota (?:exceeded|exhausted)|exceeded your .{0,20}quota",
            re.I,
        ),
    ),
    (
        OUTAGE,
        re.compile(
            r"overloaded_error|\boverloaded\b|API Error: 5\d\d|internal server error"
            r"|service unavailable|bad gateway|gateway time-?out"
            r"|API Error: (?:connection|request timed out)|ECONNREFUSED|ECONNRESET|ENOTFOUND"
            r"|stream disconnected",
            re.I,
        ),
    ),
)


@dataclass(frozen=True)
class ProviderFailure:
    key: str
    #: The CLI's own words, trimmed for logs and notifications.
    detail: str
    #: When the provider said it will serve again, if it did.
    reset_at: datetime | None = None


def classify(text: str) -> str | None:
    """The key of the first rule matching a CLI error text."""
    return next((key for key, pattern in RULES if pattern.search(text)), None)


def detect(
    backend: AgentBackend, result: AgentResult, *, now: datetime | None = None
) -> ProviderFailure | None:
    """The provider failure behind a failed agent run, or None for failed work."""
    if result.not_installed:
        return ProviderFailure(CLI_MISSING, result.error or "agent CLI not installed")
    if result.exit_code == 0:
        return None
    text = backend.error_text(result)
    key = classify(text)
    if key is None:
        return None
    reset_at = parse_reset(text, now=now or datetime.now(UTC)) if key == RATE_LIMIT else None
    return ProviderFailure(key, _detail(text), reset_at)


def _detail(text: str) -> str:
    return " ".join(text.split())[:300]


# ── Reset times ─────────────────────────────────────────────────────────────

_EPOCH = re.compile(r"limit reached\s*\|\s*(\d{10})\b", re.I)
_ISO = re.compile(
    r"(?:reset|again|until)\w*\W{1,4}(?:at\s+)?"
    r"(\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d))",
    re.I,
)
_RETRY_AFTER = re.compile(r"retry[-_ ]after\"?\s*[:=]?\s*\"?(\d+(?:\.\d+)?)", re.I)
_RELATIVE = re.compile(
    r"(?:resets?|(?:try|retry)(?: again)?) in ((?:\d+(?:\.\d+)?\s*[a-z]+[\s,]*(?:and\s+)?)+)", re.I
)
_AMOUNT = re.compile(r"(\d+(?:\.\d+)?)\s*(ms|d|h|m|s)[a-z]*", re.I)
_CLOCK = re.compile(
    r"(?:resets?|try again)(?: at)?\s+"
    r"(?:(?P<month>[A-Z][a-z]{2})[a-z]*\.? (?P<day>\d{1,2})(?:st|nd|rd|th)?"
    r"(?:,? (?P<year>\d{4}))?,?(?: at)?\s+)?"
    r"(?P<hour>\d{1,2})(?::(?P<minute>\d\d))?\s*(?P<ampm>[ap]m)"
    r"(?:\s*\((?P<zone>[\w/+-]+)\))?",
    re.I,
)
_UNIT_SECONDS = {"ms": 0.001, "s": 1, "m": 60, "h": 3600, "d": 86400}
_MONTHS = ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec")


def parse_reset(text: str, *, now: datetime) -> datetime | None:
    """When a limit resets, from the forms the vendor CLIs print. None if unsaid."""
    if match := _EPOCH.search(text):
        return datetime.fromtimestamp(int(match[1]), tz=UTC)
    if match := _ISO.search(text):
        return datetime.fromisoformat(match[1])
    if match := _RETRY_AFTER.search(text):
        return _after(now, float(match[1]))
    if match := _RELATIVE.search(text):
        seconds = sum(
            float(amount) * _UNIT_SECONDS[unit.lower()]
            for amount, unit in _AMOUNT.findall(match[1])
        )
        return _after(now, seconds) if seconds else None
    if match := _CLOCK.search(text):
        return _clock_time(match, now)
    return None


def _after(now: datetime, seconds: float) -> datetime | None:
    try:
        return now + timedelta(seconds=seconds)
    except OverflowError:
        return None


def _zone(name: str | None) -> tzinfo | None:
    """The named zone; the worker host's local zone when none was printed."""
    if not name:
        return None
    try:
        return ZoneInfo(name)
    except KeyError, ValueError, OSError:
        return None


def _clock_time(match: re.Match[str], now: datetime) -> datetime | None:
    """The next moment the printed wall-clock time occurs."""
    local_now = now.astimezone(_zone(match["zone"]))
    hour = int(match["hour"]) % 12 + (12 if match["ampm"].lower() == "pm" else 0)
    try:
        reset = local_now.replace(
            hour=hour, minute=int(match["minute"] or 0), second=0, microsecond=0
        )
        if not match["month"]:
            return reset if reset > local_now else reset + timedelta(days=1)
        month = _MONTHS.index(match["month"].lower()) + 1
        year = int(match["year"] or local_now.year)
        reset = reset.replace(year=year, month=month, day=int(match["day"]))
        if not match["year"] and reset < local_now - timedelta(days=1):
            reset = reset.replace(year=year + 1)
    except ValueError:
        return None
    return reset
