"""Specification: ``model:`` directives in a task's text."""

from __future__ import annotations

import pytest

from services import agent_backends
from services.model_directives import PhaseModels, Subtask, parse


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("Fix the login page.", PhaseModels()),
        ("", PhaseModels()),
        ("Use for planning model:haiku.", PhaseModels(planning="haiku")),
        ("For Verification MODEL: gpt-luna-latest", PhaseModels(verification="gpt-luna-latest")),
        (
            "<p>for planning model:gemini-3.8-flash-high</p><p>for verification model:haiku</p>",
            PhaseModels(planning="gemini-3.8-flash-high", verification="haiku"),
        ),
        (
            "for subtask &quot;Write docs&quot; model:haiku\nfor subtask “Tests” model:sonnet",
            PhaseModels(subtasks=(Subtask("Write docs", "haiku"), Subtask("Tests", "sonnet"))),
        ),
        ("for planning model:a\nfor planning model:b", PhaseModels(planning="b")),
        ("Document `for planning model:haiku` in the README", PhaseModels()),
        ("```\nfor planning model:haiku\n```", PhaseModels()),
        ("<code>for planning model:haiku</code>", PhaseModels()),
        ("the syntax is for planning model:<alias>\nnext line", PhaseModels()),
        ("prepare for planning the model: haiku", PhaseModels()),
    ],
)
def test_parse(text: str, expected: PhaseModels) -> None:
    assert parse(text) == expected


@pytest.mark.parametrize(
    ("alias", "preferred", "expected"),
    [
        ("haiku", "openai", ("anthropic", "haiku-latest")),
        ("gpt-luna", "anthropic", ("openai", "gpt-luna-latest")),
        ("luna", "anthropic", ("openai", "gpt-luna-latest")),
        ("glm-5-turbo", "anthropic", ("glm", "glm-5-turbo")),
        ("openai/my-azure-deployment", "anthropic", ("openai", "my-azure-deployment")),
        ("nobody/x", "anthropic", None),
        ("no-such-model", "anthropic", None),
    ],
)
def test_find_model(alias: str, preferred: str, expected: tuple[str, str] | None) -> None:
    assert agent_backends.find_model(alias, preferred_vendor=preferred) == expected
