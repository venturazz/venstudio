# Agent access: MCP and REST

An outside agent (Hermes) can start one video, follow it and steer it. Two doors lead to the same tools:

- **MCP**: `POST /api/mcp`, JSON-RPC 2.0, stateless, JSON responses. Hermes' `mcp_servers` config uses this.
- **REST**: `POST /api/agent/tools/<name>` with the arguments as JSON, and `GET /api/agent/tools` for the list.

Both check the same key and call the same functions (`apps/portal/lib/studio/agent-mcp.ts` for the rules,
`apps/portal/lib/server/agent-tools.ts` for the database). Production is not changed: `produce_video` goes through
`startRun` with Muse producing the video, so the readiness checks, quality gates, Muse memory and review modes apply as
for a person who clicked New Video.

## What an agent cannot do

There is no approve, publish or cancel tool, and none is planned for the `generate` tier. A person approves and
publishes in the portal. The only decision an agent can make on a run is `steer_run`, a revision note on a video that
waits for review. HTML-design runs stay research only, as before. Nothing is published to YouTube.

## Keys and tiers

A key is a secret like `vsk_...`, shown once. Only its SHA-256 hash is stored.

| Tier | May call |
| --- | --- |
| `read` | `list_channels`, `list_styles`, `run_status`, `run_result` (only runs this key started) |
| `generate` | everything in `read`, plus `produce_video` and `steer_run` |
| `staff` | everything in `generate`; `run_status`, `run_result` and `steer_run` work on any run |

`tools/list` only lists what the key's tier can call. A call above the tier is refused (403 on REST, `isError` on MCP).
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
`review` (`state`, what it waits on, `can_steer`) and `stills_note`.

On MCP, up to four preview stills follow as image content (JPEG, each under 400 KB, all under 1.2 MB; a larger one is
skipped and the text says so). On REST, `stills` lists `download_path` values instead. Those are
`/api/agent/artifacts/<id>` (see below), which the same Bearer key opens.

### GET /api/agent/artifacts/<id>

Streams one still (JPEG or PNG) with its content type, for the key in `Authorization: Bearer ...`. The file must be a
preview still of a run the key may see: its own runs, or any run for a `staff` key. Every other case answers 404 with
the same body (no such file, a file that is not an image, or a still of another key's run), so a key cannot learn
whether a file exists. A missing or bad key is the 401 described above. The portal's `/api/artifacts/<id>` still needs a
browser session and is not for agents.

### steer_run (generate)

`{"code": "VS-0042", "note": "At 0:12 the caption covers the chart. Cut the second stat; keep the bridge footage."}`

Sends one revision from the run's open review item, the same as Revise on the review card: Muse makes the video again
from its last version with your note, and the note joins Muse's memory for this channel and style. At most 1000
characters. Refused with 409 when the run is not waiting for review (the message says what state it is in).

## Error codes

| Where | Code | Meaning |
| --- | --- | --- |
| REST | 401 | No usable key, always the same body. `WWW-Authenticate: Bearer` is set. |
| REST | 403 | The key's tier is too low for this tool. |
| REST | 404 | Unknown tool, unknown channel, a run this key cannot see, or a still it may not fetch. |
| REST | 409 | Idempotency key reused for a different video, or the run is not waiting for review. |
| REST | 413 | Body larger than 256 KB. |
| REST | 422 | Bad arguments (the answer lists each problem), or a style Muse cannot produce. |
| REST | 503 | Muse cannot produce right now: `MUSE_AGENT_TASKS` is off, no ready worker, or the worker is too old. The message gives the reasons. |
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
