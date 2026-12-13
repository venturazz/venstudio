-- Muse -> Hermes skill library gateway (docs/hermes-skill-muse-facade.md, Phase 3).
--
-- Only additions: two new tables and a sequence. No existing table changes.
--
-- (a) hermes_skill_calls: one row per skill tool call a Muse task makes through the worker bridge. It is the record
--     behind the rate limits (per job, per worker and hour) and behind "which skill versions did this task read": a
--     get-skill answer from the library stores the version and sha256 it pinned. No skill content and no report text
--     is stored here.
-- (b) hermes_skill_issues: what Muse reports about a skill ("SI-0001"). A report is a stored note in VenStudio. Muse
--     never writes to Hermes; the owner reads the list on the Styles page and Hermes reads it with muse_skill_issues.
--     The same job reporting the same problem on the same skill twice gives one row (the unique index on md5(summary)).

CREATE TABLE hermes_skill_calls (
  id            bigserial PRIMARY KEY,
  job_id        uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  worker_id     uuid REFERENCES workers(id) ON DELETE SET NULL,
  tool          text NOT NULL,
  skill_id      text,
  skill_version text,
  sha256        text,
  source        text,
  query         text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX hermes_skill_calls_job_idx ON hermes_skill_calls(job_id);
CREATE INDEX hermes_skill_calls_worker_idx ON hermes_skill_calls(worker_id, created_at DESC);

CREATE SEQUENCE hermes_skill_issue_code_seq;

CREATE FUNCTION next_skill_issue_code() RETURNS text AS $$
  SELECT 'SI-' || CASE WHEN n < 10000 THEN lpad(n::text, 4, '0') ELSE n::text END
  FROM (SELECT nextval('hermes_skill_issue_code_seq') AS n) s
$$ LANGUAGE sql VOLATILE;

CREATE TABLE hermes_skill_issues (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code            text NOT NULL UNIQUE DEFAULT next_skill_issue_code(),
  job_id          uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  worker_id       uuid REFERENCES workers(id) ON DELETE SET NULL,
  task_code       text,
  run_id          uuid REFERENCES pipeline_runs(id) ON DELETE SET NULL,
  skill_id        text NOT NULL,
  skill_version   text,
  skill_sha256    text,
  source          text,
  kind            text NOT NULL CHECK (kind IN ('broken', 'does-not-fit', 'fixed-motif', 'unclear', 'other')),
  summary         text NOT NULL,
  detail          text NOT NULL DEFAULT '',
  proposed_change text NOT NULL DEFAULT '',
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved', 'dismissed')),
  status_note     text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX hermes_skill_issues_status_idx ON hermes_skill_issues(status, created_at DESC);
CREATE UNIQUE INDEX hermes_skill_issues_dedupe_idx ON hermes_skill_issues(job_id, skill_id, kind, md5(summary));
