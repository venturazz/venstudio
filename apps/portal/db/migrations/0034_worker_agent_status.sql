-- Worker 0.32.0+: the Full Agent decision the worker made on its last start (the `agent-profile` file, an
-- `VENSTUDIO_AGENT_TASKS` environment override, and the effective state), so the portal can name why `agent-task` is
-- not advertised instead of listing it as missing. Null for older workers and for any worker that has not reported it.
ALTER TABLE workers ADD COLUMN IF NOT EXISTS agent_status jsonb;
