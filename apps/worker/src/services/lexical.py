"""Full-text query building for the lexical recall lanes.

``websearch_to_tsquery`` and ``plainto_tsquery`` AND every word together. Recall
queries are a task title plus its description, or a whole question, so one word
the stored text lacks made the lane return nothing at all. The terms are ORed
instead and ``ts_rank_cd`` orders the hits: more matching terms rank higher.
"""

from __future__ import annotations

import re

#: Long descriptions add noise, not recall; the title comes first.
MAX_TERMS = 48

#: Identifiers stay whole (``enqueueTask``, ``agent-card.json``): PostgreSQL's
#: own parser splits them the same way it split the indexed text.
_TERM = re.compile(r"\w[\w./-]*\w|\w")


def or_query(query: str) -> str:
    """``query`` as ``websearch_to_tsquery`` input matching any of its terms.

    Every term is quoted, so no word of the query is read as an operator.
    Returns ``""`` when the query has no searchable term.
    """
    terms = dict.fromkeys(t.lower() for t in _TERM.findall(query or ""))
    return " or ".join(f'"{t}"' for t in list(terms)[:MAX_TERMS])
