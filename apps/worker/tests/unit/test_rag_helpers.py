"""Pure helpers of the recall lanes: query building and the embedding-model guard."""

from __future__ import annotations

import pytest

from services import embeddings, lexical


# Feature: F-RAG-01
def test_or_query_quotes_and_deduplicates_terms() -> None:
    assert lexical.or_query("Fix the fix: agent-card.json") == (
        '"fix" or "the" or "agent-card.json"'
    )
    # Search operators in the text are terms, not syntax.
    assert lexical.or_query('-a or "b"') == '"a" or "or" or "b"'
    assert lexical.or_query(" ?! ") == ""
    assert lexical.or_query(" ".join(f"w{i}" for i in range(500))).count(" or ") == (
        lexical.MAX_TERMS - 1
    )


# Feature: F-RAG-03
async def test_no_silent_switch_to_another_model(monkeypatch: pytest.MonkeyPatch) -> None:
    tried: list[str] = []

    def load(model_id: str):
        tried.append(model_id)
        raise RuntimeError("no such model")

    monkeypatch.setattr(embeddings, "_model", None)
    monkeypatch.setattr(embeddings, "MODEL_ID", "custom/model")
    monkeypatch.setattr(embeddings, "_load_text_embedding", load)
    assert await embeddings.embed("text") is None
    assert tried == ["custom/model"]


# Feature: F-RAG-03
async def test_model_of_the_wrong_size_is_unavailable(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(embeddings, "_model", None)
    monkeypatch.setattr(embeddings, "DIM", 384)
    monkeypatch.setattr(embeddings, "_load_text_embedding", lambda _id: pytest.fail("loaded"))
    assert await embeddings.embed("text") is None
