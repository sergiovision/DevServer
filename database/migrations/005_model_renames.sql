-- 005 — Retired Google (Antigravity) models → their replacements
--
-- agy 1.6.1 renamed Gemini 4 Argon to Carbon, folded the Flash line into
-- Gemini 4 Hydrogen and dropped Gemini Pro and GPT-OSS 120B. The worker remaps
-- a retired slug when it spawns the CLI, so old rows keep running; this makes
-- the stored selection say what actually runs, and lets the pickers show it.
-- The list is ``AntigravityBackend._LEGACY_MODEL_ALIASES`` plus the floating
-- aliases of the retired lines (``services/model_aliases.py``);
-- tests/unit/test_registry.py keeps them in step.
--
-- Deliberately left alone:
--   * Finished tasks (done / failed / cancelled / retired) — history.
--   * OpenAI rows — with OPENAI_BASE_URL the model is a user-chosen Azure
--     deployment name that may equal a retired slug. Spawn-time remapping
--     knows about Azure; SQL does not.
--   * The System LLM in 'api' mode — it calls Google's HTTP API, which has its
--     own model names.
--   * A repo default that is not a gemini-* slug — repos carry no vendor, and
--     'claude-sonnet-4-6' there most likely means Anthropic.
--
-- Idempotent: no target is itself a source, so a replay matches nothing.

DO $renames$
BEGIN
    DROP TABLE IF EXISTS pg_temp.model_renames_005;
    CREATE TEMP TABLE model_renames_005 (old TEXT PRIMARY KEY, new TEXT NOT NULL) ON COMMIT DROP;
    INSERT INTO model_renames_005 (old, new) VALUES
        ('gemini-4', 'gemini-4-hydrogen-high'),
        ('gemini-4-neon', 'gemini-4-neon-high'),
        ('gemini-4-hydrogen', 'gemini-4-hydrogen-high'),
        ('gemini-4-flash', 'gemini-4-hydrogen-high'),
        ('gemini-4-carbon', 'gemini-4-carbon-high'),
        ('gemini-4-pro', 'gemini-4-carbon-high'),
        ('gemini-4-argon', 'gemini-4-carbon-high'),
        ('gemini-4-argon-pro', 'gemini-4-carbon-high'),
        ('gemini-4-argon-high', 'gemini-4-carbon-high'),
        ('gemini-4-argon-medium', 'gemini-4-carbon-medium'),
        ('gemini-4-argon-low', 'gemini-4-carbon-low'),
        ('gemini-pro-orchestrator-g1-pro', 'gemini-pro-orchestrator'),
        ('gemini-helium', 'gemini-helium-high'),
        ('gemini-4-helium', 'gemini-helium-high'),
        ('gemini-4-helium-high', 'gemini-helium-high'),
        ('gemini-4-helium-xhigh', 'gemini-helium-xhigh'),
        ('gemini-4-helium-medium', 'gemini-helium-medium'),
        ('gemini-4-helium-low', 'gemini-helium-low'),
        ('gemini-3.8', 'gemini-4-hydrogen-high'),
        ('gemini-3.8-flash', 'gemini-4-hydrogen-high'),
        ('gemini-3.8-flash-high', 'gemini-4-hydrogen-high'),
        ('gemini-3.8-flash-medium', 'gemini-4-hydrogen-medium'),
        ('gemini-3.8-flash-low', 'gemini-4-hydrogen-low'),
        ('gemini-3.8-pro', 'gemini-4-hydrogen-high'),
        ('gemini-3.8-pro-high', 'gemini-4-hydrogen-high'),
        ('gemini-3.8-pro-low', 'gemini-4-hydrogen-low'),
        ('gemini-3.7-pro', 'gemini-4-hydrogen-high'),
        ('gemini-3.7-pro-high', 'gemini-4-hydrogen-high'),
        ('gemini-3.7-pro-low', 'gemini-4-hydrogen-low'),
        ('gemini-3.7-flash', 'gemini-4-hydrogen-high'),
        ('gemini-3.7-flash-high', 'gemini-4-hydrogen-high'),
        ('gemini-3.7-flash-medium', 'gemini-4-hydrogen-medium'),
        ('gemini-3.7-flash-low', 'gemini-4-hydrogen-low'),
        ('gemini-3.6-flash', 'gemini-4-hydrogen-high'),
        ('gemini-3.6-flash-high', 'gemini-4-hydrogen-high'),
        ('gemini-3.6-flash-medium', 'gemini-4-hydrogen-medium'),
        ('gemini-3.6-flash-low', 'gemini-4-hydrogen-low'),
        ('gemini-3.5-flash', 'gemini-4-hydrogen-high'),
        ('gemini-3.5-flash-high', 'gemini-4-hydrogen-high'),
        ('gemini-3.5-flash-medium', 'gemini-4-hydrogen-medium'),
        ('gemini-3.5-flash-low', 'gemini-4-hydrogen-low'),
        ('gemini-3.5-pro', 'gemini-4-carbon-high'),
        ('gemini-3.1-pro', 'gemini-4-carbon-high'),
        ('gemini-3.1-pro-high', 'gemini-4-carbon-high'),
        ('gemini-3.1-pro-preview', 'gemini-4-carbon-high'),
        ('gemini-3.1-pro-low', 'gemini-4-carbon-low'),
        ('gpt-oss-120b-medium', 'gemini-4-hydrogen-medium'),
        ('claude-sonnet-4-6', 'claude-sonnet-5-5-high'),
        ('claude-opus-4-6-thinking', 'claude-opus-5-5-high'),
        ('argon-latest', 'gemini-carbon-latest'),
        ('gemini-argon-latest', 'gemini-carbon-latest'),
        ('gemini-argon-medium-latest', 'gemini-carbon-medium-latest'),
        ('gemini-argon-low-latest', 'gemini-carbon-low-latest'),
        ('gemini-flash-latest', 'gemini-hydrogen-latest'),
        ('gemini-flash-medium-latest', 'gemini-hydrogen-medium-latest'),
        ('gemini-flash-low-latest', 'gemini-hydrogen-low-latest'),
        ('gemini-pro-latest', 'gemini-carbon-latest'),
        ('gemini-pro-low-latest', 'gemini-carbon-low-latest');

    -- ─── Tasks ───────────────────────────────────────────────────────────────
    UPDATE tasks t SET claude_model = r.new
      FROM model_renames_005 r
     WHERE t.agent_vendor = 'google' AND t.claude_model = r.old
       AND COALESCE(t.status, 'pending') NOT IN ('done', 'failed', 'cancelled', 'retired');
    -- A backup without its own vendor runs on the task's vendor.
    UPDATE tasks t SET backup_model = r.new
      FROM model_renames_005 r
     WHERE COALESCE(NULLIF(t.backup_vendor, ''), t.agent_vendor) = 'google'
       AND t.backup_model = r.old
       AND COALESCE(t.status, 'pending') NOT IN ('done', 'failed', 'cancelled', 'retired');

    -- ─── Templates, repo defaults, A2A peers ─────────────────────────────────
    UPDATE task_templates t SET claude_model = r.new
      FROM model_renames_005 r
     WHERE t.agent_vendor = 'google' AND t.claude_model = r.old;
    UPDATE task_templates t SET backup_model = r.new
      FROM model_renames_005 r
     WHERE COALESCE(NULLIF(t.backup_vendor, ''), t.agent_vendor) = 'google'
       AND t.backup_model = r.old;
    UPDATE repos t SET claude_model = r.new
      FROM model_renames_005 r
     WHERE t.claude_model = r.old AND r.old LIKE 'gemini-%';
    UPDATE a2a_peers t SET default_model = r.new
      FROM model_renames_005 r
     WHERE t.default_agent_vendor = 'google' AND t.default_model = r.old;

    -- ─── System LLM (subscription mode, the default, runs through agy) ───────
    UPDATE settings s SET value = to_jsonb(r.new)
      FROM model_renames_005 r
     WHERE s.key = 'system_llm_model' AND s.value #>> '{}' = r.old
       AND EXISTS (SELECT 1 FROM settings v
                    WHERE v.key = 'system_llm_vendor' AND v.value #>> '{}' = 'google')
       AND NOT EXISTS (SELECT 1 FROM settings m
                        WHERE m.key = 'system_llm_mode' AND m.value #>> '{}' = 'api');
END
$renames$;
