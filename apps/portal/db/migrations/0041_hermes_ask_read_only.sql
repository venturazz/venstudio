-- Read-only questions to Hermes from the connector, outside a running task (docs/muse-connector.md, "What works outside
-- a task").
--
-- Only additions and one relaxed constraint. Every existing row is a task ask and keeps its meaning.
--
-- Why. hermes_ask through the connector used to need a running task of the worker, so the owner could not ask "what was
-- the last progress?" from the chat without making a dummy task. A read-only ask has no job, so hermes_asks.job_id must
-- be allowed to be empty for it. Everything that reads asks by job (the facade thread, auto-continue, the job
-- timeline) matches on job_id or facade_task_id, so a row with neither is never seen by them.
--
-- (a) job_id may be null, but only for a read-only ask (the check below), so a task ask can never lose its job.
-- (b) mode: 'task' (the existing path) or 'read_only' (connector, no task in scope).
-- (c) connector_key_id: the key that asked, for the per-key limit and the audit trail. The key row may be deleted with
--     its worker; the ask then keeps its text and loses the pointer.

ALTER TABLE hermes_asks ALTER COLUMN job_id DROP NOT NULL;
ALTER TABLE hermes_asks ADD COLUMN mode text NOT NULL DEFAULT 'task' CHECK (mode IN ('task', 'read_only'));
ALTER TABLE hermes_asks ADD COLUMN connector_key_id uuid REFERENCES worker_connector_keys(id) ON DELETE SET NULL;
ALTER TABLE hermes_asks ADD CONSTRAINT hermes_asks_job_by_mode CHECK (mode = 'read_only' OR job_id IS NOT NULL);

CREATE INDEX hermes_asks_read_only_key_idx ON hermes_asks(connector_key_id, created_at DESC) WHERE mode = 'read_only';
CREATE INDEX hermes_asks_read_only_worker_idx ON hermes_asks(worker_id, created_at DESC) WHERE mode = 'read_only';
