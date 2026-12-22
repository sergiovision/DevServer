"""The model registry is the single source of model IDs."""

import re
from pathlib import Path

import pytest

from services import agent_backends
from services.agent_backends import VENDOR_MODELS, AntigravityBackend, OpenAIBackend

MIGRATION_005 = Path(__file__).parents[4] / "database" / "migrations" / "005_model_renames.sql"

#: ``agy models`` (1.6.1). ``--model`` is validated strictly, so a picker row
#: missing here is a task that dies at spawn. Refresh when agy is upgraded.
AGY_MODELS = {
    *(
        f"gemini-{line}-{effort}"
        for line in ("4-hydrogen", "4-neon", "helium")
        for effort in ("high", "xhigh", "medium", "low")
    ),
    *(
        f"{line}-{effort}"
        for line in ("gemini-4-carbon", "claude-opus-5-5", "claude-sonnet-5-5")
        for effort in ("high", "medium", "low")
    ),
    "gemini-pro-orchestrator-neon",
    "gemini-pro-orchestrator",
}
#: ``codex debug models --bundled`` (codex-cli 0.179.0), visible entries.
CODEX_MODELS = {
    "gpt-6.3-astra",
    "gpt-6.2-sol",
    "gpt-6.2-astra",
    "gpt-6-astra",
    "gpt-6.1-sol",
    "gpt-6.1-terra",
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.5",
}
SERVED = [(AntigravityBackend, AGY_MODELS), (OpenAIBackend, CODEX_MODELS)]


def test_every_vendor_has_exactly_one_default_listed_first_in_picker():
    for vendor in VENDOR_MODELS:
        defaults = [m for m in VENDOR_MODELS[vendor] if m.is_default]
        assert len(defaults) == 1, vendor
        assert agent_backends.picker_models(vendor)[0].is_default


def test_deprecated_models_are_hidden_from_picker_but_still_known():
    assert "claude-sonnet-4-6" not in {m.id for m in agent_backends.picker_models("anthropic")}
    assert agent_backends.is_known_model("claude-sonnet-4-6")


def test_new_models_are_offered():
    offered = {m.id for vendor in VENDOR_MODELS for m in agent_backends.picker_models(vendor)}
    assert {
        "claude-fable-5-2",
        "claude-haiku-5-5",
        "claude-opus-5-6",
        "claude-sonnet-5-6",
        "gemini-4-hydrogen-high",
        "gemini-helium-high",
        "claude-opus-5-5-high",
        "gpt-6.3-astra",
        "gpt-6.2-sol",
    } <= offered


def test_ids_are_unique_per_vendor():
    for vendor, models in VENDOR_MODELS.items():
        ids = [m.id for m in models]
        assert len(ids) == len(set(ids)), vendor


def test_registry_payload_shape():
    payload = agent_backends.registry_payload()
    assert payload["anthropic"]["default_model"] == agent_backends.default_model("anthropic")
    assert {"id", "label", "is_default", "deprecated"} <= set(payload["glm"]["models"][0])


def test_registry_payload_publishes_aliases_with_their_current_target():
    payload = agent_backends.registry_payload()
    aliases = {a["id"]: a["resolves_to"] for a in payload["anthropic"]["aliases"]}

    assert aliases["claude-opus-latest"] == "claude-opus-5-6"
    assert aliases["claude-fable-latest"] == "claude-fable-5-2"
    assert agent_backends.resolve_model("anthropic", "claude-opus-latest") == "claude-opus-5-6"
    assert payload["glm"]["aliases"] == []


def test_every_alias_resolves_to_a_registered_model():
    for vendor in VENDOR_MODELS:
        ids = {m.id for m in VENDOR_MODELS[vendor]}
        for alias in agent_backends.model_aliases_for(vendor):
            assert alias.resolves_to in ids, alias.id


# Feature: F-MODEL-01
@pytest.mark.parametrize(("backend", "served"), SERVED)
def test_picker_offers_only_models_the_cli_serves(backend, served):
    assert {m.id for m in agent_backends.picker_models(backend.vendor)} <= served


# Feature: F-MODEL-01
@pytest.mark.parametrize(("backend", "served"), SERVED)
def test_every_retired_model_is_remapped_to_a_served_one(backend, served):
    remap = backend._LEGACY_MODEL_ALIASES
    retired = {m.id for m in VENDOR_MODELS[backend.vendor]} - served

    assert retired <= remap.keys()
    assert set(remap.values()) <= served
    assert not remap.keys() & served


def test_retired_model_is_remapped_on_the_command_line():
    command = AntigravityBackend().build_command(
        prompt="hi",
        model="gemini-4-argon-medium",
        allowed_tools="",
        session_id=None,
        max_turns=None,
    )
    assert command[command.index("--model") + 1] == "gemini-4-carbon-medium"


# Feature: F-MODEL-02
def test_migration_005_matches_the_spawn_time_remapping():
    rows = re.findall(r"^\s+\('([^']+)', '([^']+)'\)", MIGRATION_005.read_text(), re.M)
    renames = dict(rows)
    assert len(rows) == len(renames)
    concrete = {k: v for k, v in renames.items() if not k.endswith("-latest")}
    floating = {k: v for k, v in renames.items() if k.endswith("-latest")}

    assert concrete == AntigravityBackend._LEGACY_MODEL_ALIASES
    for old, new in floating.items():
        target = agent_backends.resolve_model("google", new)
        assert target in AGY_MODELS
        assert agent_backends.resolve_model("google", old) == target
    # No target is a source: a replay must match nothing.
    assert not set(renames.values()) & renames.keys()
