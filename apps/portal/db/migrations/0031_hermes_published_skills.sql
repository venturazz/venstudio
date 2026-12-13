-- Hermes publishes its own skills to the studio skill gateway (docs/hermes-skills.md, docs/agent-mcp.md skills_publish).
--
-- Only additions: one column with a default and one new table. No existing row changes meaning.
--
-- Why. Muse reads skill CONTENT only from the vendored studio library (styles/, lock.json). Hermes's own skills live on
-- the Hermes VPS (/opt/data/skills/<id>/) and the Hermes API has no content endpoint, so the gateway could only show
-- their names. With this table Hermes uploads them with the skills_publish MCP tool and the gateway serves three sources
-- in order: Hermes-published (content, every version with its changelog), the studio library, the Hermes list (names).
--
-- (a) agent_keys.can_publish_skills: the permission, default false. It is one extra right, NOT the staff tier. The
--     Hermes key is 'generate' (docs/agent-mcp.md); raising it to staff would let it see and steer every run, and
--     publishing skills needs none of that. A staff key may also publish. Generate never implies it: the owner turns it
--     on per key in Settings > Agent keys (audit 'agent_key.publish_skills').
-- (b) hermes_published_skills: one immutable row per (skill_id, version). files holds [{ path, sha256, bytes, text }],
--     text files only. A skill is capped at 50 files and 512 KB of text (studio/hermes-skills-gateway.ts PUBLISH_LIMITS),
--     so keeping it in the row is fine and keeps a version and its digest in one place. sha256 is the portal's digest
--     over the sorted "path\0sha256\n" lines, computed here, never taken from Hermes. Publishing the same version again
--     with the same digest is a replay; with another digest it is refused (409). The audit row records ids, the version
--     and the digest, never the text.
-- (c) Pins: hermes_skill_calls.source (0029) is plain text with no CHECK, so the new pin source 'hermes-published' needs
--     no change there. muse_threads.refs (0028) is jsonb and carries the source in each pinned skill.

ALTER TABLE agent_keys ADD COLUMN can_publish_skills boolean NOT NULL DEFAULT false;

CREATE TABLE hermes_published_skills (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  skill_id     text NOT NULL,
  version      text NOT NULL,
  sha256       text NOT NULL,
  description  text NOT NULL DEFAULT '',
  changelog    text NOT NULL DEFAULT '',
  files        jsonb NOT NULL,
  bytes        integer NOT NULL,
  published_by uuid REFERENCES agent_keys(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (skill_id, version)
);

CREATE INDEX hermes_published_skills_skill_idx ON hermes_published_skills(skill_id, created_at DESC);
CREATE INDEX hermes_published_skills_key_idx ON hermes_published_skills(published_by, created_at DESC);
