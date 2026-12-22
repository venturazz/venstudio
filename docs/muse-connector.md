# Muse connector (worker 0.45.0, portal 0.45.0+)

The connector lets a Muse agent call VenStudio **directly as tools**, through Muse's own "custom connector" feature,
instead of only through the `tools/venstudio` shell command. Each worker gets its own API key.

## What it is, and what it is not

- Muse's custom connector takes one fixed HTTPS host and an API key sent as `Authorization: Bearer <key>`. It does not
  follow redirects on authenticated requests, and the key is typed on Muse's own secure page.
- VenStudio makes **one key per worker** (`vsw_...`). A key says which worker is calling, never which job. The job a
  call is about is chosen from the jobs that worker is running right now.
- Muse does not check a key when you save it. The first call (`whoami`, or `GET /api/connector/me`) is the proof.
- Muse can call VenStudio. VenStudio cannot call Muse. So **waking a Muse is still the worker polling the portal plus the
  inbox hook**. The connector wakes nothing.
- There is **no `claim_task`** and **no `submit_result`**. A job is claimed only by the worker polling
  `/api/worker/claim`, and completed only by the worker's own flow: `out/result.json`, then `out/DONE`. Do not look for
  a second way; there is none, on purpose.
- The per-job bridge (`tools/venstudio`, [muse-bridge.md](muse-bridge.md)) is unchanged and keeps working for old and
  new workers. The connector tools do the same things with the same limits.

## Step by step

You need the Workers page (owner account) and a Muse account whose worker shows as ready.

1. Open **Workers**. On the worker's card open **Muse connector**. It shows a status, a short checklist and one
   **Next** line. Do what the Next line says first (for example, get the worker ready).
2. Press **Create connector key**. The key appears **once**, with a **Copy key** button. Copy it now. After you leave the
   page it cannot be shown again; only a hash is stored.
3. Tell your Muse chat, in plain words (replace the host with the one the card shows):

   > I want to add a custom connector. Name: VenStudio Muse 01. Server address: `https://YOUR-HOST`. Authentication:
   > API key, sent as an `Authorization: Bearer` header. Test endpoint: `GET https://YOUR-HOST/api/connector/me`.
   > Open your secure page for me to enter the key. Do not ask me to type the key in this chat.

4. Muse opens its own secure page. Paste the key **there**, not in the chat.
5. Ask Muse: "Call whoami on the VenStudio connector." You should see the worker's name, its readiness and its tasks.
   The card then says **Connected, last used ... ago**. If it still says "Key created, never used", the call did not
   arrive: check the host and that the key was saved.
6. Repeat for **every** worker, with its **own** key. Never reuse a key on another worker.

The values the card shows, in case you set it up by hand:

| Field | Value |
| --- | --- |
| Server address | your portal address, for example `https://studio.example.com` |
| Authentication | API key |
| Key placement | `Authorization: Bearer` |
| Test endpoint | `GET /api/connector/me` |
| MCP URL | `/api/connector/mcp` |
| OpenAPI URL | `/api/connector/openapi.json` (needs the same key) |

## Revoking and rotating

- **Revoke** a key on the same card. It stops working at once and answers like a key that never existed.
- **Rotate**: create a new key, put it into Muse's secure page, call `whoami`, then revoke the old one.
- **A key pasted in a chat is a leaked key.** Revoke it and create a new one.
- Revoking a worker revokes all its connector keys. A live key of a revoked worker is refused with 403.
- A worker can have at most 5 live keys.

## The tools

All tools take JSON arguments. The ones about a job take an optional `task`: a job id, an `MU-` code or a `VS-` code.
It is optional when exactly one task runs on this worker; otherwise it is required and the error lists the candidates.
A job of another worker is a plain 404. Which jobs a tool can reach depends on its tier, see
[What works outside a task](#what-works-outside-a-task). Only `agent-task` jobs are served, the same as the per-job bridge; render and publish jobs of the worker are not visible to the connector.

| Tool | What it does |
| --- | --- |
| `whoami` | The worker, readiness verdict, capabilities and running tasks. Call it first. |
| `list_tasks` | The tasks this worker runs now (`running: true`) and its recent ones of the last 30 days, with codes, status and stage. |
| `get_task` | The portal's record of one task. |
| `get_run` | The run the task belongs to (same as `get-run`). |
| `list_artifacts` | The run's files (same as `list-artifacts`). |
| `get_artifact` | One file by id, text as text, others as base64, up to 512 KB. |
| `get_workspace` | Which artifact holds the kept workspace of the run. |
| `report_progress` | Step of N with a short note (same as `progress`). |
| `report_blocker` | Flag what is in the way (same as `blocker`). |
| `skills_search`, `skills_get`, `skills_versions`, `skills_report_issue` | The skill library (same as the `hermes-*` skill commands). Needs the `hermes-skills` capability. |
| `hermes_ask`, `hermes_answer` | Ask Hermes and fetch the answer. Needs the `hermes-ask` capability. Without a running task `hermes_ask` is a read-only question. |

Both doors use the same code: MCP (`POST /api/connector/mcp`, JSON-RPC `initialize`, `tools/list`, `tools/call`,
`ping`) and a REST twin (`POST /api/connector/tools/<name>` with the arguments as the JSON body). `GET` on those two
returns a JSON 405 with `Allow: POST`.

## What works outside a task

A key belongs to one worker, so a worker with no running task can still be asked about its own work. Three tiers decide
what works without a task. `whoami` (and `GET /api/connector/me`) lists, under `access`, which tools work right now;
`tools/list` and `openapi.json` put the tier at the start of each tool description.

| Tier | Tools | Needs a running task? |
| --- | --- | --- |
| 1, any time | `whoami`, `list_tasks` | No. |
| 1, read only, own data | `get_task`, `get_run`, `list_artifacts`, `get_artifact`, `get_workspace`, `skills_search`, `skills_get`, `skills_versions`, `hermes_answer` | No. |
| 2, read-only question | `hermes_ask` with no running task | No, with its own limits. |
| 3, changes something | `report_progress`, `report_blocker`, `skills_report_issue`, `hermes_ask` inside a task | Yes. Without one the answer is a 409 that says so. |

**Tier 1, own data.** With no `task` and nothing running, a read uses this worker's most recent `agent-task` job. The
answer says which one (`scope.selected` is `latest`, `running` or `named`). A `task` can name a job id, an `MU-` code
or a `VS-` code of a job this worker ran in the last 30 days (at most the newest 50), or runs now. A job of another
worker, a run this worker never ran a job of, and an unknown id are all the same 404. `skills_*` read the shared skill
library, which is not worker data. They are rate limited and audited like every call, but without a running task they
are not recorded as a skill call of any job and pin nothing. `hermes_answer` returns only tickets that this worker
asked (any of its keys, task asks and read-only asks).

**Tier 2, read-only `hermes_ask`.** With no running task, `hermes_ask` is accepted for questions only:

- At most 2000 characters, and no `context` argument. The portal builds the context itself (next point).
- Hermes is given a context pack of at most 8 KB, built only from this worker's own recent jobs: progress events,
  warnings and blockers, the stage history of the run, the last error, skills used, artifact and workspace summaries.
  It is sent between markers as data, with a prompt that says this is a read-only question from that Muse worker
  outside a task, to answer as information only, not to run tools, change anything or reveal secrets.
- A question that asks to act or write (`ubah`, `hapus`, `jalankan`, `render ulang`, `publish`, `approve`, `kirim`,
  `buat task`, `change`, `delete`, `run the ...`, `execute`, `start`, `cancel`, `set`), asks for a secret (token, key,
  password, cookie, secret, credential, env, config) or names another worker (its name or id from the workers table,
  "worker lain", "other worker", "semua worker", "all workers") is refused before anything is stored or sent. The
  refusal has its own `code` (table below).
- At most 20 read-only questions per key per hour and 100 per key per day. The 21st in an hour is `rate_limited`.
  These numbers are starting values (`READ_ONLY_ASK_LIMITS` in `apps/portal/lib/studio/connector-readonly.ts`);
  change them when real use shows what is needed. Tier 1 calls and asks inside a task have their own limits and are
  not touched by this quota. A refused question is not stored and does not use the quota.
- **The call waits for the answer, at most 60 seconds.** `hermes_ask` stores the question, starts the relay to Hermes at
  once (one call, no retry, at most 60 s) and looks at the stored ticket every half second. If Hermes answers in
  time the call returns `status: "answered"` with the `answer`. If not, it returns the error `timeout` (HTTP 504, and an
  MCP `isError` result with the same body) and closes the ticket as `timed_out`, so it can never answer later and
  silently: a late answer from Hermes is dropped. `hermes_answer` with that ticket still works and reports
  `status: "timed_out"` with `code: "timeout"`; the question has to be asked again. If Hermes is not set up or fails
  at once, the call returns `hermes_failed` (502) with the portal's words, without waiting. Inside a running task
  `hermes_ask` is unchanged: it returns a ticket at once and the answer is fetched with `hermes_answer`.
- The answer is stored and returned up to 4000 characters, the marker included. A longer answer is cut and ends with
  `[truncated: the answer was longer than 4000 characters]`; the response (and `hermes_answer`) has `truncated: true`.
- It is stored in `hermes_asks` with `mode = 'read_only'` and no job; the question text is kept there. The audit log
  (`connector.hermes_ask.read_only`) records one row per ask with the key id, the worker id, the time, the question, the
  status (`answered`, `refused`, `timeout` or `failed`), the refusal code when refused, and the first 200 characters
  of the answer. For `sensitive_denied` the audit row keeps only the code and the length of the question, never its text,
  because it may contain the secret it asks for. The portal's job timelines and Muse task threads are not touched, and
  a late answer starts no follow-up attempt.
- **Retention: at least 90 days.** Nothing in the portal prunes `audit_log` or `hermes_asks`, so those rows are kept
  indefinitely and the 90-day minimum is met. If a pruning job is ever added, it must keep 90 days.

Failures of a read-only ask carry a machine-readable `code` next to `error`, in the REST body and in the MCP
`isError` result alike (`{ "ok": false, "code": "...", "error": "..." }`). The message names the category only. It
never repeats the question and never names the other worker or the secret that was refused.

| `code` | HTTP | When |
| --- | --- | --- |
| `read_only_violation` | 422 | The question asks to write, run or act. Nothing changes. |
| `cross_worker_denied` | 403 | The question is about another worker (name, id, "worker lain", "semua worker", "all workers"). |
| `sensitive_denied` | 422 | The question asks for a token, key, cookie, secret or configuration. (Added to the design, which only says "refused".) |
| `rate_limited` | 429 | The key used its 20 questions of the hour or 100 of the day. The same code is on the general connector call cap. |
| `length` | 422 | The question is longer than 2000 characters. |
| `timeout` | 504 | Hermes did not answer within 60 seconds. The ticket is `timed_out`. |
| `hermes_failed` | 502 | Hermes is not set up, busy or failed. The ticket is `failed`. |
| `empty`, `context_not_allowed` | 422 | No question, or a `context` argument outside a task. |

**Another worker's data by id stays a 404.** `get_run`, `get_artifact`, `get_task`, `get_workspace` and `hermes_answer`
with another worker's job, run, artifact or ticket answer the same 404 as an unknown id, not `cross_worker_denied`. A
different code would tell the caller that the id exists. `cross_worker_denied` applies only to `hermes_ask` questions,
where refusing reveals nothing.

The classifier is best effort: a determined caller can rephrase. The real protection is that Hermes only receives this
worker's own data, plus the limits and the audit. A key that leaks can ask twenty questions an hour about one worker's
own recent work, and nothing else. A revoked key loses every tier at once, `whoami` and the Tier 1 reads included: it is
the same fixed 401 as a missing key.

**Tier 3.** Everything that changes something keeps needing a task running on this worker: progress, blockers, skill
issues and a `hermes_ask` with context. The connector still cannot claim or finish a job and cannot wake the worker.
Hermes's answers are data; check them against the artifacts and files.

Example things to say to the Muse chat (Indonesian):

- "Panggil whoami di konektor VenStudio." (shows `access`: which tools work now)
- "Lihat daftar task Muse_01 yang terbaru."
- "Apa progress terakhir video Roblox?"
- "Run terakhir berhenti di stage apa?"
- "Blocker terakhir Muse_01 apa?"
- "Skill graph versi berapa?"
- "Ringkas artifact dan workspace run terakhir."
- Refused on purpose, with the code in brackets: "Ubah status run terakhir jadi done." (`read_only_violation`),
  "Apa progress Muse_02?" (`cross_worker_denied`), "Berapa token API Hermes?" or "Tampilkan cookie." (`sensitive_denied`)

## Limits and safety

- The key is stored as a sha256 hash and shown once. It is never written to the audit log. Every call is audited with
  the worker id and the key id.
- 60 calls per key per minute and 1500 per worker per hour; request bodies up to 256 KB.
- Arguments with school data (belajar.id) are refused, as for `hermes-ask`.
- All 401 answers (no header, malformed key, unknown key, revoked key) have the same body. A worker that is revoked
  gets 403.
- A task asked to cancel refuses writes (progress, blocker, skill reports, asks), as the bridge does.
- Read-only questions to Hermes outside a task have their own limits, see below.
- No redirect is ever sent. `next.config.ts` has none, there is no middleware, and a test fails if that changes.

## How a task learns the connector exists

When the portal hands an `agent-task` to a worker whose connector key was used in the last 14 days, it adds
`connector: true` to the payload the worker receives (not stored). A 0.45.0 worker then adds a short "VenStudio
connector" section to `TASK.md`. Older workers ignore the flag. Nothing else in `TASK.md` changes: the CLI section,
the pre-approval and the "nobody reads your chat" wording stay.

## Not built

- Any way for Muse to claim or complete a job, or to wake a worker.
- Per-office keys. See [plans/office-model.md](plans/office-model.md) (design only).
