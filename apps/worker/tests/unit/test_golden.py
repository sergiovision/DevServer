"""Exact golden sets: every labelled case must pass (see tests/golden.py)."""

from __future__ import annotations

import pytest

from services import error_classifier, secret_rules

from .. import golden


def _cases(name: str) -> list:
    return [pytest.param(c, id=c["id"]) for c in golden.load(name)["cases"]]


# Feature: F-EVAL-01
@pytest.mark.parametrize("case", _cases("secret_redaction"))
def test_secret_redaction(case: dict) -> None:
    redacted, found = secret_rules.redact_secrets("".join(case["input"]))
    assert redacted == case["expect"]
    assert sorted(set(found)) == case["found"]


# Feature: F-EVAL-01
def test_every_secret_rule_has_a_golden_case() -> None:
    covered = {k for c in golden.load("secret_redaction")["cases"] for k in c["found"]}
    assert covered == {key for key, _ in secret_rules.SECRET_RULES}


# Feature: F-EVAL-02
@pytest.mark.parametrize("case", _cases("error_classifier"))
def test_error_classifier(case: dict) -> None:
    got = error_classifier.classify(case["input"])
    assert (got.key if got else None) == case["expect"]


# Feature: F-EVAL-02
def test_every_error_rule_has_a_golden_case() -> None:
    covered = {c["expect"] for c in golden.load("error_classifier")["cases"]} - {None}
    assert covered == {rule.key for rule in error_classifier.RULES}


def test_score_metrics_and_baseline() -> None:
    score = golden.Score()
    score.add("first", ["a", "b"], ["a"])
    score.add("second", ["a", "b"], ["b"])
    score.add("missing", ["a"], ["z"])
    assert score.metrics() == {"hit@1": 0.333, "hit@3": 0.667, "mrr": 0.5}
    score.check({"mrr": 0.5})
    with pytest.raises(AssertionError, match="below baseline"):
        score.check({"mrr": 0.6})
