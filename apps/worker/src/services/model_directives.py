"""``model:`` directives in a task's text: cheaper models for side passes.

    for planning model:haiku
    for verification model:claude-haiku-latest
    for subtask "Update the changelog" model:gpt-luna

:func:`parse` is pure and only reads the text. Which vendor an alias belongs
to, and whether that model can run at all, is decided when the pass starts
(``services.runner.side_passes``).
"""

from __future__ import annotations

import html
import re
from dataclasses import dataclass

#: Code is quoted, not addressed to the worker.
_CODE = re.compile(
    r"```.*?(?:```|\Z)|`[^`\n]*`|<pre\b.*?</pre>|<code\b.*?</code>", re.DOTALL | re.IGNORECASE
)
_BLOCK_END = re.compile(r"<br\s*/?>|</(?:p|div|li|ul|ol|h\d|blockquote)>", re.IGNORECASE)
_TAG = re.compile(
    r"</?(?:p|div|li|ul|ol|h\d|blockquote|span|strong|em|b|i|u|a)\b[^>]*>", re.IGNORECASE
)
_QUOTES = str.maketrans(dict.fromkeys("“”„«»", '"') | {"\u00a0": " "})
_DIRECTIVE = re.compile(
    r"\bfor[ \t]+(?:(?P<phase>planning|verification)|subtask[ \t]+\"(?P<subtask>[^\"\n]+)\")"
    r"[ \t]+model:[ \t]*(?P<alias>[a-z0-9][\w./-]*)",
    re.IGNORECASE,
)
_SUBTASK_NAME_CHARS = 120


@dataclass(frozen=True)
class Subtask:
    name: str
    alias: str


@dataclass(frozen=True)
class PhaseModels:
    planning: str = ""
    verification: str = ""
    subtasks: tuple[Subtask, ...] = ()

    def __bool__(self) -> bool:
        return bool(self.planning or self.verification or self.subtasks)

    @property
    def aliases(self) -> tuple[str, ...]:
        named = (self.planning, self.verification, *(s.alias for s in self.subtasks))
        return tuple(alias for alias in named if alias)


def _plain_text(text: str) -> str:
    """Task text without code and markup (descriptions may be HTML)."""
    text = _TAG.sub("", _BLOCK_END.sub("\n", _CODE.sub(" ", text)))
    return html.unescape(text).translate(_QUOTES)


def parse(text: str) -> PhaseModels:
    """The directives in ``text``. A repeated phase or subtask: the last one wins."""
    phases: dict[str, str] = {}
    subtasks: dict[str, str] = {}
    for match in _DIRECTIVE.finditer(_plain_text(text or "")):
        alias = match["alias"].rstrip("./-")
        if match["phase"]:
            phases[match["phase"].lower()] = alias
        elif name := " ".join(match["subtask"].split())[:_SUBTASK_NAME_CHARS]:
            subtasks[name] = alias
    return PhaseModels(
        planning=phases.get("planning", ""),
        verification=phases.get("verification", ""),
        subtasks=tuple(Subtask(name, alias) for name, alias in subtasks.items()),
    )
