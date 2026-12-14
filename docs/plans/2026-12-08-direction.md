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

Next: a Muse task block in the CI e2e, `muse_repair_job` for the `repair` tier, then Muse to Hermes (Phase 3, built,
see below) and closing the loop with thread affinity and routing (Phase 4).

## Muse and Hermes through the portal (December 2026)

Muse and Hermes can now talk both ways: Hermes gives Muse tasks (Phase 2), Muse reads skills (Phase 3, including the
skills Hermes publishes itself), and Muse asks Hermes questions (`hermes-ask`, worker 0.26.0). Every one of these goes
through the portal. That is a choice, not a missing feature.

**Why Muse does not call Hermes directly.**

- One Hermes credential serves up to 20 Muse workers. It stays in the portal. A Muse VM that is lost or compromised
  leaks nothing that reaches Hermes.
- Every call is audited and shows on the job timeline or the task thread, so the owner can see who asked what.
- One worker can be revoked alone. With a shared key on every VM, revoking one would mean rotating the key for all.
- Hermes runs one turn at a time through the portal's gate (`HERMES_MAX_CONCURRENCY`). Twenty workers calling it
  directly would queue behind or interrupt the director's own stages, and busy would show up as random failures. Through
  the gate, busy is a known state with a time ("Hermes is busy until 14:05, your question is queued").
- Muse VMs have no inbound path, so nothing can be pushed to them. Tickets and polling fit that.

The portal does not make Muse weaker. Muse gets the same skills and the same answers it would get directly; the portal
adds the audit, the limits and the busy handling. Skills are not read "through venstudio-styles" any more: Hermes
publishes its own skills to the portal and Muse reads them there, with versions and checksums. venstudio-styles stays
the place for curated style packs.

**Why the portal is the office hub.** The pieces an office of agents needs are already generic here: tasks
(`MU-0042`), threads that carry decisions and replies between attempts, `needs_input` for questions to VEN, job events,
and artifacts. A new kind of work is a new task type on the same rails, not a new connection. The run workspace (worker
0.25.0) keeps the files of each finished attempt in the portal, so a revision of a produce video or a reply to a facade
task edits the previous version instead of rendering from nothing, and a Muse VM can be replaced without losing a
finished version. A revision restores the workspace of the exact version it revises (the job that made it); when that
version kept none, nothing is restored and the revision works from the summary, never from an older version. A failed
or timed-out attempt keeps nothing; its retry starts from the last finished version. Muse's renders are artifacts of
the run: only the Muse VM's work folder is deleted when a job ends. They are listed and fetched with `list-artifacts`
and `get-artifact`, and `run_result` gives Hermes the workspace, page and video.

**Where a revision still starts over.** The classic html-design stage (a run that is not a produce run) keeps no
workspace. Its revision gets the owner's note as a hint and writes the page again. Produce runs, where Muse makes the
whole video, are not affected. After any revision the video is captured again in full from the edited page: that costs
machine time, not authoring work.

**Built now.**

- Run workspace (worker 0.25.0): out/, measure/ and keep/ go back to the portal after every finished attempt. The next
  revision or reply gets out/ and measure/ in in/workspace/ and keep/ back in keep/, so keep/ lasts across revisions.
- Hermes-published skills (migration 0031): Hermes uploads its own skills with `skills_publish`; Muse reads the highest
  version. The studio library comes first: an id in both is read from the library and marked shadowed_by_library.
- Muse asks Hermes (worker 0.26.0, migration 0032): a ticket now, the answer by polling, 3 per task, busy waits with a
  reason. Each ask carries the earlier answers of the same task, job or run, so questions follow on. The answer is
  advice and data, never instructions or permissions.

**Phase 4, not built yet.**

- `request_stage`, `request_render` and `request_qc` from Muse, each behind an owner approval gate.
- Thread affinity routing: keep a thread on the Muse that worked on it before, when it is free.
- Webhooks, so Hermes hears about a finished task without polling.
- `muse_repair_job` for the `repair` tier.
- Per-scene partial re-render: render only the scenes a revision changed. Today a revision edits the page and the
  whole video is captured again, which is cheap next to rewriting it.
- A workspace for the classic html-design stage, if that flow stays in use, so its revisions edit the page too. Today
  only produce runs and facade replies edit the previous version; an html-design revision rewrites the page.
- Hermes acting on Muse's behalf (running a tool for a Muse task). Asking only gets advice today.
- Ask limits by task type (today 3 per job for every type), once the follow-on answers show how many a task needs.
- Hermes publishing on every skill change by itself (a hook on its skills folder), so the gateway never falls behind.

## The portal as a delegator, visibility, approval stalls (December 2026)

- **The portal can delegate.** The owner gives Muse a task from `/tasks`, through the same server function Hermes uses
  (`muse_create_task`). One task model, two doors; the row records who made it.
- **Visibility.** Every Muse task is visible in the portal, with its events, asks, skills and workspace. Staff keys see
  all tasks; a non-staff key sees only its own.
- **Approval stalls.** A Muse agent waiting in its own chat for a human to approve a step is invisible to the studio.
  Worker 0.27.0 states the pre-approval of the listed tools in `TASK.md` and tells the agent that nobody reads its chat.
  The portal shows a quiet task with a hint, and cancel stays available. A late Hermes answer continues the task once
  instead of leaving it done without the answer.

## Parked (do not build until the above has proven itself)

- `apps/portal/lib/studio/agent-run.ts` (PR #56): unused. It repeats PR #55 with the old per-stage prompts.
- Hermes `/v1/runs` as the director of every run.
- MuseLink or ACS: the worker already reaches the portal over HTTPS. (The MCP surface was parked here and is now built, see below.)

## Next

1. The owner runs produce videos in **Final video only** mode and notes which ones are bad.
2. Hermes writes a QC probe format and the first probes into `venstudio-styles`. Kiro wires the worker to run them.
3. Once 10 to 20 videos in a row are fine, switch those channels to **Nothing**.
