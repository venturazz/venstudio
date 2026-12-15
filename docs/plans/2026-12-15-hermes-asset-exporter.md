# Hermes asset exporter and staging

Status: implemented in `scripts/hermes-asset-export.mjs`. Builds on the asset registry (PR #73) and signed large-asset distribution (PR #74).

## Flow

1. `scan SKILLS_ROOT` — read-only. Lists every directory a Hermes SKILL.md names and classifies it:
   `candidate`, `denied` (cache, venv, plugins, docs, home, scratch, deliverables), `no-assets`, `over-limit`.
2. `export SKILLS_ROOT SKILL_ID ROOT` — the root must be named by that skill's SKILL.md, not denied, not behind a symlink,
   and within limits (128 MB per file, 512 MB and 4000 files per candidate). Writes content-addressed blobs to
   `ARTIFACT_DIR/large-assets/staging/blobs/` and `staging/candidates/<skill>/<sha256>.json` with status `review-required`.
   Generated folders inside a kit (`out`, `frames`, `renders`, `cache`, ...) are skipped. Re-export of an unchanged root is a no-op.
3. `promote CANDIDATE REVIEW_JSON WORKER` — operator approval. The review must carry `reviewed: true`,
   `redistributable: true`, the candidate's `sha256`, a `kit` id and a semver `version`; `include` may narrow the files.
   Every staged blob is re-hashed before any copy, so a refused review leaves `blobs/` and `approved/` untouched.
   Output is the same `approved/<worker>.json` the portal already signs for workers.

## Not in scope

No upload to the portal, no automatic approval or worker assignment, no remote fetch, no skill-text export
(that stays with `hermes-candidates.mjs`). None of the scanned Hermes roots ship a LICENSE file, so
`redistributable` is a human decision per candidate.
