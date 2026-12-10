-- Agent API keys: an outside agent (an MCP client) acts on the studio with a key the owner made, at a tier.
--
-- Only the SHA-256 of the secret is stored. The secret is high entropy and random, so a fast hash is enough, and the
-- owner sees it once at creation. `prefix` is the first characters of the secret, kept so a list can say which key is
-- which without being able to rebuild it. Tiers are ordered read < generate < staff and checked in
-- lib/studio/agent-keys.ts; the check here only keeps junk out of the column.

CREATE TABLE agent_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL,
  tier         text NOT NULL CHECK (tier IN ('read', 'generate', 'staff')),
  key_hash     text NOT NULL UNIQUE,
  prefix       text NOT NULL,
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);

-- A short number a person can say aloud ("VS-0042"). Drawn from a sequence by the database so two runs can never
-- share one, however they were started. Past 9999 it simply grows a digit.
CREATE SEQUENCE pipeline_run_code_seq;

CREATE FUNCTION next_run_code() RETURNS text AS $$
  SELECT 'VS-' || CASE WHEN n < 10000 THEN lpad(n::text, 4, '0') ELSE n::text END
  FROM (SELECT nextval('pipeline_run_code_seq') AS n) s
$$ LANGUAGE sql VOLATILE;

-- Adding a column with a volatile default numbers the existing runs too (in no promised order), so every run has one.
ALTER TABLE pipeline_runs
  ADD COLUMN code            text NOT NULL DEFAULT next_run_code(),
  ADD COLUMN agent_key_id    uuid REFERENCES agent_keys(id) ON DELETE SET NULL,
  ADD COLUMN idempotency_key text;

CREATE UNIQUE INDEX pipeline_runs_code_idx ON pipeline_runs(code);

-- A retried tool call with the same key gets the first run back instead of a second video.
CREATE UNIQUE INDEX pipeline_runs_agent_idem_idx ON pipeline_runs(agent_key_id, idempotency_key)
  WHERE agent_key_id IS NOT NULL AND idempotency_key IS NOT NULL;
