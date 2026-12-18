-- A job that only one worker may claim, and the owner's way out of it.
--
-- Two jobs are locked by nature, and both were claimable by any worker before this:
--   * the inbox test (payload ? 'museTest'): a test another worker answers proves nothing about the worker being tested;
--   * a channel's job that inherited the channel's home worker: that agent is the channel's, the work is its.
--     An explicit pin (the machine that drew the approved stills) is a routing preference, not the channel's agent,
--     and keeps its urgent failover.
-- A locked job is never bypassed by priority, by the home-worker grace window, or by an incompatible home: the owner
-- releases it explicitly (takeover_at) and another worker may then claim it.
ALTER TABLE jobs ADD COLUMN worker_locked boolean NOT NULL DEFAULT false;
ALTER TABLE jobs ADD COLUMN takeover_at timestamptz;
ALTER TABLE jobs ADD COLUMN takeover_by text;

-- Rows that exist now: a test belongs to the worker it was sent to, a queued channel job to its home worker.
UPDATE jobs SET worker_locked = true WHERE payload ? 'museTest' AND preferred_worker_id IS NOT NULL;
UPDATE jobs j SET worker_locked = true
  FROM channels c
  WHERE j.status = 'queued' AND j.channel_id = c.id AND c.home_worker_id IS NOT NULL
    AND j.preferred_worker_id = c.home_worker_id;