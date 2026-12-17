-- What keeps this worker's agent awake (worker 0.40.0+), reported on every claim: the mode it runs in, what starts it
-- (a systemd unit, a crontab line, or nothing it can see), whether a wake command is pinned, and what that command last
-- did. NULL for a worker that does not send it, so the page says "not reported" rather than guessing "no scheduler".
ALTER TABLE workers ADD COLUMN IF NOT EXISTS runtime_status jsonb;