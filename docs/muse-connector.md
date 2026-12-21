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
A job of another worker, or one that is not running, is a plain 404. Only `agent-task` jobs are served, the same as the per-job bridge; render and publish jobs of the worker are not visible to the connector.

| Tool | What it does |
| --- | --- |
| `whoami` | The worker, readiness verdict, capabilities and running tasks. Call it first. |
| `list_tasks` | The tasks this worker runs now, with codes and stage. |
| `get_task` | The portal's record of one task. |
| `get_run` | The run the task belongs to (same as `get-run`). |
| `list_artifacts` | The run's files (same as `list-artifacts`). |
| `get_artifact` | One file by id, text as text, others as base64, up to 512 KB. |
| `get_workspace` | Which artifact holds the kept workspace of the run. |
| `report_progress` | Step of N with a short note (same as `progress`). |
| `report_blocker` | Flag what is in the way (same as `blocker`). |
| `skills_search`, `skills_get`, `skills_versions`, `skills_report_issue` | The skill library (same as the `hermes-*` skill commands). Needs the `hermes-skills` capability. |
| `hermes_ask`, `hermes_answer` | Ask Hermes and fetch the answer. Needs the `hermes-ask` capability. |

Both doors use the same code: MCP (`POST /api/connector/mcp`, JSON-RPC `initialize`, `tools/list`, `tools/call`,
`ping`) and a REST twin (`POST /api/connector/tools/<name>` with the arguments as the JSON body). `GET` on those two
returns a JSON 405 with `Allow: POST`.

## Limits and safety

- The key is stored as a sha256 hash and shown once. It is never written to the audit log. Every call is audited with
  the worker id and the key id.
- 60 calls per key per minute and 1500 per worker per hour; request bodies up to 256 KB.
- Arguments with school data (belajar.id) are refused, as for `hermes-ask`.
- All 401 answers (no header, malformed key, unknown key, revoked key) have the same body. A worker that is revoked
  gets 403.
- A task asked to cancel refuses writes (progress, blocker, skill reports, asks), as the bridge does.
- No redirect is ever sent. `next.config.ts` has none, there is no middleware, and a test fails if that changes.

## How a task learns the connector exists

When the portal hands an `agent-task` to a worker whose connector key was used in the last 14 days, it adds
`connector: true` to the payload the worker receives (not stored). A 0.45.0 worker then adds a short "VenStudio
connector" section to `TASK.md`. Older workers ignore the flag. Nothing else in `TASK.md` changes: the CLI section,
the pre-approval and the "nobody reads your chat" wording stay.

## Not built

- Any way for Muse to claim or complete a job, or to wake a worker.
- Per-office keys. See [plans/office-model.md](plans/office-model.md) (design only).
