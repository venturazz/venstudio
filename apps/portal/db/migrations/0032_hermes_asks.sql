-- Muse asks Hermes through the portal (worker 0.26.0, docs/muse-bridge.md "Asking Hermes").
--
-- Only additions and one widened check. No existing row changes meaning.
--
-- Why. A Muse task may ask Hermes a question while it works (tools/venstudio hermes-ask). Muse never calls Hermes
-- itself: the one Hermes credential stays in the portal, Hermes runs one turn at a time through the portal's gate, and
-- Muse VMs have no inbound path. So the question is stored here as a ticket, the portal asks Hermes in the background,
-- and the task polls for the answer (tools/venstudio hermes-answer). A busy Hermes leaves the ticket queued with
-- busy_until, so the poll can say when it tries again; nothing fails silently.
--
-- (a) hermes_asks: one row per question. ticket is the short code the task uses ("HA-" and 8 base32 letters). The
--     question is at most 4000 characters, the context and the answer at most 16 KB each (lib/studio/hermes-ask.ts
--     HERMES_ASK_LIMITS). attempts counts the asks to Hermes; a busy answer puts the row back to queued.
-- (b) muse_task_events.kind gets 'task.hermes_asked' and 'task.hermes_answered', so a Muse facade task's thread shows
--     the ask and its outcome. Postgres named the inline check of 0028 muse_task_events_kind_check.

CREATE TABLE hermes_asks (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket         text NOT NULL UNIQUE,
  job_id         uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  worker_id      uuid REFERENCES workers(id) ON DELETE SET NULL,
  run_id         uuid,
  facade_task_id uuid REFERENCES muse_tasks(id) ON DELETE SET NULL,
  question       text NOT NULL,
  context        text NOT NULL DEFAULT '',
  status         text NOT NULL CHECK (status IN ('queued', 'asking', 'answered', 'failed')),
  answer         text,
  error          text,
  attempts       integer NOT NULL DEFAULT 0,
  busy_until     timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  started_at     timestamptz,
  answered_at    timestamptz
);

CREATE INDEX hermes_asks_job_idx ON hermes_asks(job_id);
CREATE INDEX hermes_asks_worker_idx ON hermes_asks(worker_id, created_at DESC);
CREATE INDEX hermes_asks_status_idx ON hermes_asks(status, created_at);

ALTER TABLE muse_task_events DROP CONSTRAINT IF EXISTS muse_task_events_kind_check;
ALTER TABLE muse_task_events ADD CONSTRAINT muse_task_events_kind_check
  CHECK (kind IN ('task.created', 'task.claimed', 'task.progress', 'task.needs_input', 'task.blocked',
                  'task.artifact.created', 'task.verifying', 'task.done', 'task.failed', 'task.timed_out',
                  'task.cancel_requested', 'task.cancelled', 'task.superseded', 'task.replied',
                  'task.hermes_asked', 'task.hermes_answered'));
