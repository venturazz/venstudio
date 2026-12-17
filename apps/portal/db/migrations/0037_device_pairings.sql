-- Device approval (0.42.0): pairing a worker without a secret passing through a chat.
--
-- The enrollment code flow assumes someone can type a 60-bit secret into the machine being paired. On a Muse VM the
-- agent has a terminal but the owner does not, and anything pasted into the chat is in the transcript forever. So the
-- machine asks the portal for a pairing instead: it keeps a high-entropy device code to itself (never printed, never in
-- argv), prints a short user code, and the owner approves that code in the portal with their own signed-in session.
-- Nothing secret travels through chat, the link only opens the approval page, and fetching that page approves nothing.

CREATE TABLE device_pairings (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- sha256 of the device code the machine keeps. The code itself is never stored, so a database read cannot pair.
  device_code_hash  text NOT NULL UNIQUE,
  -- The short code the owner reads off the machine and types (or follows) in the portal: WDJB-MJHT.
  user_code         text NOT NULL UNIQUE,
  name              text NOT NULL,
  host              text NOT NULL DEFAULT 'muse' CHECK (host IN ('muse', 'vps', 'local')),
  version           text NOT NULL DEFAULT '',
  -- Where the request came from, shown to the owner before they approve: a pairing nobody started is worth seeing.
  ip                text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL,
  approved_at       timestamptz,
  approved_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  denied_at         timestamptz,
  -- Set when the worker collected its token: a device code works exactly once, whatever happens after.
  claimed_at        timestamptz,
  worker_id         uuid REFERENCES workers(id) ON DELETE SET NULL
);

CREATE INDEX device_pairings_expires_idx ON device_pairings(expires_at);
CREATE INDEX device_pairings_open_idx ON device_pairings(created_at DESC) WHERE claimed_at IS NULL AND denied_at IS NULL;