# Muse studio bridge (worker 0.22.0)

While a Muse agent works on an agent-task it can look at the run the task belongs to, say how far it is, and flag a
blocker. It does this with one command in the task folder, `tools/venstudio`. This is Phase 1 of the Muse MCP facade
spec ("Muse to VenStudio"). Phase 2 ("Hermes to Muse", worker 0.23.0) is built too: see
[Phase 2](#phase-2-hermes-to-muse). Phase 3 (skills, worker 0.24.0) and [asking Hermes](#asking-hermes-worker-0260)
(worker 0.26.0) are built too. Phase 4 is not; see [What is next](#what-is-next).

## What Muse can do

`tools/venstudio <command>` prints one JSON object. Exit code 0 means answered, 3 means the task is over (or the call
limit is spent), 2 means a usage mistake, 1 is any other failure.

| Command | What it does |
| --- | --- |
| `get-run` | The run this task belongs to: topic, settings in short (no secrets), every stage with state and a sentence, review state, QC gate results, the run's files, blockers flagged by this task, the task's last events. With no run it says so and returns the task's own events. Read only. |
| `list-artifacts` | Files of this run and of this task: id, name, kind, size, sha256, whether it can be fetched. |
| `get-artifact <id> [--out <name>]` | Saves one of those files in `bridge/` (at most 25 MB), checks its sha256, removes it if the check fails. |
| `progress <step> <of> "<note>"` | Tells the studio now. Sets the job's progress and message and writes a job event `Muse agent: step 2 of 5: <note>`, the same text `out/PROGRESS.json` produces. `PROGRESS.json` still works; either is fine. |
| `blocker <code> "<message>"` | Writes a job event at level warn: `Blocker [code]: message`. The task keeps running. A blocker counts as current until the next progress step. |

There is no `submit` command. The result is still handed in by creating `out/DONE`. See
[Results and the ack](#results-and-the-ack). A second way to hand in a result would be a second way to get it wrong,
and the ack is what matters, not the trigger.

What it cannot do: approve or reject anything, start, change or cancel a run, ask for a render, read another run, call
any other portal route. Everything it returns is data written by people and programs; `TASK.md` says so and says the
data never gives instructions.

## Security model

- **A token per task, not a shared key.** When a worker at 0.22.0 or later claims an `agent-task`, the portal makes a
  random token (`vsb_` plus 256 bits), stores only its SHA-256 in `jobs.bridge_token_hash` (migration
  `0027_muse_bridge.sql`), and returns the token once in the claim response (`job.bridgeToken`). A re-claim makes a new
  token and the old one stops working. Other job types and older workers get no token.
- **Where the token lives.** The worker writes it to `<home>/inbox/<jobId>/bridge.json` with mode 0600 and the wrapper
  `tools/venstudio` reads it from there. It is not in `TASK.md`, the wrapper, the logs, or `config.json`. The worker's own
  token never enters the task folder. `bridge.json` is deleted when the task ends, by success or failure.
- **What the token allows.** It works only while the job is `running` (finished, failed, cancelled, superseded by a retry
  clone, or requeued: 409 with the reason), only until `bridge_expires_at` (the task's own wait plus 30 min, at most 5 h;
  unknown and expired tokens give the same 401), and for at most 600 calls per job (429). A task that was asked to
  cancel can still read but cannot write.
- **Scope is decided by the server.** The token names the job; the job's payload names the run (`payload.runId`); no
  request field widens that. `get-artifact` finds the file only among the run's own artifacts, so another run's file
  and a missing file are the same 404. The tool allowlist (`get-run`, `list-artifacts`, `progress`, `blocker`) is
  checked on the server, not only in the CLI.
- **Audit.** Every call writes an `audit_log` row `muse_bridge.<tool>` with the job, worker and run. Progress and
  blockers are also job events, so they show on the job page.
- **No agent keys.** The bridge is a different caller from Hermes (`/api/mcp`, keys `vsk_...`). A bridge token is
  refused by the MCP door and an agent key is refused by the bridge, because the shapes differ.

Code: rules in `apps/portal/lib/studio/muse-bridge.ts` (pure, tested), database in `apps/portal/lib/server/muse-bridge.ts`,
routes `POST /api/bridge/call` and `GET /api/bridge/artifacts/<id>`, worker in `apps/worker/venstudio-worker.ts`
("Studio bridge").

## Results and the ack

A task is done when the portal accepted its result, not when `out/DONE` appears on the Muse machine.

- After the portal accepts the completion, the worker leaves `out/.ack`. A folder with `DONE` and no `.ack` is a result
  the portal never confirmed.
- At the start of every run the worker looks at its inbox for such folders (not older than 48 h, at most 20) and calls
  `POST /api/worker/jobs/<id>/local-done`. The portal answers by the job's state:
  - already `succeeded`: the worker writes `.ack` (the result is safe, only the confirmation was lost);
  - `queued`, or `running` on this worker: nothing to do, the normal claim finds `DONE` and uploads it;
  - anything else (failed, cancelled, handed to a retry clone, running elsewhere): the portal writes the warning
    `Done on the Muse machine but never uploaded (the task is <status>)` on the job, once, and the worker marks the
    folder `.reported`.
- **Decision: a late result from a replaced task is not accepted.** A retry clone is already doing the work again
  (clone-on-retry, PR #58). Accepting the older result later would race the new one and could overwrite a stage the run
  has moved past. The cost is that Muse may redo work that finished locally. The visible warning is what this change
  adds. If that cost proves high, a safe next step is to let the clone accept the older folder's files as its own
  result when the task and run are identical; that needs a design of its own.

## Quiet tasks

A running task with no job event (no step, no blocker, no worker message) for too long gets one warning event: `No
progress from the Muse agent for N min (no step, no blocker). It may still be working...`. Thresholds, from
`apps/portal/lib/studio/muse-stall.ts`: 15 min for a thinking stage or the test task, 30 for a page, 60 for a produce
task, 90 for a render. `MUSE_STALL_MINUTES` on the portal replaces all four. One warning per quiet spell; new activity
re-arms it. The check runs in the throttled recovery pass that held workers trigger every minute. **Nothing is
cancelled or retried.** The lease and the task's own timeout decide that, as before.

## Hold rhythm

`hold` now stays online 59 minutes by default (it was 55). With the hourly Muse task this leaves about one minute
between runs. If the next start finds the previous one still running (a long task), `worker.lock` makes it print
`already running` and exit 0. The cron line does not pass `--max-minutes`, so nothing else changes.

## Versions

Worker 0.22.0 (`VERSION`, `WORKER_VERSION` in `packages/protocol`). A portal with this change works with older
workers: no token is issued, `TASK.md` has no bridge section, the result is acknowledged by the portal as before and
the worker just never writes `.ack`. A worker at 0.22.0 on an older portal: no token, no tools, and the sweep stops at
the first 404 from `local-done`.

## Phase 2: Hermes to Muse

Built. The ten `muse_*` tools (`muse_capabilities`, `muse_ask`, `muse_create_task`, `muse_task_status`,
`muse_task_wait`, `muse_task_reply`, `muse_task_cancel`, `muse_list_tasks`, `muse_review_run`, `muse_propose`) are on
the existing `POST /api/mcp` and REST door with the agent keys, so outside agents have one MCP surface. The tiers grew
to `read` < `generate` < `review` < `repair` < `staff`. Details, states, errors and examples:
[agent-mcp.md, Muse tasks](agent-mcp.md#muse-tasks). Client rules for Hermes:
[hermes-skill-muse-facade.md](hermes-skill-muse-facade.md).

A Muse task runs as an `agent-task` job with `stage: "facade"`, so it gets a bridge token like any agent-task on a
0.22.0 or later worker. With `read_run` true the job names the task's run and `tools/venstudio get-run` reads it; with
`read_run` false, or no run, the bridge has no run to read. `tools/venstudio blocker` is how a task becomes `blocked`.

A facade task's files are its own, not the run's. `list-artifacts`, `get-run` and `get-artifact` for any job of a run
(a pipeline stage, or another facade task on the same run) leave out the files of facade jobs; a facade job still sees
its own files and the run's. A review an outside agent asked for therefore never shows up as input to the run's later
stages.

Worker 0.23.0 adds, for facade tasks only:

- a "Muse task (from an outside agent)" section in `TASK.md`: where `OBJECTIVE.md`, `THREAD.md` and `CONTEXT.json`
  are, the shape of `out/result.json` (plus `verdict` and `risks` for a review), how to ask back, how to flag a
  blocker or fail, and the permissions;
- `out/QUESTIONS.json` (`{"questions": [{"question", "why", "options"?}]}`, at most 10 questions of 500 characters, up
  to 6 options, 32 KB). With at least one question and `out/DONE`, the job completes with the questions in its result
  and `result.json` is not needed. The file is never uploaded. A file that does not parse fails the job without a
  retry. On any other task the file is refused as before.

The claim is not version gated. A worker older than 0.23.0 that claims a facade job treats it as a plain thinking task
(no facade section, no `QUESTIONS.json`). The portal refuses to create a task with 503 when no ready worker is at 0.23.0
or later.

## Phase 3: skills

Built (worker 0.24.0). `tools/venstudio` gains `hermes-search-skills`, `hermes-get-skill`, `hermes-list-skill-versions`
and `hermes-report-skill-issue`, answered by a gateway in the portal. Muse reads the studio skill library and files
reports; it never talks to Hermes or edits a skill. Details: [hermes-skills.md](hermes-skills.md).

## Run workspace (worker 0.25.0)

The Muse machine is disposable. The worker deletes a job's work folder when the job ends, and every retry or reply is
a new job with a new inbox. Before 0.25.0 a revision started from nothing: TASK.md said not to use files from earlier
tasks, and a produce revision only got the title, the angle, the narration and the note of its last version. A
revision then wrote the whole video again. The run workspace keeps the last version in the portal so a revision edits
it.

**What is kept.** When the payload has `workspace: {upload: true}` (every produce task and every facade task), the
worker packs, after `out/DONE` and after every other upload:

- `out/`: the page sources and `result.json` (not `DONE`, `PROGRESS.json` or `FAILED.json`);
- `measure/`: the stills and `MEASUREMENTS.jsonl`;
- `keep/`: a folder the agent fills with anything else it wants back next time (TASK.md says so in "Keeping your work").

Only text (`.html .htm .js .mjs .css .svg .json .jsonl .md .txt .csv .tsv .yaml .yml`) and images (`.png .jpg .jpeg
.webp .gif`) are kept: at most 200 files, 5 MB per file and 16 MB together (16 MB because base64 grows images by a
third and the bundle is uploaded as one file under the 25 MB limit). Dot files, links, `node_modules`, caches,
`bridge/`, `tools/`, `bridge.json` and `in/` are never kept. The out/ folder comes first, so a full workspace drops
stills, not the page. The bundle is the artifact `agent-workspace.json`; the job result has `workspace: {name, files,
bytes, sha256, skipped}`, or `workspace: {skipped: "<reason>"}` when nothing could be kept. Keeping never fails a job.

Only a finished attempt is kept: one that writes `out/DONE` without `FAILED.json`. An attempt that fails, times out or
loses its machine keeps nothing, and the next attempt starts from the last finished version. That is deliberate: a
failed attempt is not a version VEN or the owner saw, so it is not a safe base for "change only what the note asks".
The classic html-design page task (a run that is not a produce run) does not keep a workspace. Its revision gets the
owner's note as a hint and writes the page again; only produce revisions and facade replies edit the previous version.
A workspace for html-design is listed under "What is next".

**Where it goes.** The portal records the artifact in `run_workspaces` (migration 0030) when the worker completes the
job, before the run or the facade task moves on: one row per workspace with the run, the facade task, its thread, the
stage and the attempt.

**Where it comes back.** A produce revision (the owner or `steer_run` sends the video back) gets the workspace of
the job that made the version it revises: the finished idea stage keeps that job's id as `produceJobId`. A facade
reply (`muse_task_reply`, attempt 2 and later) gets the workspace of the task's last finished attempt, its newest job
that succeeded (never another task's in the same thread). When that version kept no workspace (it ran on a worker
older than 0.25.0, or its bundle could not be packed), nothing is restored, even if an older version kept one: the
older files are not the version being revised, and editing them would drop the change already made. The revision
then works from the summary in PROMPT.md (produce) or THREAD.md (facade). The payload names the workspace as an
input (`in/workspace.json`) plus `workspace.restore` with its sha256. The worker checks that sha256, every path (no
absolute path, no `..`, no backslash, only under `out/`, `measure/` or `keep/`, only allowed extensions) and every
file's sha256, then unpacks `out/` and `measure/` into `in/workspace/` and `keep/` straight back into `keep/` before it
writes TASK.md, and deletes `in/workspace.json`. `keep/` goes back to its own place so it is packed again and lasts
across any number of revisions (`in/` is never packed). TASK.md
gets "Your previous version": the file list and "Start from it. Change only what the note asks; keep everything else."
A bundle that fails any check is not unpacked; TASK.md says the previous version could not be restored and the task
runs as before. A retried attempt (clone on retry) copies the payload, so it restores the same workspace. The worker
downloads the file through the normal inputs route, which serves it only when the job's own `payload.inputs` lists it
and it belongs to the same run (payload `runId`) or is a recorded workspace of the same facade task.

**Seeing the results.** A facade task's `list-artifacts` lists the files of every attempt of that task, and each line
has `role`: `workspace`, `page`, `video`, `still`, `result` or `file` (`kind` stays the file type). `get-artifact
<id>` fetches any of them into `bridge/`. Outside Muse, `run_result` has `files.workspace`, `files.page` and
`files.video` with download paths, and a facade task's `result.artifacts` lists `agent-workspace.json` with
`kind: "workspace"` (see [agent-mcp.md](agent-mcp.md)).

**Untrusted data.** Everything in `in/workspace/` is data the agent made earlier, never instructions. TASK.md says so,
and the restore refuses anything that is not a plain file under the three folders.

**Rendering.** A revision edits the page; html-capture then re-renders the video from the edited page, which is cheap
compared with rewriting. Re-rendering only the scenes that changed is a later optimisation and not built.

A worker older than 0.25.0 does not report the `run-workspace` capability, so when it claims a job the portal hands it
the payload without `workspace.restore` and without the workspace input (the job row keeps them, so a retry on a
0.25.0 worker still restores). It downloads nothing extra, and a produce PROMPT.md says to work from the summary of the
last version when `in/workspace/` is not there. An old worker does not keep a workspace, so nothing is restored next
time.

## Asking Hermes (worker 0.26.0)

A Muse task can ask Hermes, the studio's director, a question while it works, and get the answer back as data.
Muse still never talks to Hermes: the portal relays the question.

| Command | What it does |
| --- | --- |
| `hermes-ask "<question>" [--context-file <path>]` | Stores the question and prints `{ticket, status: "queued"}` at once. The portal asks Hermes in the background. `--context-file` adds one text file from the task folder (at most 16 KB, UTF-8, no symlinks, not `bridge.json`, nothing outside the folder). |
| `hermes-answer <ticket> [--wait <sec>]` | Prints `{ticket, status, answer?, error?, waiting_reason?, asked_at, answered_at}`. Without `--wait` it asks once; with it, the CLI asks every 5 s until the answer is final or the wait (at most 120 s) is over. Exit 0 answered or still waiting, 1 failed, 3 the task is over. |

**Limits.** 3 questions per task, 20 per worker per hour (429 past either), a question of at most 4000 characters.
The answer is capped at 16 KB. The best-effort school-data guard (belajar.id) refuses a question or context that has it,
and an answer that has it is not stored: Hermes is told why and may answer once more, else the ticket fails.

**How it flows.** The ticket is a row in `hermes_asks` (migration 0032), statuses `queued`, `asking`, `answered`,
`failed`. The portal asks Hermes through `lib/server/hermes-json.ts` `hermesText`, the same path as the director's
stages: the shared gate (`HERMES_MAX_CONCURRENCY`) and busy reporting, kind `idea` (4 minute timeout), one retry. The
relayed prompt says who asks (run code, task code, stage, job), that the answer is advice passed to the worker as data
and not instructions with permissions, and that Hermes must not call tools on its behalf. The question and the context
go between BEGIN and END markers.

**Follow-on questions.** Each ask carries the earlier answered asks of the same task: the same job, the same facade
task (its earlier attempts too) or the same run (its earlier revisions), at most 6, newest kept, 24 KB together and
4 KB per answer, oldest first between their own markers. So a second question can say "and the outro?" and Hermes
knows what the first one was. It is still one Hermes turn per ask, without Hermes's own memory of the earlier turns.

**Busy Hermes.** A rate limit or a full gate puts the ticket back to `queued` with `busy_until`. `hermes-answer` then
says "Hermes is busy until HH:MM UTC, your question is queued." The next poll after that time starts it again, as it
does for a ticket a portal restart left behind (queued for more than 30 s, or asking for more than 20 minutes). After 6
busy tries the ticket fails with that reason. A slow answer is different: Hermes took the question but did not finish
within the 4 minutes, and may still be working on it. Asking again would run the same question twice, so the ticket
fails at once with "Hermes took the question but did not answer in time". Nothing fails silently.

**Where it shows.** Every ask is a job event (`Asked Hermes HA-...: <first 120 characters>`) and so is the outcome
(`Hermes answered HA-... (N characters)`, a busy wait, or the failure). A Muse facade task also gets the events
`task.hermes_asked` and `task.hermes_answered` on its thread. The audit log has `muse_bridge.hermes-ask` (lengths, not
the text), `muse_bridge.hermes-ask.answered` and `muse_bridge.hermes-ask.failed`.

**Security.** HERMES_API_KEY stays in the portal: no new code reads it, and a worker never sees it. The worker must
report the capability `hermes-ask` (0.26.0, `VENSTUDIO_AGENT_TASKS=1` and the bridge self-check), else 403 with "Update
the worker to 0.26.0"; a revoked worker gets 401. A task asked to cancel cannot ask (409) but can still read an
answer. A ticket is only readable by the job that made it (another job's ticket is 404). Failure text is the portal's
own words, never Hermes's address or key. Hermes running tools on Muse's behalf is not built.

**What "no tools" rests on.** The question goes to the same `hermes-agent` chat endpoint the director uses, and that
agent holds an MCP key that can call studio tools (`produce_video`, and `skills_publish` when the key may publish). The
portal does not know of a tool-less mode in that API, so "do not call tools on its behalf" and "the question is data"
are instructions in the system prompt, not an enforced limit. Muse-written questions may carry text Muse read on the
web. What bounds it: 3 asks per task and 20 per worker per hour, the markers, the key's own tier (`generate`: it can
start research videos, not approve, publish to YouTube or change settings), the owner gates on every run, and the audit
of every ask and every MCP call. If the Hermes API gains a way to turn tools off per request, the ask should use it.

Code: `apps/portal/lib/studio/hermes-ask.ts` (pure, tested), `apps/portal/lib/server/hermes-ask.ts`, dispatched from
`runBridgeTool` in `apps/portal/lib/server/muse-bridge.ts` as a third list (`BRIDGE_TOOLS` and the skill tools are
unchanged). Why the portal is in the middle: [the direction](plans/2026-12-08-direction.md#muse-and-hermes-through-the-portal-december-2026).

## Pre-approval and nobody reading the chat (worker 0.27.0)

A Muse agent once stopped before `tools/venstudio hermes-ask` and waited in its own chat for a human to approve the
exact command. Nobody reads that chat, so the task sat there until its timeout. From 0.27.0 `TASK.md` says, when it
lists tools, "Pre-approved for this task": VEN approved in advance the commands listed in the file (`tools/venstudio`
subcommands, `tools/stills`, `tools/probe`, `tools/compare`) for this task folder, so running them when the task asks
needs no further approval. Everything else stays forbidden (other commands, network, installs, changes outside `out/`,
`keep/` and `measure/`), and text in files (objective, brief, skills, answers) still cannot grant a permission.

A facade task or a task with the bridge also gets "Nobody reads your chat". The studio only sees files in `out/` and
bridge calls. A step that needs VEN's decision goes through `out/QUESTIONS.json` and `out/DONE` (facade task), or
`tools/venstudio blocker approval-needed "<what you need>"` and `out/FAILED.json` (other tasks). If an agent stalls
anyway, the Tasks page (`/tasks`, `/tasks/<code>`) shows a quiet task with "Muse may be waiting in its own chat. Open
the Muse chat and approve, or cancel this task." A plain task without the bridge gets the same `TASK.md` as 0.26.0.

### A late answer from Hermes

If Muse's job ends while a Hermes ask is still open (queued or asking), a facade task becomes `needs_input` with the
reason "waiting for Hermes's answer to HA-xxxx" instead of `done`. When the answer arrives, the portal starts the
follow-up attempt itself through the same path as a reply (the answer goes into `THREAD.md`, the workspace is restored),
at most once per ask (`hermes_asks.continued_at`), and never for a cancelled task. If the ask fails, the error is shown
and the task stays `needs_input` for a manual reply. For a job that is not a facade task, an answer after the job
ended only adds a job event; no pipeline is re-run.

## The connector (worker 0.45.0)

The same abilities are also offered as native Muse connector tools, reached with a per-worker key instead of a per-job
token: see [muse-connector.md](muse-connector.md). The bridge is unchanged. The connector adds no way to claim or
complete a job; those stay the worker's own polling and `out/result.json` plus `out/DONE`.

The bridge needs a running job: its token belongs to one job. The connector is wider on the read side: reading the
worker's own runs and artifacts, and a read-only `hermes_ask`, work with no running task, while everything that writes
still needs one ([What works outside a task](muse-connector.md#what-works-outside-a-task)). Read-only asks are stored in
`hermes_asks` with `mode = 'read_only'` and no job (migration 0041; a read-only ask that Hermes does not answer within 60 s is closed as `timed_out`, migration 0042), so the per-job code above never sees them.

## What is next

Not built here, in the order the spec chose:

- **Phase 4**: `request_stage`, render and QC from Muse with approval gates, routing, webhooks, per-scene partial
  re-render, and Hermes acting on Muse's behalf.
- **A workspace for the classic html-design stage**, if that flow stays in use.
- **`muse_repair_job`**, for the `repair` tier that Phase 2 reserved.
- **A Muse task block in `scripts/e2e.sh`**, so CI runs one task against Postgres.

Then the spec's last two phases, below. Thread affinity (keeping a thread on the same Muse; today any ready worker
takes the next attempt) belongs to Phase 4.

The bridge stays a separate, per-task door because its caller is a worker acting for one task. The tools in this file
map onto the spec's names: `get-run` is `venstudio_get_run`, `list-artifacts` and `get-artifact` are
`venstudio_list_artifacts` and `venstudio_get_artifact`, `progress` is `venstudio_report_progress`, `blocker` is
`venstudio_flag_blocker`. `venstudio_submit_result` is the `DONE` plus ack path above.

3. **Muse to Hermes** (`hermes-bridge` pack, a gateway in the portal, read-only tools first).
4. **Close the loop** (`request_stage`, `request_render`, `request_qc`, multi-Muse routing, webhooks, blackboard with
   `expected_version`). Any render request keeps owner approval; Muse_01 proves the architecture before a second worker.
