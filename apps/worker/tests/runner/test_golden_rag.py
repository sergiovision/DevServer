"""Golden recall sets for the RAG lanes, on a real PostgreSQL (tests/golden.py).

Each set is scored twice: with vectors, and with the embedding model down —
the lexical lane is the only recall an air-gapped or broken install has.
"""

# Feature: F-RAG-01
# Feature: F-RAG-02

from __future__ import annotations

from pathlib import Path

import pytest
from sqlalchemy import text

from models.base import async_session
from services import corpus, embeddings, memory

from .. import golden
from .support import seed_task

pytestmark = pytest.mark.usefixtures("db_engine", "quiet_world")

_REAL_EMBED = embeddings.embed
_REAL_EMBED_BATCH = embeddings.embed_batch


@pytest.fixture(params=["vector", "lexical"])
def lane(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> str:
    """Install the golden embedder, or none at all."""

    async def embed_batch(values: list[str]) -> list[list[float] | None]:
        if request.param == "lexical":
            return [None] * len(values)
        return [golden.hash_embedding(v) for v in values]

    async def embed(value: str) -> list[float] | None:
        return (await embed_batch([value]))[0]

    real = golden.REAL_MODEL and request.param == "vector"
    monkeypatch.setattr(embeddings, "embed", _REAL_EMBED if real else embed)
    monkeypatch.setattr(embeddings, "embed_batch", _REAL_EMBED_BATCH if real else embed_batch)
    return request.param


def _baseline(data: dict, lane: str) -> dict[str, float]:
    return data["baseline" if lane == "vector" else "baseline_lexical"]


async def _repo_id(git_repo: Path) -> int:
    task_id = await seed_task(git_repo)
    async with async_session() as db:
        return (
            await db.execute(text("SELECT repo_id FROM tasks WHERE id = :t"), {"t": task_id})
        ).scalar_one()


async def test_memory_recall(git_repo: Path, lane: str) -> None:
    data = golden.load("rag_memory")
    repo_id = await _repo_id(git_repo)
    score = golden.Score()
    async with async_session() as db:
        names = {
            await memory.store_memory(db, repo_id, m["text"]): m["id"] for m in data["memories"]
        }
        for case in data["cases"]:
            hits = await memory.search_memory_hybrid(db, repo_id, case["input"], limit=5)
            score.add(case["id"], [names[h["id"]] for h in hits], case["expect"])
    print(f"\nrag_memory[{lane}]", score.metrics())
    score.check(_baseline(data, lane))


async def test_corpus_search(git_repo: Path, lane: str) -> None:
    data = golden.load("rag_corpus")
    repo_id = await _repo_id(git_repo)
    for rel, content in data["files"].items():
        (git_repo / rel).parent.mkdir(parents=True, exist_ok=True)
        (git_repo / rel).write_text(content)
    score = golden.Score()
    async with async_session() as db:
        for kind in ("code", "doc"):
            assert (await corpus.ingest(db, repo_id, str(git_repo), kind=kind))["ok"]
        for case in data["cases"]:
            hits = await corpus.search(db, repo_id, case["input"], kind=case.get("kind"), limit=5)
            score.add(case["id"], [h["path"] for h in hits], case["expect"])
    print(f"\nrag_corpus[{lane}]", score.metrics())
    score.check(_baseline(data, lane))
