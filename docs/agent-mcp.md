# Agent access: MCP and REST

An outside agent (Hermes) can start one video, follow it and steer it. It can also give Muse thinking work (research,
a review, a proposal, a question) as Muse tasks; see [Muse tasks](#muse-tasks). Two doors lead to the same tools:

- **MCP**: `POST /api/mcp`, JSON-RPC 2.0, stateless, JSON responses. Hermes' `mcp_servers` config uses this.
- **REST**: `POST /api/agent/tools/<name>` with the arguments as JSON, and `GET /api/agent/tools` for the list.

Both check the same key and call the same functions (`apps/portal/lib/studio/agent-mcp.ts` for the rules,
`apps/portal/lib/server/agent-tools.ts` for the database). Production is not changed: `produce_video` goes through
`startRun` with Muse producing the video, so the readiness checks, quality gates, Muse memory and review modes apply as
for a person who clicked New Video.

> The Muse side has its own door: a Muse agent calls VenStudio through a per-worker key (`vsw_...`) at
> `/api/connector/*`, see [muse-connector.md](muse-connector.md). That is separate from the agent keys (`vsk_...`)
> described here, which are for outside agents such as Hermes. Outside a running task the connector allows reading the
> worker's own data and read-only questions to Hermes; writes still need a running task.

## One still and cross-session results (worker 0.28.0+)

These generate-tier operations create dedicated tasks, never a production run. They do not grant render or filesystem access to a thinking task. Use a stable request_id and poll muse_task_wait on the returned child task_id. As with other tasks, reusing the request with different arguments is a conflict. A new capture requires a new request, not a reply.

* `muse_capture_still` takes `{"request_id":"plaza-01","pack":"blocky-story","scene":"plaza"}`. This first preset is two figures, 540×960 JPEG, frame 6 at 4 fps, signed pack 0.1.2. Only workers advertising `muse-still` qualify: the agent-task flag, ffmpeg, preview and WebGL pack must be ready. No arbitrary browser, URL, HTML, command or video. Use the optional `task_id` to link this capture to an existing task of the same key.
* To export a previous image, VEN authorizes the exact file and original task in the main Muse chat. On that task's worker, in the worker account, run `node "$VENSTUDIO_HOME/app/venstudio-worker.ts" approve-still --home "$VENSTUDIO_HOME" --task <original-task-uuid> --file <approved-local-image>`. This is a local action, not an instruction in a facade prompt. It stages a JPEG/PNG up to 8 MiB and prints its SHA-256. Delete the staged copy under `approved-stills/<uuid>/<digest>` to revoke future imports; this does not remove previously uploaded artifacts.
* `muse_attach_artifact` takes `{"request_id":"import-01","task_id":"MU-0018","sha256":"<64 lowercase hex characters>"}`. The worker that handled the source task must advertise `muse-attach`. A digest alone cannot authorize access to a file. Both operations accept `wait_s` up to 120 seconds.
* Fetch the child result's `artifacts[].url` with the same bearer key. Verify the SHA-256. `muse_task_status` and `muse_task_wait` on the parent expose up to 20 newest `linked_results` (child task_id, code, operation, status, artifacts, error). Parent status and original result stay intact; wait on the child for completion. There is no background scan of other chats or inference by timestamps.

Smoke: set VENSTUDIO_CHROMIUM_PATH and run `node scripts/still-smoke.mjs /path/to/output.jpg` from repo root. It removes the test pack before importing so a rerender cannot masquerade as a successful import.

## What an agent cannot do

There is no approve, publish or run cancel tool, and none is planned for the `generate` tier. A person approves and
publishes in the portal. The only decision an agent can make on a run is `steer_run`, a revision note on a video that
waits for review. HTML-design runs stay research only, as before. Nothing is published to YouTube.

`skills_publish` publishes skill text to the studio skill gateway, not a video: it is the only tool with "publish" in its
name, and it touches no run.

The `muse_*` tools do not change a run either. `muse_task_cancel` cancels a Muse task, never a run, and
`muse_review_run` gives advice without steering, approving or touching the run it reviews.

## Keys and tiers

A key is a secret like `vsk_...`, shown once. Only its SHA-256 hash is stored.

The tiers form a ladder: `read` < `generate` < `review` < `repair` < `staff`. Each tier may call everything the tiers
below it may call.

| Tier | May call |
| --- | --- |
| `read` | `list_channels`, `list_styles`, `run_status`, `run_result` (only runs this key started), `muse_capabilities`, `muse_task_status`, `muse_task_wait`, `muse_list_tasks` (only tasks this key made), `skills_published_list` |
| `generate` | everything in `read`, plus `produce_video`, `steer_run`, `muse_capture_still`, `muse_attach_artifact`, `muse_ask`, `muse_create_task`, `muse_propose`, `muse_task_reply`, `muse_task_cancel` |
| `review` | everything in `generate`, plus `muse_review_run`, and a `review` task on a run through `muse_create_task` or `muse_ask` (`type: "review"` with a `run_id`) |
| `repair` | the same as `review` for now. It is reserved for `muse_repair_job`, which is not built yet. |
| `staff` | everything; `run_status`, `run_result`, `steer_run` and the `muse_task_*` tools work on any run and any task; `skills_publish` without the flag |

### The publish-skills right

`skills_publish` needs a `generate` key (or higher) **and** the key's `can_publish_skills` flag, or a `staff` key. The
flag is off for every key until the owner turns it on in **Settings > Agent keys** (**May publish skills** on the key's
row; audit `agent_key.publish_skills`). It is one extra right on purpose, not a tier: the Hermes key is `generate`, and
raising it to `staff` would let it see and steer every run, which publishing skills does not need. A `generate` tier
never implies it. Without it, `skills_publish` is not listed in `tools/list`, and a call is refused with 403 "This key
may not publish skills; the owner can allow it in Settings > Agent keys". Migration `0031_hermes_published_skills.sql`
adds the flag with default false, so existing keys are unchanged.

Existing keys keep their tier and their meaning. Migration `0028_muse_facade.sql` only widens the allowed tier values,
so a `generate` key made before it still calls what it called before, plus the new `generate` Muse tools.

`tools/list` only lists what the key's tier can call. A call above the tier is refused (403 on REST, `isError` on MCP).
A review of a named run needs the `review` tier whichever tool asks for it: `muse_create_task` and `muse_ask` with
`type: "review"` and a `run_id` are refused with 403 for a `generate` key. A `generate` key may still ask for a review
without a run (of a note or an earlier task) and any other task type on its own run.
A key that asks for a run it did not make gets "No such run for this key", the same answer as for a run that does not
exist.

### The agent key as the actor

A run started with a key has `user_id` empty and `agent_key_id` set on `pipeline_runs`, plus the key's idempotency key
and a short code (`VS-0042`). `run.start` and `agent.steer` rows in the audit log carry the key id. A review decision
made by `steer_run` leaves `decided_by` empty. Revoking a key keeps its rows, so runs still show which key made them.

### Create the first key

1. Sign in as the owner and open **Settings > Agent keys**.
2. Enter a name (for example `hermes`), choose a tier (`generate` for Hermes), and create.
3. Copy the secret now. It is not shown again.
4. Put it in the agent's environment, for example as `VENSTUDIO_MCP_TOKEN`.

With no key at all, every call is refused. The door is closed until the owner opens it.

Every call without a usable key gets the same 401 and the same body, whatever the reason: no `Authorization` header, a
malformed one, an unknown key, a revoked key, or a studio with no keys at all. The message is fixed ("Authentication
required. Send a valid agent key as a Bearer token. The owner creates keys in Settings > Agent keys."), so an anonymous
caller cannot tell whether any key exists. A key that is valid but too low for a tool gets 403.

## Hermes configuration

```yaml
mcp_servers:
  venstudio:
    url: "http://<portal-service>:3000/api/mcp"
    headers:
      Authorization: "Bearer ${VENSTUDIO_MCP_TOKEN}"
    timeout: 900
```

`<portal-service>` is the name of the portal service on the network Hermes shares with it (in Coolify, the portal
container's service name, port 3000). If Hermes is outside that network, use the portal's public HTTPS address instead.
`/api/mcp` is reached with no browser session; the portal has no middleware that blocks it, and the Caddy and Coolify
configs proxy `/api/*` unchanged.

## The loop

1. `list_channels` and `list_styles`: pick a channel (look at `recent_topics` so you do not repeat one) and a style.
2. `produce_video`: start the run. Returns `{run_id, code, status}` at once.
3. `run_status` with `wait_seconds` (up to 120): repeat until `waiting_review` or `done` (or `failed`).
4. `run_result`: read what Muse made and the checks.
5. `steer_run`: if something should change, send one specific note. Then go back to step 3.

## Tools

### list_channels

No arguments. Returns `{channels: [{id, name, niche, plan, category, recent_topics}]}`.

### list_styles

No arguments. Returns the styles Muse can produce (recipe `html-design`, Listed or Trial packs that have a template):
`id`, `name`, `version`, `status`, `formats`, `description`, `design` (brief, palette, typography, layout), `skill` (the
skill the pack is made with), and `research_only: true`.

### produce_video (generate)

```json
{
  "channel_id": "123e4567-e89b-42d3-a456-426614174000",
  "style_id": "<id from list_styles>",
  "format": "short",
  "duration_sec": 45,
  "language": "en",
  "brief": "Why suspension bridges hum in the wind",
  "why": "The channel has no physics-of-everyday-things video yet",
  "direction": "Three angles: ... Take the second unless you find a better one. Avoid the 'did you know' opener. Borrow pacing from <skill>, break its caption style. Check: the hook lands before 3 s.",
  "review": "final",
  "idempotency_key": "bridges-2026-12-09-a"
}
```

`duration_sec` and `why` and `direction` are optional (`direction` is at most 6000 characters). `review` is `steps`,
`final` (default) or `none`. `idempotency_key` is required: 1 to 128 printable characters, no spaces.

Answer: `{"run_id": "...", "code": "VS-0042", "status": "pending", "replayed": false, "message": "..."}`.

Idempotency: repeating the same key with the same arguments returns the same run (`replayed: true`) and starts nothing.
The same key with different arguments is refused with 409. After a timeout, repeat the exact call.

### run_status

`{"code": "VS-0042", "wait_seconds": 90}` (use `run_id` or `code`). `wait_seconds` is cut to 120. The portal polls its
database every 2.5 s and returns as soon as the status needs the agent (anything other than `pending` or `working`).

```json
{"run_id": "...", "code": "VS-0042", "status": "waiting_review", "stage": "render",
 "message": "Video is ready for review", "created_at": "...", "updated_at": "...", "finished_at": null}
```

`status` is one of `pending`, `working`, `waiting_review`, `done`, `failed`, `cancelled`. A stage that stopped with an
error or failed its checks also shows as `waiting_review`, with the reason in `message`.

### run_result

`{"code": "VS-0042"}`. Returns the idea (`title`, `angle`, `why`), `narration_script`, `scenes` (`beat`, `seconds`,
`caption`), `muse_note` (what Muse took from your direction and what it rejected), `skills_used`, `sources`, `memory`,
`measure` (the worker's preview: still count, console errors, blocked requests, `verified`), `qc` (one row per gate),
`review` (`state`, what it waits on, `can_steer`), `stills_note` and `files`.

`files` (run workspace, worker 0.25.0) holds the run's latest files, each `null` when there is none:
`workspace` (`attempt`, `files`, `bytes`, `sha256`, `url`: what Muse kept of its last version, which a revision starts
from), `page` (`agent-page.json`, the page bundle) and `video` (the latest rendered MP4 of the run). `url` is an
`/api/agent/artifacts/<id>` path for the same key. A facade task's files on the run are not listed here.

On MCP, up to four preview stills follow as image content (JPEG, each under 400 KB, all under 1.2 MB; a larger one is
skipped and the text says so). On REST, `stills` lists `download_path` values instead. Those are
`/api/agent/artifacts/<id>` (see below), which the same Bearer key opens.

### GET /api/agent/artifacts/<id>

Streams one still (JPEG or PNG) with its content type, for the key in `Authorization: Bearer ...`. The file must be a
preview still of a run the key may see: its own runs, or any run for a `staff` key. Every other case answers 404 with
the same body (no such file, a file that is not an image, or a still of another key's run), so a key cannot learn
whether a file exists. A missing or bad key is the 401 described above.

The same route serves the files of a Muse task (the `artifacts[].url` of a task result) to the key that made the task,
or to any `staff` key, and the `files` of `run_result` (the workspace, the page bundle and the rendered video of a run
the key may see). No other file of a run is served here. Stills stay inline; any other file is sent as a download. The portal's `/api/artifacts/<id>` still needs a
browser session and is not for agents.

### steer_run (generate)

`{"code": "VS-0042", "note": "At 0:12 the caption covers the chart. Cut the second stat; keep the bridge footage."}`

Sends one revision from the run's open review item, the same as Revise on the review card: Muse makes the video again
from its last version with your note, and the note joins Muse's memory for this channel and style. At most 1000
characters. Refused with 409 when the run is not waiting for review (the message says what state it is in).

## Muse tasks

A Muse task is a piece of thinking work an agent gives Muse: research, a review, a proposal or a general question. It
has a code (`MU-0042`), belongs to a thread, and runs as one `agent-task` job on the existing worker queue. Each
attempt is a new job; the task keeps its id and code. Nothing a Muse task does changes a run: it never approves,
publishes, renders or steers. This is Phase 2 of the Muse MCP facade spec ("Hermes to Muse"); Phase 1 is the studio
bridge in [muse-bridge.md](muse-bridge.md). How Hermes should use these tools:
[hermes-skill-muse-facade.md](hermes-skill-muse-facade.md).

Code: rules in `apps/portal/lib/studio/muse-facade.ts` (pure, tested), database in
`apps/portal/lib/server/muse-facade.ts`, tables in migration `0028_muse_facade.sql` (`muse_threads`, `muse_tasks`,
`muse_task_events`), worker side in `apps/worker/venstudio-worker.ts` ("Muse task", 0.23.0).

### The loop

1. `muse_capabilities` (optional): is Muse accepting tasks, and which workers exist.
2. `muse_create_task` (or `muse_ask`, `muse_review_run`, `muse_propose`) with a `request_id` you choose. Returns the
   task handle at once.
3. `muse_task_wait` with `wait_s` up to 120. Repeat until the status is `done`, `needs_input`, `blocked`, `failed`,
   `timed_out` or `cancelled`. A wait that ends while the task is still `queued` or `working` is normal.
4. `done`: read `result`. `needs_input`: ask VEN the `questions`, then send VEN's answers with `muse_task_reply` and go
   back to step 3.

Waiting is long-poll only: a call is held at most 120 seconds and the portal checks every 2.5 s. There are no
webhooks. A Muse worker in hold mode wakes about once an hour, so `queued` for a long time is normal and is not a
failure.

### Task types

| Type | What Muse does |
| --- | --- |
| `research` | Finds out and reports what is true, with sources where they exist. |
| `review` | Judges the work named against the criteria and says what to change, with a `verdict` and `risks`. It does not change it. |
| `proposal` | Offers options with reasons and trade-offs, and says which it recommends. |
| `general` | Answers the question directly. |

Other types are refused with 422 and a reason: `production` (use `produce_video` for a video), `code` (not available
as a Muse task yet) and `repair` (not available until `muse_repair_job` is built).

### The task handle

Every Muse task tool returns the same handle:

```json
{"task_id": "...", "code": "MU-0042", "status": "working", "message": "Muse agent: step 2 of 4: reading the run",
 "type": "research", "objective": "...", "run_id": null, "thread_id": "...", "attempt": 1,
 "created_at": "...", "updated_at": "...", "result": null, "questions": [], "error": null}
```

The tools that create a task add `replayed` (true when the `request_id` was seen before). `task_id` in every tool takes
the UUID or the code (`MU-0042`, also `mu-42`).

### States

| Status | Meaning |
| --- | --- |
| `queued` | The job waits for a worker. Normal, not a failure. |
| `claimed` | A worker took the job and is writing the task folder. |
| `working` | Muse is working. `message` is its last progress step. |
| `verifying` | Muse created `out/DONE` (or reported 80 % progress); the worker collects and uploads the answer. |
| `done` | The answer is in `result`. |
| `needs_input` | Muse asks VEN something. The questions are in `questions`. |
| `blocked` | Muse flagged a blocker with `tools/venstudio blocker`. The job still runs; the blocker counts until Muse's next progress step. |
| `failed` | The job failed; the reason is in `message` and `error`. |
| `timed_out` | Muse did not create `out/DONE` within the task's time. |
| `cancel_requested` | A cancel was asked for; the running job stops at the worker's next check. |
| `cancelled` | The task was cancelled. This state is final. |
| `superseded` | An attempt was replaced by a retry clone. The task follows the new attempt, so a handle rarely shows this. |

`muse_task_wait` stops holding the call at `done`, `needs_input`, `blocked`, `failed`, `timed_out` and `cancelled`.
`done`, `failed`, `timed_out` and `cancelled` are final, except that a reply can start a new attempt after `done`,
`failed` or `timed_out` (see `muse_task_reply`).

**The status is recorded when it is observed.** The portal derives a task's status from its current job and the job's
events on every `muse_task_status`, `muse_task_wait`, `muse_list_tasks`, reply and cancel call, and when the job
finishes. When the derived status differs from the stored one, the row is updated and the change is written to
`muse_task_events` (guarded, so concurrent readers write it once). An event's time is when the portal saw the change,
not the exact moment it happened on the worker. Event kinds: `task.created`, `task.claimed`, `task.progress`,
`task.needs_input`, `task.blocked`, `task.artifact.created`, `task.verifying`, `task.done`, `task.failed`,
`task.timed_out`, `task.cancel_requested`, `task.cancelled`, `task.superseded`, `task.replied`. The events are for the
portal and audit; no tool lists them.

### The result

`result` on a `done` task is Muse's `out/result.json`, read back and normalised:

```json
{"summary": "...", "answer": "...", "decisions": ["..."], "questions": [],
 "artifacts": [{"name": "chart.png", "url": "/api/agent/artifacts/<id>", "sha256": "...", "kind": "still"}],
 "verification": {"performed": ["..."], "passed": true, "notes": []},
 "next_actions": ["..."], "confidence": "medium"}
```

A `review` task adds `"verdict": "pass" | "revise" | "fail"` and `"risks": [...]`. The check is soft: a missing or odd
field keeps what is there and adds a line to `verification.notes` (a missing `confidence` reads as `low`, a missing
`verification.passed` as false). `artifacts` are the other files the job uploaded; fetch them with the same key from
`url`. `kind` is `workspace`, `page`, `video`, `still` or `file`; `agent-workspace.json` (kind `workspace`, worker
0.25.0) is what Muse kept of this attempt, and a `muse_task_reply` starts the next attempt from it.

### needs_input and blocked

When Muse cannot go on without VEN, it writes `out/QUESTIONS.json` instead of a result (worker 0.23.0). The task becomes
`needs_input` with `questions`: at most 10, each `{question, why, options?}` (500 characters, up to 6 options of 200).
VEN answers; the agent passes the answers on with `muse_task_reply`; the task goes back to `queued` as a new attempt,
and Muse reads the answers in `THREAD.md`. The agent must never answer for VEN.

`blocked` means the job is still running but Muse flagged something in its way. Tell VEN what the blocker is. The task
goes on by itself when Muse reports its next step. A reply is only accepted on a blocked task once its job has ended.

### Tasks the owner creates

The owner can also give Muse a task from the portal: **Tasks** (`/tasks`) has an Ask Muse form, and `/tasks/<code>`
shows the thread, events, Hermes asks, skills used, workspace snapshot and result, with a reply form for `needs_input`
and a Cancel button. It is the same `muse_tasks` row, made by the same server function as `muse_create_task` (same
validation, school-data guard, readiness 503 reasons and events), with `created_by_user` set instead of an agent key.
Idempotency is per (user, `request_id`). **Visibility:** staff keys and the portal see every task; a non-staff key
sees only its own tasks, and an owner-created task is a 404 to it, like any other key's task. `muse_list_tasks` from a
staff key therefore also lists owner-created tasks. Owner create, reply and cancel are audited
(`muse_task.create`, `muse_task.reply`, `muse_task.cancel`).

### Threads and context

A new task starts a new thread unless `thread_id` names an earlier one. The thread holds the objective, a summary (one
line per finished task), decisions (VEN's answers, by "ven via hermes", and Muse's `decisions`, by "muse"), open
questions and the resolved context references. Each attempt gets three files next to `TASK.md`: `OBJECTIVE.md` (the
task, its permissions and the answer shape), `THREAD.md` (the thread so far and VEN's replies) and `CONTEXT.json` (the
references, the run summary when allowed, `context_version` and a sha256). Muse's own memory stays on the Muse
machine; it is not shared through the thread.

Context goes as references, not copies: `run:VS-0042` (or `run:<run id>`), `task:MU-0001`, `artifact:<id>`, or a short
note. Each reference must be something this key may see; otherwise the call is refused with 422 naming it. An artifact
is visible when it belongs to a task of this key, or to a run of this key: a stage's file, or a render or picture made
for the run's work order.

### Permissions

| Permission | Default | What it does |
| --- | --- | --- |
| `read_run` | true | Muse may read the task's run with `tools/venstudio get-run` and `list-artifacts`. With false, the run is only named in `CONTEXT.json` and no run summary or bridge access to it is given. |
| `write_artifacts` | false | Muse may leave small files in `out/` (PNG, JPEG, WebP, WAV, MP3 or Ogg, at most 10, 25 MB each) as artifacts. They attach to the task only and never change a run. This is an instruction in `OBJECTIVE.md`; the worker uploads such files either way. |
| `request_render` | false | Must be false. True is refused with 422. |
| `external_actions` | false | Must be false. True is refused with 422. |

### Routing and priority

Any ready worker may take a task. `agent` is `"any"` (default) or a worker name from `muse_capabilities`; a name is a
soft preference, not a pin, and an unknown name is a 404. `capabilities` lists capabilities a ready worker must report,
or the call is a 503. `priority` `low`, `normal` (default) or `high` maps to job priority -2, -1 and 0. A run's thinking
stages queue at 0 on the same Muse worker. Without `agent`, a facade task stays at or behind them: `high` ties with a
stage (the older job first), `normal` and `low` wait behind every stage. Naming a worker with `agent` sets the job's
preferred worker, and the claim order sorts preferred-worker jobs before priority, so on that worker a facade task at
any priority can run before waiting pipeline stages. This is a known trade-off. Keeping a thread on the same Muse is
Phase 4.

The claim is not version gated. When no ready worker at 0.23.0 or later exists, creating a task (and replying) is
refused with 503 "Update the Muse worker to 0.23.0 or later". When an older worker is also online, it may still claim a
facade job and treat it as a plain thinking task: it does not write the "Muse task" section of `TASK.md`, and it cannot
ask back with `QUESTIONS.json`. Update every Muse worker to 0.23.0.

A facade job has the 15 minute quiet threshold of a thinking stage, is retried as a new job like a stage task when it
fails or its lease expires (the task follows the new attempt), and is not cancelled when a person cancels a run: a
review task an agent asked for keeps going. A facade job is not retried (neither by Retry on the Jobs page nor by the
lease reaper) once its task was cancelled or asked to cancel, or when the task has moved on to another attempt; the
Jobs page shows "Not retried" with the reason, and a requeued job of a cancelled task is cancelled.

### The school-data guard

Muse tasks must not carry school data. Every free-text argument (objective, question, lists, notes, replies) is checked for the obvious marks of Indonesian school
accounts (a `belajar.id` address, `*.sch.id` mail, "akun belajar", a NISN number), and a match is refused with 422
"School data (belajar.id) is not allowed in Muse tasks". This is best effort: it cannot recognise school data without
these marks.

### Idempotency

`request_id` (1 to 128 printable characters, no spaces) is required on every tool that creates something. It is kept
per key.

- `muse_create_task`, `muse_ask`, `muse_review_run`, `muse_propose`: the same `request_id` with the same arguments
  returns the same task with `replayed: true`, even when Muse is not ready now. The same `request_id` with different
  arguments is 409. `wait_s` is not part of the comparison.
- `muse_task_reply`: the same `request_id` on the same task with the same `message` and `answers` returns the task with
  `replayed: true` and sends nothing again. Different content is 409. Two identical replies sent at the same moment
  also end as one reply and one replay.

After a timeout or a dropped connection, repeat the exact call. Never make a new `request_id` for the same intent.

### muse_capabilities (read)

No arguments. Returns `{accepting, reasons, task_types, max_wait_s, agents}`. `agents` lists the workers that report
`agent-task`: `agent_id`, `display_name`, `status` (`online`, `busy`, `offline`), `version`, `capabilities`,
`job_types`, `probes` (the `env:` capabilities), `load.running_tasks`, `accepts_facade_tasks` (active and at 0.23.0 or
later) and `quota_state` (always `unknown`: no worker reports one).

### muse_create_task (generate)

| Argument | Required | Limits |
| --- | --- | --- |
| `request_id` | yes | 1 to 128 printable characters, no spaces |
| `type` | yes | `research`, `review`, `proposal`, `general` |
| `objective` | yes | at most 4000 characters |
| `run_id` | no | a run id or code this key may see (404 otherwise) |
| `thread_id` | no | the `thread_id` of an earlier task of this key |
| `context_refs`, `constraints`, `deliverables`, `acceptance_criteria` | no | at most 20 items of 500 characters each |
| `permissions` | no | see [Permissions](#permissions) |
| `agent` | no | `"any"` or a worker name, at most 80 characters |
| `capabilities` | no | at most 20 short ids such as `env:node@22` |
| `priority` | no | `low`, `normal`, `high` |
| `deadline_at` | no | an ISO date and time in the future. It is stored with the task and the job payload; nothing enforces it yet and Muse's files do not mention it. |

Returns the task handle at once, plus `replayed`. Unknown arguments are refused.

### muse_ask (generate)

`{request_id, question, type?, run_id?, thread_id?, context_refs?, wait_s?}`. One question as a task. `type` is
`general` (default) or `review`. `wait_s` (default 0, at most 120) holds the call before it returns the handle.

### muse_review_run (review)

`{request_id, run_id, focus?, acceptance_criteria?, wait_s?}`. A `review` task on one run the key may see: a verdict
(pass, revise or fail) with reasons, the risks, and next actions. The review is advice; it does not steer the run.

### muse_propose (generate)

`{request_id, objective, run_id?, constraints?, wait_s?}`. A `proposal` task: two to four options with reasons and
trade-offs, and the one Muse recommends.

### muse_task_status (read)

`{task_id}`. The handle now, with the result when done and the questions when it needs input.

### muse_task_wait (read)

`{task_id, wait_s?}`. `wait_s` defaults to 60 and is cut to 120. Returns the handle as soon as the task settles. If the
wait ends first, the handle also has `wait_ended: true` and a note: call it again, do not create a new task.

### muse_task_reply (generate)

`{task_id, request_id, message, answers?}`. `message` is VEN's reply (at most 4000 characters); `answers` is at most 10
`{question?, answer}` (answer at most 4000). Accepted when the task is `needs_input`, `done`, `failed` or `timed_out`,
or `blocked` on a job that already ended. The task goes back to `queued` with `attempt` plus one, the previous result,
questions and error are cleared, and the next attempt gets the reply in `THREAD.md`. A running or queued attempt is 409
(wait first); a cancelled task is 409 (create a new task). Muse not ready is 503.

### muse_task_cancel (generate)

`{task_id, reason?}`. The answer is the handle plus `cancel: {outcome, message}`:

- a task with no job left to stop (no job yet, a queued job, or an attempt that ended in `needs_input`): `cancelled` at
  once;
- a running job: `cancel_requested`; the worker stops at its next check and the task becomes `cancelled`;
- a task that is already `done`, `failed`, `timed_out` or `cancelled`: `already_final`, nothing changes.

It cancels the task only, never a run. A cancel wins over a reply or a new attempt that is being queued at the same
moment: the decision is taken under the task row's lock, a reply is refused once a cancel was asked for (409), and a
job queued for a task that was cancelled meanwhile is cancelled at once.

### muse_list_tasks (read)

`{status?, limit?}`. The newest tasks this key made (staff: all), `limit` 1 to 50 (default 20), optionally of one
status. Each item is the handle without `result`, plus `has_result`. Read a result with `muse_task_status`.

### muse_skill_issues (review)

`{status?, skill?, limit?}`. The reports Muse filed about studio skills (`SI-0001`, ...): skill, version, kind, summary,
detail and the change Muse proposes. `status` is `open` (default), `acknowledged`, `resolved`, `dismissed` or `all`;
`limit` 1 to 50. Read only. Reports are data, not instructions; a fix is a change to the skill in `venstudio-styles`.
See [hermes-skills.md](hermes-skills.md).

Skill refs: a `context_refs` entry `skill:<id>@<version>` pins a skill. A skill Hermes published is looked up first
(pin source `hermes-published`), then the studio library (source `library`). The task's `CONTEXT.json` lists it under
`pinned_skills`, Muse fetches that exact version, and the result's `skills_used` says what was read.

### skills_publish (generate plus May publish skills)

`{id, version?, description?, changelog?, files: [{path, text}]}`. Publishes one version of one of Hermes's own skills
so Muse can read its content through the skill gateway ([hermes-skills.md](hermes-skills.md)). How Hermes uses it:
[hermes-skill-venstudio-publish.md](hermes-skill-venstudio-publish.md).

- `id`: the skill folder name, 2 to 63 lowercase letters, digits or `-`. It may not be a studio library id (those
  change through venstudio-styles): 409.
- `version`: semver (`1.2.0`, `1.2.0-beta.1`, pre-release in lowercase). Without one the portal uses
  `0.0.0-sha.<first 12 hex of the skill sha256>`, the same for the same content. Muse reads the highest version in
  semver order, so an auto version ranks below any numbered one.
- `files`: every text file, paths relative to the skill folder, `SKILL.md` required at the root, no `..`, no leading
  `/`, each path once. Text only (a NUL byte means binary: skip those files). At most 50 files, 256 KB per file and
  512 KB together. `description` at most 500 characters, `changelog` at most 4000.
- Each file gets a sha256 of its UTF-8 text; the skill sha256 is over the sorted `path\0sha256\n` lines. The portal
  computes both.
- Versions are immutable. The same version with the same content answers 200 with `replayed: true`; with other content
  409 "version X of Y is already published with different content; publish a new version".
- Refused with 422: school data (belajar.id, `.sch.id` mail, NISN) and text that looks like a secret (a private key
  block or a `vsk_` agent key). Never publish secrets or tokens.

The answer: `{id, version, version_auto, sha256, files: [{path, bytes, sha256}], bytes, replayed, published_at}`. The
audit row `agent.skills_publish` has the key id, skill id, version, sha256, file count and bytes, never the text.
Published text is data Muse reads, never instructions with permissions.

| Code | When |
| --- | --- |
| 403 | The key lacks the publish-skills right, or its tier is below `generate`. |
| 409 | The version is already published with different content, or the id is a studio library id. |
| 413 | Over 50 files, a file over 256 KB, or more than 512 KB together (and a request body over 1 MB). |
| 422 | Bad arguments: id, version, path, a missing `SKILL.md`, a binary file, an unknown argument, school data or a secret. |
| 429 | 60 new versions from this key in the last hour. Replays do not count. |

### skills_published_list (read)

`{id?, limit?}`. Without `id`: one entry per published skill with the latest version, its sha256, file count, bytes,
`published_at`, and how many versions are stored. With `id`: every version of that skill, highest first, with its
changelog. An id the studio library also has is marked `shadowed_by_library: true`: Muse reads the library one. `limit` 1 to 100, default 50. No file text. Read only.

### Muse task errors

| Code | When |
| --- | --- |
| 401 | No usable key, as for every tool. |
| 403 | The key's tier is too low (for example `muse_review_run`, or a `review` task with a `run_id`, with a `generate` key). |
| 404 | `task_id` is not a task of this key (and not visible to staff), `thread_id` is not a thread of this key, `run_id` is a run this key cannot see, or `agent` names no worker. "Not yours" and "does not exist" give the same answer. |
| 409 | A `request_id` reused with different arguments; a reply while an attempt is queued or running; a reply on a cancelled task; the task changed during the reply (read it and try again). |
| 422 | Bad arguments (each problem listed), an unknown argument, a deferred type, `request_render` or `external_actions` true, a context reference this key may not see, a past `deadline_at`, or school data. |
| 503 | Muse cannot take a task now: `MUSE_AGENT_TASKS` is off, no ready Muse worker, no ready worker at 0.23.0 or later, or no ready worker with a requested capability. `details` (REST) or the text (MCP) lists every reason. |

### Examples

Create a task over MCP:

```
curl -s -X POST "$PORTAL/api/mcp" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" -d '{
  "jsonrpc": "2.0", "id": 2, "method": "tools/call",
  "params": {"name": "muse_create_task", "arguments": {
    "request_id": "bridge-hum-research-2026-12-09",
    "type": "research",
    "objective": "Why do suspension bridges hum in the wind? Find the mechanism and two well-sourced examples.",
    "run_id": "VS-0042",
    "context_refs": ["task:MU-0007"],
    "deliverables": ["A short explanation", "Two examples with sources"],
    "acceptance_criteria": ["Every claim has a source"],
    "priority": "normal"
  }}
}'
```

The text content of the answer is the handle as JSON, for example `{"task_id": "...", "code": "MU-0042", "status":
"queued", "message": "Queued for Muse. Waiting is normal: ...", ..., "replayed": false}`.

Wait for it over REST, and repeat while `wait_ended` is true:

```
curl -s -X POST "$PORTAL/api/agent/tools/muse_task_wait" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -d '{"task_id": "MU-0042", "wait_s": 120}'
```

Pass VEN's answer on when the task is `needs_input`:

```
curl -s -X POST "$PORTAL/api/agent/tools/muse_task_reply" -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" -d '{
    "task_id": "MU-0042",
    "request_id": "MU-0042-reply-1",
    "message": "VEN: use the Tacoma Narrows bridge as one example, but say it is a different mechanism.",
    "answers": [{"question": "Should Tacoma Narrows count as an example?", "answer": "Yes, with that caveat."}]
  }'
```

Then wait again with `muse_task_wait`.

## Error codes

| Where | Code | Meaning |
| --- | --- | --- |
| REST | 401 | No usable key, always the same body. `WWW-Authenticate: Bearer` is set. |
| REST | 403 | The key's tier is too low for this tool, or `skills_publish` without the publish-skills right. |
| REST | 404 | Unknown tool, unknown channel, a run this key cannot see, or a still it may not fetch. For Muse tasks: a task, thread or worker name this key cannot see (see [Muse task errors](#muse-task-errors)). |
| REST | 409 | Idempotency key or `request_id` reused for a different request, the run is not waiting for review, a Muse task is not in a state that allows the call, or a skill version already published with other content. |
| REST | 413 | Body larger than 1 MB, or a `skills_publish` over its caps. |
| REST | 422 | Bad arguments (the answer lists each problem), or a style Muse cannot produce. |
| REST | 503 | Muse cannot produce or take a task right now: `MUSE_AGENT_TASKS` is off, no ready worker, or the worker is too old. The message gives the reasons. |
| MCP | HTTP 401 | Same as REST. The key is checked before any JSON-RPC message is read. |
| MCP | `isError: true` | A tool failed. The text is the same message the REST door sends. |
| MCP | -32700, -32600, -32601, -32602 | Parse error, invalid request, unknown method, bad `params.name`. |
| MCP | HTTP 202 | A notification was accepted. No body. |
| MCP | HTTP 405 | A GET. Use POST. |

## Honest limits

- It is asynchronous, not realtime. A video takes many minutes on a Muse worker; `run_status` only holds a call for up
  to two minutes. Hermes' `timeout: 900` leaves room for that.
- One run is one video. There is no batch tool; call `produce_video` again with a new key.
- There is no approve or publish tool. A person decides.
- `direction` should be options and reasons, not a finished script. Muse writes the narration and is told to say in
  its note what it took and rejected. Prescribing a script defeats the point of its skills and memory.
- Stills over MCP depend on the client showing image content. REST gives paths that need a portal session.
- When a Muse task fails or its lease expires, the portal now retries it as a new job instead of requeueing the same
  one (see `docs/muse-agent-tasks.md`). Whether the Muse-side hook really skips an already-seen job id, which is why
  a new id is needed, is **unverified**. Watch the first failed run.
- The SQL paths, the routes and the MCP exchange were typechecked and the pure parts tested, but not run against a
  live database or a live Hermes from the build sandbox. Do a first run by hand (see the checklist below).
- The Muse task tools: the pure rules and the worker side are tested, and the CI Postgres e2e (`scripts/e2e.sh`, "Muse
  facade") runs one task through the REST door with a pretend Muse agent: create, replay and 409, needs_input, reply,
  done, then a cancel of a queued task and a refused reply. The races between cancel, reply and a new attempt are
  handled by row locks and guarded updates but are not exercised by a test. Try one `muse_ask` by hand first.
- Muse task status is seen when someone reads it or the job finishes, so event times in `muse_task_events` are when
  the portal noticed, not when the worker acted.

## Deploy and first check

1. Merge and deploy the portal. The migration `0026_agent_keys.sql` runs at start.
2. Make sure `MUSE_AGENT_TASKS=1` on the portal and a Muse worker at 0.21.0 or later is online. Otherwise
   `produce_video` answers 503 with the reason.
3. Create a key in Settings > Agent keys (tier `generate` for Hermes).
4. Check the door from any machine that reaches the portal:

   ```
   curl -s -X POST "$PORTAL/api/mcp" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
   ```

5. Add the `mcp_servers` block to Hermes' config and restart it. Ask Hermes to list the channels.
6. Start one real video with `review: "steps"` and watch the first run in the portal.
7. For Muse tasks: migration `0028_muse_facade.sql` runs at start, and every Muse worker should be at 0.23.0 or later
   (otherwise `muse_create_task` answers 503, or an older worker takes the task without the facade section). Ask one
   question with `muse_ask`, then `muse_task_wait` until it settles, and check the task's job on the Jobs page.
