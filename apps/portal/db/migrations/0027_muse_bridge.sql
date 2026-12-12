-- Muse studio bridge (docs/muse-bridge.md): a token that belongs to one agent-task job.
--
-- The portal makes it when a worker that has the bridge (0.22.0+) claims an agent-task, hands it over once in the claim
-- response, and keeps only its SHA-256. The token works while the job is running and before bridge_expires_at; the
-- bridge routes check both. A re-claim makes a new token and overwrites the hash, so an old one stops working.
-- Nothing else reads these columns. No index on the hash: lookups come from a job's own bridge calls, a few per minute,
-- but a unique one keeps a collision impossible rather than unlikely.

ALTER TABLE jobs
  ADD COLUMN bridge_token_hash text,
  ADD COLUMN bridge_expires_at timestamptz,
  ADD COLUMN bridge_calls      integer NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX jobs_bridge_token_idx ON jobs(bridge_token_hash) WHERE bridge_token_hash IS NOT NULL;
