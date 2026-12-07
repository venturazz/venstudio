-- What the Muse agent remembers between videos, per channel and style (produce.ts).
--
-- Hermes is good partly because it keeps a small memory file across sessions. A Muse task started in an empty folder
-- every time, so each video repeated the last one's mistakes. One row per (channel, style): the agent's own notes,
-- rewritten by it at the end of every produced video and capped at 2200 characters so it has to keep what matters, and
-- the owner's latest notes on its videos, which the agent reads next time.

CREATE TABLE muse_memory (
  channel_id   uuid NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  style_id     text NOT NULL,
  notes        text NOT NULL DEFAULT '' CHECK (char_length(notes) <= 2200),
  owner_notes  text NOT NULL DEFAULT '' CHECK (char_length(owner_notes) <= 2000),
  run_id       uuid REFERENCES pipeline_runs(id) ON DELETE SET NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (channel_id, style_id)
);
