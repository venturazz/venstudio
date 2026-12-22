-- A read-only ask that Hermes did not answer within the wait (60 s) is closed as timed_out, so it can never answer
-- later and silently (docs/muse-connector.md, "What works outside a task"). Only the allowed statuses grow; every
-- existing row keeps its status. The check was created unnamed in 0032, so it has the default name.

ALTER TABLE hermes_asks DROP CONSTRAINT IF EXISTS hermes_asks_status_check;
ALTER TABLE hermes_asks ADD CONSTRAINT hermes_asks_status_check CHECK (status IN ('queued', 'asking', 'answered', 'failed', 'timed_out'));
