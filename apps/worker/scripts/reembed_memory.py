#!/usr/bin/env python
"""Backfill embeddings with the local model: memories, facts and the corpus.

Run after switching from the Voyage cloud API to local fastembed
embeddings (services/embeddings.py). The dimension migration in
001_initial.sql drops the old 1536-dim vectors, so every row needs a fresh
768-dim embedding. This script regenerates embeddings for any row whose
``embedding`` is NULL.

After changing EMBEDDING_MODEL run it with ``--all``: vectors of two models are
not comparable, so rows embedded by the old one would be recalled at random.

Idempotent and resumable — re-running only touches rows still missing a
vector. Safe to run while the worker is live.

Usage (from apps/worker/):
    uv run python scripts/reembed_memory.py
    uv run python scripts/reembed_memory.py --all   # re-embed every row
"""

from __future__ import annotations

import argparse
import asyncio
import os
import sys

# Make the worker `src/` package importable (config, services.*).
_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(_HERE, "..", "src"))

import asyncpg  # noqa: E402

from config import settings  # noqa: E402
from services import embeddings  # noqa: E402

_BATCH = 64

# Every table with an ``embedding`` column, and the text its vector is made of.
_TABLES = {
    "agent_memory": "content",
    "memory_facts": "concat_ws(' ', subject, predicate, object)",
    "corpus_chunks": "content",
}


async def _reembed(conn: asyncpg.Connection, table: str, content: str, reembed_all: bool) -> int:
    """Re-embed one table. Returns the number of rows left without a new vector."""
    where = "" if reembed_all else "WHERE embedding IS NULL"
    ids = [r["id"] for r in await conn.fetch(f"SELECT id FROM {table} {where} ORDER BY id")]
    print(f"{table}: {len(ids)} row(s) to embed")
    done = 0
    for start in range(0, len(ids), _BATCH):
        rows = await conn.fetch(
            f"SELECT id, {content} AS content FROM {table} WHERE id = ANY($1::bigint[])",
            ids[start : start + _BATCH],
        )
        vecs = await embeddings.embed_batch([r["content"] or "" for r in rows])
        for row, vec in zip(rows, vecs, strict=True):
            if vec is None:
                continue
            await conn.execute(
                f"UPDATE {table} SET embedding = $1::vector WHERE id = $2",
                str(list(vec)),
                row["id"],
            )
            done += 1
        print(f"  {min(start + _BATCH, len(ids))}/{len(ids)} processed", flush=True)
    return len(ids) - done


async def main(reembed_all: bool) -> None:
    dsn = settings.database_url
    if not dsn:
        print("DATABASE_URL not configured", file=sys.stderr)
        sys.exit(1)

    print(f"Embedding model: {embeddings.MODEL_ID} ({embeddings.DIM}d)")
    await embeddings.warm_up()

    conn = await asyncpg.connect(dsn)
    try:
        missing = 0
        for table, content in _TABLES.items():
            missing += await _reembed(conn, table, content, reembed_all)
    finally:
        await conn.close()
    if missing:
        print(f"{missing} row(s) could not be embedded; see the log above", file=sys.stderr)
        sys.exit(1)
    print("Done.")


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument(
        "--all",
        action="store_true",
        help="re-embed every row, not just rows missing a vector",
    )
    args = ap.parse_args()
    asyncio.run(main(args.all))
