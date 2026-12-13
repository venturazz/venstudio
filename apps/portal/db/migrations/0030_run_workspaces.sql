-- Run workspace (docs/muse-bridge.md "Run workspace", worker 0.25.0).
--
-- Only additions: one new table. No existing table changes.
--
-- The Muse machine is disposable: the worker deletes a job's work folder when it ends, and every retry or reply is a
-- new job with a new inbox. So a revision used to start from nothing and redo the whole video. A 0.25.0 worker now
-- uploads what the agent made (page sources, result.json, stills, measurements and its keep/ folder) as the artifact
-- agent-workspace.json, and the portal hands the latest one back to the next revision of the same run or facade task.
--
-- run_workspaces: one row per uploaded workspace, keyed by run (pipeline_runs) and by facade task and thread
-- (muse_tasks, muse_threads), with the attempt it came from. A table and not an assets kind because assets.kind has a
-- CHECK list (rebuilt in 0020) and a workspace belongs to one attempt of one task, not to the owner's library. The
-- file itself stays an artifact (artifact_id), so it is deleted with its job. manifest is the file list the worker
-- reported ([{path, bytes, sha256, encoding}]); the file contents are never copied here.

CREATE TABLE run_workspaces (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artifact_id    uuid NOT NULL UNIQUE REFERENCES artifacts(id) ON DELETE CASCADE,
  job_id         uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  run_id         uuid REFERENCES pipeline_runs(id) ON DELETE CASCADE,
  facade_task_id uuid REFERENCES muse_tasks(id) ON DELETE CASCADE,
  thread_id      uuid REFERENCES muse_threads(id) ON DELETE CASCADE,
  stage          text NOT NULL,
  attempt        integer NOT NULL DEFAULT 1,
  sha256         text NOT NULL,
  bytes          bigint NOT NULL,
  files          integer NOT NULL,
  manifest       jsonb NOT NULL DEFAULT '[]',
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (run_id IS NOT NULL OR facade_task_id IS NOT NULL)
);

CREATE INDEX run_workspaces_run_idx ON run_workspaces(run_id, created_at DESC);
CREATE INDEX run_workspaces_task_idx ON run_workspaces(facade_task_id, created_at DESC);
CREATE INDEX run_workspaces_thread_idx ON run_workspaces(thread_id, created_at DESC);
