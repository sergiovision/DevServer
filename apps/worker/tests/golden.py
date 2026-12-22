"""Golden sets: labelled cases that pin behaviour and measure recall quality.

Case files live in ``tests/fixtures/golden/*.json``. Two kinds:

* **exact** — every case must pass (secret redaction, error classification).
* **graded** — ranked retrieval, scored as hit@1 / hit@3 / MRR and compared
  with the ``baseline`` stored in the file. A change may raise a baseline; it
  must never lower one to turn a red run green.

The RAG sets run on a deterministic embedder (:func:`hash_embedding`), so they
need no model download and give the same score on every machine. It only sees
word overlap: it measures *our* ranking, fusion and filtering, not how well the
real model understands paraphrases. Set ``DEVSERVER_GOLDEN_REAL_MODEL=1`` to
score the same sets with the configured fastembed model.
"""

from __future__ import annotations

import json
import math
import os
import re
from dataclasses import dataclass, field
from pathlib import Path

GOLDEN_DIR = Path(__file__).parent / "fixtures" / "golden"
REAL_MODEL = os.environ.get("DEVSERVER_GOLDEN_REAL_MODEL") == "1"
DIM = 768


def load(name: str) -> dict:
    """Read a golden file and refuse one that cannot test anything."""
    data = json.loads((GOLDEN_DIR / f"{name}.json").read_text(encoding="utf-8"))
    cases = data["cases"]
    assert cases, f"{name}: no cases"
    ids = [c["id"] for c in cases]
    assert len(ids) == len(set(ids)), f"{name}: duplicate case ids"
    return data


def hash_embedding(value: str) -> list[float]:
    """Bag-of-words vector: each word hashed (FNV-1a) into one of 768 buckets."""
    vec = [0.0] * DIM
    for word in re.findall(r"[a-z0-9]+", value.lower()):
        h = 0x811C9DC5
        for byte in word.encode():
            h = ((h ^ byte) * 0x01000193) & 0xFFFFFFFF
        vec[h % DIM] += 1.0
    norm = math.sqrt(sum(v * v for v in vec))
    return [v / norm for v in vec] if norm else vec


@dataclass
class Score:
    """Ranked-retrieval metrics over a golden set."""

    ranks: dict[str, int | None] = field(default_factory=dict)

    def add(self, case_id: str, ranked: list[str], expected: list[str]) -> None:
        self.ranks[case_id] = next(
            (i for i, got in enumerate(ranked, start=1) if got in expected), None
        )

    def _share(self, k: int) -> float:
        return sum(1 for r in self.ranks.values() if r and r <= k) / len(self.ranks)

    def metrics(self) -> dict[str, float]:
        mrr = sum(1 / r for r in self.ranks.values() if r) / len(self.ranks)
        return {
            "hit@1": round(self._share(1), 3),
            "hit@3": round(self._share(3), 3),
            "mrr": round(mrr, 3),
        }

    def check(self, baseline: dict[str, float]) -> None:
        """Fail when any metric drops below the recorded baseline."""
        got = self.metrics()
        misses = {k: r for k, r in self.ranks.items() if r != 1}
        worse = {k: (got[k], want) for k, want in baseline.items() if got[k] < want}
        assert not worse, f"below baseline (got, want): {worse}; not ranked first: {misses}"
