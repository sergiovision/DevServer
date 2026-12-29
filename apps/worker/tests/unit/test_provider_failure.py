"""Specification: which agent failures are the provider's, and when they end."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from services import provider_failure
from services.agent_backends import AgentResult, AntigravityBackend, ClaudeBackend, OpenAIBackend

from .. import golden

NOW = datetime(2026, 3, 10, 12, 0, tzinfo=UTC)
_CASES = golden.load("provider_failure")["cases"]


# Feature: F-EVAL-02
@pytest.mark.parametrize("case", [pytest.param(c, id=c["id"]) for c in _CASES])
def test_golden_provider_failures(case: dict) -> None:
    assert provider_failure.classify(case["input"]) == case["expect"]


# Feature: F-EVAL-02
def test_every_provider_rule_has_a_golden_case() -> None:
    assert {c["expect"] for c in _CASES} - {None} == {key for key, _ in provider_failure.RULES}


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("usage limit reached|1773154800", datetime(2026, 3, 10, 15, 0, tzinfo=UTC)),
        ("resets_at: 2026-03-10T15:30:00Z", datetime(2026, 3, 10, 15, 30, tzinfo=UTC)),
        ("Please try again in 20.5s", NOW + timedelta(seconds=20.5)),
        ("Try again in 2 hours 5 minutes.", NOW + timedelta(hours=2, minutes=5)),
        ("try again in 1h2m3s", NOW + timedelta(hours=1, minutes=2, seconds=3)),
        ("retry-after: 90", NOW + timedelta(seconds=90)),
        ("resets 3pm (UTC)", datetime(2026, 3, 10, 15, 0, tzinfo=UTC)),
        ("resets 3:30am (UTC)", datetime(2026, 3, 11, 3, 30, tzinfo=UTC)),
        (
            "resets Mar 12, 9am (Europe/Berlin)",
            datetime(2026, 3, 12, 9, 0, tzinfo=ZoneInfo("Europe/Berlin")),
        ),
        ("rate limit reached", None),
    ],
)
def test_reset_time_is_parsed(text: str, expected: datetime | None) -> None:
    assert provider_failure.parse_reset(text, now=NOW) == expected


def _claude(result: str, **fields: object) -> AgentResult:
    raw = json.dumps({"result": result, "session_id": "s", **fields})
    parsed = ClaudeBackend().parse_output(raw, None)
    parsed.exit_code = 1
    return parsed


def test_phrases_quoted_by_the_agent_are_not_provider_failures() -> None:
    quoted = "I fixed the 'invalid api key' branch and the 429 rate_limit_error handler"
    result = _claude(quoted, num_turns=12)
    assert provider_failure.detect(ClaudeBackend(), result) is None

    codex = AgentResult(result=quoted, raw_output=quoted, num_turns=0, exit_code=1)
    assert provider_failure.detect(OpenAIBackend(), codex) is None

    agy = AgentResult(result=quoted + " x" * 400, exit_code=1)
    assert provider_failure.detect(AntigravityBackend(), agy) is None


def test_the_cli_error_fields_are_read() -> None:
    flagged = _claude("API Error: 529 overloaded", num_turns=12, is_error=True)
    found = provider_failure.detect(ClaudeBackend(), flagged)
    assert found is not None and found.key == provider_failure.OUTAGE

    on_stderr = AgentResult(exit_code=1, stderr="Error: RESOURCE_EXHAUSTED")
    found = provider_failure.detect(AntigravityBackend(), on_stderr)
    assert found is not None and found.key == provider_failure.RATE_LIMIT


def test_a_missing_cli_is_a_provider_failure() -> None:
    result = AgentResult(exit_code=-1, error="codex CLI not found", not_installed=True)
    found = provider_failure.detect(OpenAIBackend(), result)
    assert found is not None and found.key == provider_failure.CLI_MISSING
