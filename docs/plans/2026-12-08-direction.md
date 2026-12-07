# Direction (8 December 2026)

One page, so the project stops spreading. It replaces `new_implementationplan.md`. That plan was written without PR #55,
and its route makes Hermes the director of every video.

## The roles

- **Portal**: the control centre. Runs, queue, checks, the owner's decisions.
- **Muse**: the worker that makes videos. It uses **Muse produces the video** (PR #55): one task from BRIEF.md to the
  page, with the skill library, the measuring tools (PR #54) and its own memory per channel and style (this PR). Many
  workers run in parallel.
- **Hermes**: the teacher, off the production path. It writes what it knows into `venstudio-styles`: curated skills,
  worked examples, and QC probes with thresholds. It does this when the owner flags a bad video or a new style starts,
  never once per video. Every worker gets it through the signed skills bundle.

## Review

New Video asks one question: *What do you review?*

- **Every step**: the old behaviour.
- **Final video only**: the default for Muse produce.
- **Nothing**: fully automatic.

Steps that pass their checks go on by themselves. A failed check is revised automatically first. A review mode never
publishes; upload is not built.

## Parked (do not build until the above has proven itself)

- `apps/portal/lib/studio/agent-run.ts` (PR #56): unused. It repeats PR #55 with the old per-stage prompts.
- Hermes `/v1/runs` as the director of every run.
- An MCP surface, and MuseLink or ACS: the worker already reaches the portal over HTTPS.

## Next

1. The owner runs produce videos in **Final video only** mode and notes which ones are bad.
2. Hermes writes a QC probe format and the first probes into `venstudio-styles`. Kiro wires the worker to run them.
3. Once 10 to 20 videos in a row are fine, switch those channels to **Nothing**.
