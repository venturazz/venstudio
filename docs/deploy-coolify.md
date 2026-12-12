# Deploy VenStudio on Coolify

Uses `docker-compose.coolify.yml` in the repository root: Postgres + the portal. Coolify's proxy provides the
domain and HTTPS.

## 1. Add the app

1. **Sources → + Add → GitHub App**, install it on `venturazz/venstudio` (one time).
2. Project → **+ New → Private Repository (with GitHub App)** → `venstudio`, branch `feat/portal-foundation`.
3. **Build Pack:** Docker Compose · **Base Directory:** `/` · **Docker Compose Location:** `/docker-compose.coolify.yml`.

## 2. Domain

Set the `portal` service domain to `https://studio.yourdomain.com:3000` (the `:3000` is the container port; visitors
don't type it). Point the DNS A record at the server. No domain for `db`.

## 3. Environment variables

Open **Environment Variables**. If the list is empty, click **Reload Compose File** (or save the General settings)
so Coolify reads the file again. Then fill in:

| Variable | Value | How to make it |
|---|---|---|
| `APP_URL` | `https://studio.yourdomain.com` | Your domain, **without** `:3000` and without `/` at the end |
| `POSTGRES_PASSWORD` | random | `openssl rand -hex 16` |
| `ENCRYPTION_KEY` | random, **back it up** | `openssl rand -base64 32` (44 characters) or `openssl rand -hex 32` (64 characters) |
| `SETUP_TOKEN` | random | `openssl rand -hex 16` |
| `NINEROUTER_BASE_URL` | recommended (with the key) | `http://host.docker.internal:20128` if 9router runs on the same server outside Coolify |
| `NINEROUTER_API_KEY` | recommended | your 9router key |
| `KOKORO_BASE_URL` | optional override | Leave empty. The studio finds Kokoro through 9router and Hermes using `NINEROUTER_*` and `HERMES_*`. Set it (e.g. `http://kokoro:8880`, see below) only to force your own Kokoro server to be tried first |
| `KOKORO_API_KEY` | optional override | Only if your Kokoro server asks for a key |
| `KOKORO_MODEL` | optional override | `kokoro` |
| `KOKORO_VOICE` | optional override | `af_heart` (a US English voice). Also picks the English voice among the Kokoro voices 9router lists |
| `TTS_BACKUP` | optional | `hermes-capcut` (default): the last voice fallback is Hermes' CapCut workflow. Voice order: your Kokoro override (if set), Kokoro through 9router, Hermes asked for Kokoro, then CapCut. `off` removes the CapCut step |
| `HERMES_IMAGE_PROVIDER_ORDER` | optional override | Providers Hermes should try first for images, e.g. `cloudflare,qwen,minimax`. Also the list of provider names the portal records as is. Any other name, and every name when this is empty, is stored as `unlisted-<name>` and needs owner confirmation in Settings. While this is unset, confirming `cloudflare` in Settings does not clear `unlisted-cloudflare`; confirm that name too |
| `HERMES_MEDIA_ORIGINS` | optional override | Extra origins (scheme, host, port) Hermes serves generated files from, e.g. `http://hermes-files:8000`. Needed only if file URLs differ from `HERMES_BASE_URL`. Exact match, first request only. The first request may use plain http and private hosts, so list only origins you control |
| `HERMES_MAX_CONCURRENCY` | optional override | Hermes model turns the portal runs at once, 1 (default) to 8. Every Hermes caller shares this gate, and a 429 or 503 from Hermes pauses all of them until `Retry-After`. Raise only if your Hermes takes parallel turns |
| `MUSE_AGENT_TASKS` | optional | `0` (default). `1` allows Muse agent tasks: the last picture fallback and the test on the Workers page (`docs/muse-agent-tasks.md`) |
| `MUSE_OVERFLOW` | optional | `1` (default). With `MUSE_AGENT_TASKS=1`, idea, research, script and storyboard go to a ready Muse worker when Hermes is busy or its gate is full. `0` always waits for Hermes |
| `MUSE_STALL_MINUTES` | optional | unset (default): a running Muse task with no step or note for 15 min (30 for a page, 60 for a produce task, 90 for a render) gets a warning on its job and run page. A number replaces all four. Nothing is cancelled (`docs/muse-bridge.md`) |
| `SKILL_VOICE` | optional | `studio` (default): a Hermes skill that could voice itself (`stick-figure`, `zach-d-films`) still gets the run's voice stage, so the narration is made by the studio (Kokoro on a worker first) and a worker lays it on Hermes's picture (needs a `hermes-mux` worker, 0.13.0+). `skill`: the skill records its own voice inside the render, as before |

### Kokoro server (example, verify before relying on it)

Kokoro is not part of this compose file. One way to run it is as its own Coolify app from a Kokoro-FastAPI image
(an OpenAI-compatible server). This is an example to check against the project's own instructions, not a tested recipe:

```yaml
services:
  kokoro:
    image: ghcr.io/remsky/kokoro-fastapi-cpu:latest   # verify the image name and tag
    restart: unless-stopped
    networks:
      - coolify
networks:
  coolify:
    external: true
```

Give it no public domain. The portal reaches it at `http://kokoro:8880` (the usual Kokoro-FastAPI port; verify). Only
English voices are treated as verified. Other languages show a warning, and the portal asks Hermes to use CapCut when Kokoro does not cover a language.

Only `NINEROUTER_*` and `HERMES_*` (plus the four required rows above) are recommended. Without 9router the studio still works through Hermes (voice falls to Hermes Kokoro, then CapCut; images go to Hermes `image_gen`). Everything else in the table is an
optional override: the studio finds Kokoro, image models and Hermes skills by itself.

Run the `openssl` commands in **Servers → your server → Terminal** (or over SSH). If the list still doesn't show a
variable, add it yourself with **+ Add** using exactly the name above.

Don't change `POSTGRES_PASSWORD` after the first deploy: the database keeps the first one.

## 4. Allow long video uploads (once per server)

Coolify's Traefik proxy stops requests after 60 seconds by default. In **Servers → your server → Proxy**, add to the
`traefik` `command:` list, then **Save** and **Restart Proxy**:

```yaml
      - '--entrypoints.https.transport.respondingTimeouts.readTimeout=30m'
      - '--entrypoints.https.transport.respondingTimeouts.writeTimeout=30m'
      - '--entrypoints.https.transport.respondingTimeouts.idleTimeout=30m'
```

## 5. Deploy and create the owner

1. **Deploy**. `https://studio.yourdomain.com/api/health` should show `{"ok":true}`.
2. Open `/setup`, paste `SETUP_TOKEN`, create your account, then turn on two-factor in **Settings**.
   The setup page locks once the owner exists.
3. Studio capabilities: open **Settings**, press **Scan now** on the Studio capabilities card (it can take up to two
   minutes), and read the map. Voice and Images should show an executor. Then confirm each provider's terms under Asset
   providers once the first assets exist.

## Troubleshooting

| Problem | Fix |
|---|---|
| Deploy refuses to start, mentions a required variable | Fill in `APP_URL`, `POSTGRES_PASSWORD` and `ENCRYPTION_KEY`. |
| `/api/health` shows `{"ok":false}` | Read the **portal** logs; the message names the wrong variable. |
| Logs: `ENCRYPTION_KEY must be 32 random bytes` | Make a new key with one of the two commands above and redeploy. |
| Logs: password authentication failed | `POSTGRES_PASSWORD` was changed after the first deploy. Set it back, or (only if there's no data yet) delete the `venstudio-db` volume and redeploy. |
| Video uploads fail after ~1 minute | Step 4 wasn't applied or the proxy wasn't restarted. |
