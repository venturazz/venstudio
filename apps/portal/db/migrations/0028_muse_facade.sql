-- Muse facade (docs/agent-mcp.md): an agent key (Hermes) gives Muse thinking work as tasks ("MU-0042").
--
-- Only additions and one widened check. Existing keys keep their tier and their meaning.
--
-- (a) Two new tiers between generate and staff: review (may ask Muse to review a run) and repair (reserved for
--     muse_repair_job, which is not built yet). The order lives in lib/studio/agent-keys.ts; this check only keeps
--     junk out of the column. Postgres named the inline check of 0026 agent_keys_tier_check.
-- (b) A short task code a person can say aloud, drawn from its own sequence like next_run_code() in 0026.
-- (c) muse_threads: the plain data a task's attempts share (objective, summary, decisions, open questions, refs).
--     A thread is data, not a session, so any worker can pick it up again. context_hash and context_version say
--     whether the context files Muse got last time have changed.
-- (d) muse_tasks: one task per (agent key, request_id), so a retried call gets the same task back. Each attempt is
--     one agent-task job; current_job_id points at the latest. status is the facade status as last observed.
-- (e) muse_task_events: what the portal observed about a task, in order. Recorded when observed (on a read or when
--     the job finishes), not at the exact moment it happened.

ALTER TABLE agent_keys DROP CONSTRAINT IF EXISTS agent_keys_tier_check;
ALTER TABLE agent_keys ADD CONSTRAINT agent_keys_tier_check CHECK (tier IN ('read', 'generate', 'review', 'repair', 'staff'));

CREATE SEQUENCE muse_task_code_seq;

CREATE FUNCTION next_muse_task_code() RETURNS text AS $$
  SELECT 'MU-' || CASE WHEN n < 10000 THEN lpad(n::text, 4, '0') ELSE n::text END
  FROM (SELECT nextval('muse_task_code_seq') AS n) s
$$ LANGUAGE sql VOLATILE;

CREATE TABLE muse_threads (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_key_id    uuid REFERENCES agent_keys(id) ON DELETE SET NULL,
  objective       text NOT NULL,
  summary         text NOT NULL DEFAULT '',
  decisions       jsonb NOT NULL DEFAULT '[]',
  open_questions  jsonb NOT NULL DEFAULT '[]',
  refs            jsonb NOT NULL DEFAULT '[]',
  permissions     jsonb NOT NULL DEFAULT '{}',
  context_version integer NOT NULL DEFAULT 0,
  context_hash    text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX muse_threads_key_idx ON muse_threads(agent_key_id, created_at DESC);

CREATE TABLE muse_tasks (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code             text NOT NULL UNIQUE DEFAULT next_muse_task_code(),
  agent_key_id     uuid REFERENCES agent_keys(id) ON DELETE SET NULL,
  request_id       text NOT NULL,
  request_hash     text NOT NULL,
  type             text NOT NULL CHECK (type IN ('research', 'review', 'proposal', 'general')),
  objective        text NOT NULL,
  request          jsonb NOT NULL,
  run_id           uuid REFERENCES pipeline_runs(id) ON DELETE SET NULL,
  thread_id        uuid NOT NULL REFERENCES muse_threads(id) ON DELETE CASCADE,
  status           text NOT NULL DEFAULT 'queued'
                   CHECK (status IN ('queued', 'claimed', 'working', 'verifying', 'done', 'needs_input', 'blocked',
                                     'failed', 'timed_out', 'cancel_requested', 'cancelled', 'superseded')),
  current_job_id   uuid REFERENCES jobs(id) ON DELETE SET NULL,
  attempt          integer NOT NULL DEFAULT 1,
  result           jsonb,
  questions        jsonb,
  error            text,
  cancel_requested boolean NOT NULL DEFAULT false,
  deadline_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (agent_key_id, request_id)
);

CREATE INDEX muse_tasks_key_idx ON muse_tasks(agent_key_id, created_at DESC);
CREATE INDEX muse_tasks_job_idx ON muse_tasks(current_job_id);
CREATE INDEX muse_tasks_thread_idx ON muse_tasks(thread_id, created_at);

CREATE TABLE muse_task_events (
  id         bigserial PRIMARY KEY,
  task_id    uuid NOT NULL REFERENCES muse_tasks(id) ON DELETE CASCADE,
  kind       text NOT NULL
             CHECK (kind IN ('task.created', 'task.claimed', 'task.progress', 'task.needs_input', 'task.blocked',
                             'task.artifact.created', 'task.verifying', 'task.done', 'task.failed', 'task.timed_out',
                             'task.cancel_requested', 'task.cancelled', 'task.superseded', 'task.replied')),
  job_id     uuid,
  detail     jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX muse_task_events_task_idx ON muse_task_events(task_id, id);
