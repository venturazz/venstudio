-- Muse tasks the owner creates in the portal, and Muse picking a task up again when Hermes answers late.
--
-- Only additions and one widened check. Existing tasks, keys and asks keep their meaning.
--
-- Why. Until now a Muse task could only be created by an agent key (Hermes). The owner could watch nothing and ask for
-- nothing in the portal. A task the owner creates is the same muse_tasks row, made by the same server function; it
-- records who made it in created_by_user instead of agent_key_id (agent_key_id was already nullable, 0028), so a
-- non-staff agent key never sees it (it matches no key) while staff keys and the portal do.
--
-- (a) muse_tasks.created_by_user: the user who created the task, null for a task an agent key created.
-- (b) One owner task per (user, request_id), like (agent_key_id, request_id) for keys, so a retried form submit gets
--     the same task back. A partial unique index: tasks of agent keys have no user and stay under their own rule.
-- (c) hermes_asks.continued_at: the moment the portal started the follow-up attempt for an ask that Hermes answered
--     after the Muse job had ended. It is the once-only mark: an ask with continued_at set never starts another attempt.
-- (d) muse_task_events.kind gets 'task.hermes_continued', the event that records that follow-up (or why it could not
--     start). Postgres named the inline check of 0028 muse_task_events_kind_check; 0032 widened it.

ALTER TABLE muse_tasks ADD COLUMN created_by_user uuid REFERENCES users(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX muse_tasks_owner_request_idx ON muse_tasks(created_by_user, request_id) WHERE created_by_user IS NOT NULL;
CREATE INDEX muse_tasks_created_idx ON muse_tasks(created_at DESC);

ALTER TABLE hermes_asks ADD COLUMN continued_at timestamptz;

ALTER TABLE muse_task_events DROP CONSTRAINT IF EXISTS muse_task_events_kind_check;
ALTER TABLE muse_task_events ADD CONSTRAINT muse_task_events_kind_check
  CHECK (kind IN ('task.created', 'task.claimed', 'task.progress', 'task.needs_input', 'task.blocked',
                  'task.artifact.created', 'task.verifying', 'task.done', 'task.failed', 'task.timed_out',
                  'task.cancel_requested', 'task.cancelled', 'task.superseded', 'task.replied',
                  'task.hermes_asked', 'task.hermes_answered', 'task.hermes_continued'));
