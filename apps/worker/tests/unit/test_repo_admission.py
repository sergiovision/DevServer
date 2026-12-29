"""Specification: which tasks may work on one repository at the same time."""

from __future__ import annotations

import pytest

from services.repo_lock import Claim, LeaseMode, conflicts

A, B = frozenset({"anthropic"}), frozenset({"openai"})


@pytest.mark.parametrize(
    ("mine", "theirs", "vendors", "expected"),
    [
        (LeaseMode.PARALLEL, LeaseMode.PARALLEL, A, False),
        (LeaseMode.PARALLEL, LeaseMode.COMMIT, A, False),
        (LeaseMode.COMMIT, LeaseMode.COMMIT, B, True),
        (LeaseMode.SHARED_FOLDER, LeaseMode.SHARED_FOLDER, B, False),
        (LeaseMode.SHARED_FOLDER, LeaseMode.SHARED_FOLDER, A | B, True),
        (LeaseMode.SHARED_FOLDER, LeaseMode.EXCLUSIVE, B, True),
        (LeaseMode.EXCLUSIVE, LeaseMode.PARALLEL, B, True),
    ],
)
def test_conflicts(
    mine: LeaseMode, theirs: LeaseMode, vendors: frozenset[str], expected: bool
) -> None:
    assert conflicts(Claim("r", "T-1", mine, A), theirs, vendors) is expected
