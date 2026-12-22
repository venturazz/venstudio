-- Per-worker keys for the native Muse connector (docs/muse-connector.md).
--
-- One key belongs to ONE worker and is never shared. Only the sha256 of the key is stored; the secret (vsw_...) is shown
-- once when the owner creates it. key_prefix is the first few characters, so the page can tell keys apart. No IP is
-- kept: the audit log records the worker id and the key id for each call, never the key.
CREATE TABLE worker_connector_keys (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  worker_id    uuid NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
  label        text NOT NULL DEFAULT 'Muse connector',
  key_prefix   text NOT NULL,
  key_hash     text NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at   timestamptz
);

CREATE INDEX worker_connector_keys_worker_idx ON worker_connector_keys(worker_id);

-- The connector counts its recent calls from audit_log by worker and time (server/muse-connector.ts recentCalls), which
-- the created_at index alone serves poorly on a busy portal.
CREATE INDEX audit_log_worker_created_idx ON audit_log(worker_id, created_at DESC);
