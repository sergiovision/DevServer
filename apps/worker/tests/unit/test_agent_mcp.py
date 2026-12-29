"""Specification: no spawned CLI inherits MCP servers it was not granted."""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from services import agent_cli_installer, llm_client, proc
from services.agent_backends import ClaudeBackend, GLMBackend, OpenAIBackend
from services.runner import agent_call


@pytest.fixture
def spawned(monkeypatch: pytest.MonkeyPatch) -> list[tuple[list[str], dict | None]]:
    """Every spawned command with the MCP config that existed at that moment."""
    calls: list[tuple[list[str], dict | None]] = []

    async def fake_run(cmd: list[str], **_: object) -> tuple[int, bytes, bytes]:
        config = None
        if "--mcp-config" in cmd:
            config = json.loads(Path(cmd[cmd.index("--mcp-config") + 1]).read_text())
        calls.append((cmd, config))
        return 0, b'{"result": "ok"}', b""

    monkeypatch.setattr(proc, "run", fake_run)
    monkeypatch.setattr(agent_cli_installer, "ensure_cli", AsyncMock(return_value=True))
    return calls


def _call(**overrides: object) -> agent_call.AgentInvocation:
    values: dict = {
        "backend": ClaudeBackend(),
        "worktree_path": "/tmp",
        "prompt": "p",
        "model": "m",
        "allowed_tools": "",
        "session_id": None,
        "timeout_minutes": 1,
        "task_id": 1,
        "run_id": None,
        "billing_mode": "max",
        "max_turns": None,
    }
    return agent_call.AgentInvocation(**{**values, **overrides})


@pytest.mark.parametrize("backend", [ClaudeBackend(), GLMBackend()])
async def test_task_runs_mount_an_empty_strict_config(spawned, backend) -> None:
    await agent_call.run_agent(_call(backend=backend))
    ((cmd, config),) = spawned
    assert "--strict-mcp-config" in cmd
    assert config == {"mcpServers": {}}
    assert not Path(cmd[cmd.index("--mcp-config") + 1]).exists(), "deleted after the run"


async def test_an_opted_in_repo_inherits_the_host_servers(spawned) -> None:
    await agent_call.run_agent(_call(inherit_mcp=True))
    ((cmd, _),) = spawned
    assert "--strict-mcp-config" not in cmd
    assert "--mcp-config" not in cmd


async def test_codex_switches_the_host_servers_off_by_name(
    spawned, monkeypatch, tmp_path: Path
) -> None:
    (tmp_path / "config.toml").write_text(
        '[mcp_servers.jira]\ncommand = "x"\n[mcp_servers."odd name"]\ncommand = "x"\n'
    )
    monkeypatch.setenv("CODEX_HOME", str(tmp_path))
    await agent_call.run_agent(_call(backend=OpenAIBackend()))
    ((cmd, _),) = spawned
    assert "mcp_servers.jira.enabled=false" in cmd
    assert not any("odd name" in arg for arg in cmd)


async def test_system_completions_carry_no_tools_at_all(spawned) -> None:
    answer = await llm_client._complete_via_cli(
        vendor="anthropic", model="m", prompt="p", timeout=1
    )
    assert answer == "ok"
    ((cmd, config),) = spawned
    assert config == {"mcpServers": {}}
    denied = cmd[cmd.index("--disallowedTools") + 1].split(",")
    assert {"Bash", "Edit", "Write", "Read", "Task"} <= set(denied)
    assert "--max-turns" not in cmd
