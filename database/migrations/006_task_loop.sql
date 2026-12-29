-- 006 — Task loop: MCP opt-in, per-task leases, models per phase
--
-- * repos.inherit_mcp — task runs start with an empty MCP server list; TRUE
--   lets this repo's agents load the host's servers again.
-- * repo_locks — one row per running task instead of one per repository. The
--   mode decides which tasks may run side by side (services/repo_lock.py).
--   Rows written before this migration are exclusive, as they were.
-- * task_runs.phase — names a side pass (planning, a subtask, verification)
--   so its cost is visible on its own row. NULL = a regular attempt.
--
-- Idempotent: safe to re-run on an existing database.

BEGIN;

ALTER TABLE repos
    ADD COLUMN IF NOT EXISTS inherit_mcp BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE repo_locks
    ADD COLUMN IF NOT EXISTS mode VARCHAR(16) NOT NULL DEFAULT 'exclusive',
    ADD COLUMN IF NOT EXISTS vendors TEXT[] NOT NULL DEFAULT '{}';

DO $lease_key$
BEGIN
    IF (SELECT array_length(conkey, 1) FROM pg_constraint
         WHERE conrelid = 'repo_locks'::regclass AND contype = 'p') IS DISTINCT FROM 2 THEN
        ALTER TABLE repo_locks DROP CONSTRAINT IF EXISTS repo_locks_pkey;
        ALTER TABLE repo_locks ADD PRIMARY KEY (repo_name, task_key);
    END IF;
END
$lease_key$;

ALTER TABLE task_runs
    ADD COLUMN IF NOT EXISTS phase VARCHAR(160);

COMMIT;
