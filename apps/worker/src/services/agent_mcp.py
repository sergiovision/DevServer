"""Worker-owned MCP configuration for spawned agent CLIs.

A CLI that inherits the host's MCP servers sends every one of their tool
schemas with every turn. Task runs and one-shot completions therefore get an
explicit, empty server list; a repository opts back in to the host's servers
with ``repos.inherit_mcp``.
"""

from __future__ import annotations

import contextlib
import json
import tempfile
from collections.abc import Iterator
from pathlib import Path

#: Every built-in tool, for completions that must not use any.
BUILTIN_TOOLS = "Bash,Edit,Write,Read,Glob,Grep,WebFetch,WebSearch,NotebookEdit,Task,TodoWrite"


def write_empty_config(directory: str) -> str:
    """Write an MCP config without servers into ``directory``; return its path."""
    path = Path(directory) / "mcp-empty.json"
    path.write_text(json.dumps({"mcpServers": {}}), encoding="utf-8")
    return str(path)


@contextlib.contextmanager
def task_config(*, inherit: bool) -> Iterator[str | None]:
    """The MCP config of one agent run, deleted when the run ends.

    None when the repository inherits the host's servers.
    """
    if inherit:
        yield None
        return
    with tempfile.TemporaryDirectory(prefix="devserver-mcp-") as directory:
        yield write_empty_config(directory)
