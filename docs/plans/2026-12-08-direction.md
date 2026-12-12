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

## Hermes guides through MCP, per video

Hermes now reaches the studio through an MCP server and a REST twin ([docs/agent-mcp.md](../agent-mcp.md)). It guides
**one video at a time**: once at the start, with `produce_video` and a `direction` (options and reasons, delivered to
Muse as DIRECTION.md), and optionally later with `steer_run` while the video waits for review. This replaces the idea
of Hermes teaching only through `venstudio-styles`; it does not replace it.

Production stays parallel on the Muse workers: Hermes starts runs, it does not render or wait on one. An agent key
(Settings > Agent keys) is the actor, with five tiers (read, generate, review, repair, staff), and there is no approve or publish tool,
so a person still decides what goes out. How Hermes should use it: [hermes-skill-venstudio-director.md](../hermes-skill-venstudio-director.md).

## Phase 2: Hermes to Muse facade

Shipped: Hermes can give Muse thinking work as tasks (`MU-0042`) through the same MCP door and agent keys: research, a
review of a run, a proposal or a question. Ten `muse_*` tools ([docs/agent-mcp.md](../agent-mcp.md#muse-tasks)),
two new tiers (`review`, and `repair` reserved), threads that carry decisions and VEN's replies between attempts, and
worker 0.23.0, which lets Muse ask VEN back with `out/QUESTIONS.json`. A task never changes a run. How Hermes should
use it: [hermes-skill-muse-facade.md](../hermes-skill-muse-facade.md).

Next: a Muse task block in the CI e2e, `muse_repair_job` for the `repair` tier, then Muse to Hermes (Phase 3) and
closing the loop with thread affinity and routing (Phase 4).

## Parked (do not build until the above has proven itself)

- `apps/portal/lib/studio/agent-run.ts` (PR #56): unused. It repeats PR #55 with the old per-stage prompts.
- Hermes `/v1/runs` as the director of every run.
- MuseLink or ACS: the worker already reaches the portal over HTTPS. (The MCP surface was parked here and is now built, see below.)

## Next

1. The owner runs produce videos in **Final video only** mode and notes which ones are bad.
2. Hermes writes a QC probe format and the first probes into `venstudio-styles`. Kiro wires the worker to run them.
3. Once 10 to 20 videos in a row are fine, switch those channels to **Nothing**.
