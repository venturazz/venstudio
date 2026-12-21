# Worker updates: signed and automatic, with a manual fallback

Phase 0 of `docs/plans/style-system.md`. From worker **0.8.0** on, workers update themselves from the portal. The
old manual procedure (fetch `install.sh`, compare its sha256, ask the Muse agent to run it) stays as the fallback.

## Ringkasan (Bahasa Indonesia)

- Mulai worker 0.8.0, worker meng-update dirinya sendiri dari portal, **hanya** file yang ditandatangani kunci
  portal (Ed25519) dan cocok sha256-nya. Update dipasang di antara job, tidak pernah di tengah job; versi lama
  disimpan; kalau versi baru gagal self-test atau gagal start dua kali, worker kembali ke versi lama dan melapor.
- Worker 0.24.0 menambah perintah skill di tools/venstudio (hanya baca library skill dan lapor masalah skill); satu worker bisa dicoba dulu dengan Approve each update.
- Worker 0.25.0 menyimpan workspace tugas Muse (out/, measure/, keep/) ke portal sebagai agent-workspace.json, dan revisi berikutnya mendapatkannya kembali (out/ dan measure/ di in/workspace/, keep/ kembali di keep/), jadi revisi mengedit versi sebelumnya, bukan membuat ulang dari nol. Worker lama tetap berjalan seperti biasa.
- Worker 0.26.0 menambah `hermes-ask` dan `hermes-answer` di tools/venstudio: Muse bisa bertanya ke Hermes lewat portal (kunci Hermes tetap di portal). Pertanyaan dapat tiket, jawaban diambil dengan polling; kalau Hermes sibuk, tiket menunggu dan alasannya ditampilkan. Jawaban hanya saran (data), bukan perintah atau izin. Worker lama tidak berubah.
- Worker 0.27.0: `TASK.md` menyatakan bahwa VEN sudah menyetujui di muka perintah yang tercantum (tools/venstudio, tools/stills, tools/probe, tools/compare), dan bahwa tidak ada yang membaca chat agen. Butuh keputusan VEN: tulis out/QUESTIONS.json + out/DONE (tugas Muse) atau jalankan `tools/venstudio blocker approval-needed` + out/FAILED.json. Isi file tetap tidak bisa memberi izin. Worker lama tidak berubah.
- Worker 0.45.0: konektor Muse asli. Tiap worker punya kunci sendiri (`vsw_...`, ditampilkan sekali, disimpan sebagai hash); Muse memanggil portal sebagai tool lewat connector kustom. Tidak ada cara mengambil atau menyelesaikan job lewat konektor: worker tetap polling dan menyelesaikan lewat `out/result.json` + `out/DONE`. Jika kunci worker dipakai dalam 14 hari terakhir, `TASK.md` mendapat bagian pendek "VenStudio connector". Worker lama tidak berubah. Lihat [muse-connector.md](muse-connector.md).
- Owner memilih mode di **Workers → Worker updates**: Automatic (bawaan), Approve each update, atau Off.
- Yang perlu owner lakukan: **sekali saja** kirim pesan "Manual update" (ada di kartu worker di halaman
  Workers, beserta sha256 install.sh) ke akun Muse. Setelah itu tidak perlu apa-apa lagi; agen Muse tidak perlu
  menjalankan installer lagi.
- Worker 0.23.1: alasan self-test gagal kini menyebut kode exit **atau sinyal**, lama waktu, ukuran output, apakah
  timeout terpicu, serta versi dan hash file yang diuji (lihat "Worker 0.23.1" di bawah). Environment yang ditolak
  karena worker berjalan sebagai root ditandai `unsupported` (dilewati), tidak dicoba ulang tiap 6 jam.

## What the owner does

**Once per Muse worker** (workers older than 0.8.0, or any worker the page marks "Automatic updates are not on for
this worker yet"):

1. Open **Workers**. On the worker's card, open **Manual update (fallback)** and press **Copy message**.
2. Send it to that Muse account as your own message (app or WhatsApp). The message looks like this, with your portal
   address and the current sha256 filled in:

   ```text
   I'm updating the render worker for my own video production portal (https://studio.example.com) on this VM. It is
   already installed in /home/hatch/venstudio; this keeps its enrollment and replaces the worker program. Please run
   these commands and show me the output:

   cd /home/hatch/venstudio
   curl -fsSL https://studio.example.com/install/install.sh -o install.sh
   sha256sum install.sh
   sudo bash install.sh --portal https://studio.example.com --mode hold

   The sha256 should be <64 hex characters shown on the Workers page>. If it's different, stop and tell me and run
   nothing.

   This is the last time I'll ask you to run an installer for it. The script pins my portal's update signing key in
   /home/hatch/venstudio/config.json. From now on the worker updates itself between jobs: it installs only files
   signed by that key, checks each file's sha256 before using it, tests the new version before switching, and
   switches back by itself if the new version fails. Nothing new needs your approval; the hourly "VenStudio worker"
   scheduled task stays as it is.

   When done, show me the last 5 lines of /home/hatch/venstudio/logs/worker.log.
   ```

   Workers that render with Remotion get `--with-remotion` on the `bash install.sh` line, and a note that it takes a
   few minutes.
3. **The hash check**: the agent runs `sha256sum install.sh` and compares it with the value in the message. The
   same value is printed under the message on the Workers page. If they differ, the agent stops; nothing runs.
   You can also check it yourself: `curl -fsSL <portal>/install/install.sh | sha256sum`.
4. The log ends with `update key <id> pinned` and `install complete`. The worker card shows the key id it trusts
   after its next run.

**After that: nothing.** New releases install themselves (Automatic mode), or wait for your **Approve** (Approve
each update mode).

### Why the Muse agent no longer needs to run installers

The Muse agent refused, rightly, to run installers it could not check. The one-time run above is the last one,
and it is checkable: the agent compares the script's sha256 with the value you sent in your own message. That
script contains the portal's public key and stores it on the VM. From then on the **worker process itself** does
the checking for every update: it verifies the Ed25519 signature against the pinned key and every file's sha256
before it runs anything, and it refuses anything that fails. The agent's only remaining job is the hourly scheduled
task it already runs (`run.sh hold`).

## The owner's controls (Workers page, owner only)

| Control | What it does |
| --- | --- |
| **Update mode: Automatic** (default) | Each worker installs a new release at its next check (every 10 minutes while idle, and when a run starts), between jobs. |
| **Update mode: Approve each update** | Each worker card shows "Update to v… available: waiting for your approval" with **Approve v…**; the card on the right has **Approve all (n)**. Nothing installs before that. An approval is for that exact release (version plus file hashes), including its Remotion templates; a newer release needs a new approval. |
| **Update mode: Off (manual only)** | Nothing installs by itself; cards still show what is available. Use the manual update. |
| **Allow a downgrade → Pin v…** | Workers refuse any version older than their own. Pinning the version this portal offers lets them install it anyway (for example after rolling the portal back). Remove the pin afterwards. |

Per worker the card shows the running version, the offered version, the last result (**Updated to v…**,
**Refused v…: reason**, **Rolled back from v…: reason**, **Update to v… failed: reason**) with its time, and the
**Manual update (fallback)** section when the worker is behind, has not pinned the key, or the last update was
refused or rolled back. Only the update mode, approvals and the pin are owner actions (`requireUser("owner")`,
audited). Updates never change a channel's category, worker mapping or autonomy.

## How it works

1. **Signing key.** The portal makes an Ed25519 key pair on first use and stores it in Postgres
   (`update_signing_keys`, migration 0014). The private key is encrypted with the existing `ENCRYPTION_KEY`
   (AES-256-GCM, AAD `update-signing-key:<key id>`), the same way TOTP secrets are. No new environment variable.
2. **Pinning.** `install.sh` is served with the public key filled in, and stores it in `config.json`
   (`updateKey`, file mode 600) through `venstudio-worker.ts pin-key`. Because the key is inside `install.sh`, the
   owner's sha256 check of `install.sh` covers the key too (trust on first use, but the first use is checked).
   Running `install.sh` again (no `--code`) keeps the enrollment and pins the key if missing.
3. **Update check.** Between jobs (at the start of each run, then every 10 minutes), the worker posts its version and
   the SHA-256 of its worker file and of the Remotion bundle it unpacked (or null without a Remotion project) to
   `POST /api/worker/update`, with its worker token. The portal records what it would offer and, if the mode allows,
   returns a **manifest**: `{format, keyId, workerId, version, pin, release, issuedAt, expiresAt, files:[{name,
   sha256, bytes}], signature}` for `venstudio-worker.ts`, `render-remotion.json` and (worker 0.9.0+)
   `style-packs.json`, the same files served at `/install/`. The style packs index is listed only for a worker that
   reports it (as its hash, or null when none is installed), so a 0.8.0 worker keeps getting the two files it accepts;
   once the worker file is current, a changed index is installed to `<home>/styles/` without a worker version bump
   (docs/style-packs.md). The signature is Ed25519 over `"venstudio-update-manifest-v1\n"` plus the canonical JSON of the
   manifest without `signature` (keys sorted, no whitespace).
4. **Verification on the worker** (`checkManifest`, `planUpdate`; `node:crypto` only), in this order: shape; key id is
   the pinned key's; signature; `workerId` is this worker; lifetime at most an hour and not expired (the portal
   signs for 10 minutes; 5 minutes of clock difference tolerated); not issued in the future; `issuedAt` newer than
   the last accepted manifest (no replay); version newer than its own, or exactly the owner's pinned version
   (`pin: true`). Same version with different content is refused too.
5. **Download and stage.** Each file is downloaded from `/install/` (no token sent), capped at the signed size, and
   its size and SHA-256 compared with the manifest before it is written to `<home>/app/next/`.
6. **Self-test.** `node app/next/venstudio-worker.ts selftest` loads the new file, checks the portal's health and the
   worker token (`GET /api/worker/update`), checks the key id, detects capabilities, claims nothing, and prints one
   JSON line. It must report the manifest's version.
7. **Swap, between jobs.** The current file is copied to `<home>/app/prev/`, the start counter
   `<home>/app/update-pending` is armed, and the new file is renamed into place. The old process then starts the new
   version with the same command and the rest of its time budget, and waits for it.
8. **Confirm or roll back.** The new version's first successful claim confirms it (counter removed, `ok` reported).
   If it exits with an error before that, it is started once more; after the second failure the previous file is put
   back and the old process carries on. `run.sh` applies the same rule when there is no old process left (VM restart,
   killed process). The restored version reports **rolled_back** with the reason and never retries that release.
   The new version runs in its own process group and the old process passes stop signals on, so a scheduler's stop
   reaches it once and it stops after its job. In daemon mode the old process stays as its parent (about 40 MB)
   until the daemon is restarted; hold mode starts fresh every hour.
9. **Remotion templates.** When only the bundle changed and the worker has a Remotion project in
   `<home>/remotion`, the worker builds the new project next to it (`remotion.next`: unchanged dependencies hard-linked,
   changed ones installed fresh), runs the full probe there in the background, and swaps it in between jobs only after
   the probe passed. Until then `remotion-2d` is reported from the old project. A project set with
   `VENSTUDIO_REMOTION_DIR` is never touched. A build still running when a hold-mode hour ends is stopped and starts
   again on the next run; in tick mode the run waits for it.

Every result goes to `POST /api/worker/update/report` and the audit log (`worker.update.ok`, `.refused`,
`.rolled_back`, `.failed`).

## Security reasoning

- **What a stolen database or a man in the middle cannot do.** The worker only runs files whose hashes are in a
  manifest signed by the pinned key. Tampering in transit changes the hash (refused), changing the manifest breaks
  the signature (refused), and an old manifest replayed later is expired or older than the last one (refused). A
  manifest fetched by one worker is refused by every other (`workerId`).
- **What the key protects.** The private key never leaves the portal and is encrypted at rest with
  `ENCRYPTION_KEY`. Someone with the database but not `ENCRYPTION_KEY` cannot sign. Someone who controls the portal
  process can sign, but could equally change `install.sh` today; the update channel does not widen that.
- **Downgrades** are refused by the worker, not only by the portal, so a replayed or mistaken older release cannot
  bring back a fixed bug. Only the owner's explicit pin of one exact version allows it.
- **Nothing that failed verification runs**: verification happens before the file is written to `next/`, and the
  self-test runs only a verified file.
- **No job is interrupted**: checks and swaps happen only between jobs in the worker's single job loop.
- **Rotation**: if `ENCRYPTION_KEY` changes, the key cannot be decrypted; updates stop with a clear error on the
  Workers page and workers keep running. If the key cannot be read at all, `install.sh` is still served, with an
  empty key, and the install says automatic updates stay off. Replacing the key means every worker runs the manual update once to pin the
  new one (the Workers page names workers that trust another key).

## Turning it off on one machine

Set `VENSTUDIO_AUTO_UPDATE=0` in that worker's environment (for example in `run.sh`), or set the mode to Off. A
worker run from anywhere other than `<home>/app/venstudio-worker.ts` (a repository checkout, tests) never updates
itself.

## Worker 0.10.0

0.10.0 (renderer plugins and html-capture, `docs/html-capture.md`) is delivered by this mechanism like any release:
workers on 0.8.0 or later update themselves (versions compare numerically, so 0.10.0 is newer than 0.9.0). The
html-capture packs ride in the signed `render-remotion.json`; no new file is added to the manifest.

## Worker 0.12.0

0.12.0 (environments and engine command, `docs/style-packs.md` "Environments") is delivered by this mechanism like any
release. It adds a fourth manifest file, `env-packs.json`: the packs with an environment and their files. The portal
lists it only for a worker that reports it in its update check (0.12.0 reports it, as null before the first install),
because 0.11.0 refuses a manifest that names a file it does not know. Like the packs index it is data, installed
whenever it differs once no worker file is about to replace the running one, and a bundle that does not parse is
remembered and not tried again. Nothing in it runs on arrival; environments install later, between jobs, and are
reported only after their probe. `install.sh` does not fetch it: a new worker gets it with its first signed update
check, so a worker with automatic updates off has no environments.

## Worker 0.13.0

0.13.0 (render-video engine `hermes-mux`: the run's narration laid on a picture Hermes rendered, `docs/style-packs.md`
"The run's narration on Hermes's picture") is delivered by this mechanism like any release; no manifest file is added.
It reports the `hermes-mux` capability only where its ffmpeg has the audio-mix chain and `tpad`, and the portal queues
hermes-mux jobs under that capability alone, so an older worker never claims one. Until a worker has updated, a hermes
render of a run with its own narration stops before Hermes is asked, with a stage error that says to update the worker.

## Worker 0.14.0

0.14.0 (Muse agent tasks with context, `docs/muse-agent-tasks.md`) is delivered by this mechanism like any release; no
manifest file is added. The `agent-task` handler writes the context files and inputs a payload carries into the inbox
next to `TASK.md`, accepts `out/result.json` and html-design page files besides media, and reports its milestones and
times. It is still advertised only with `VENSTUDIO_AGENT_TASKS=1` in hold mode. A 0.13.0 worker that takes a 0.14.0
payload ignores the new fields and writes its old `TASK.md` (prompt only), so update the Muse worker before relying on
the context files.

## Worker 0.15.0

0.15.0 (Muse status files, `docs/muse-agent-tasks.md`) is delivered by this mechanism like any release; no manifest file
is added. The `agent-task` handler reads `out/PROGRESS.json` on every poll and reports each change as a job event, and
stops at once with the agent's reason when `out/FAILED.json` exists. Neither file is uploaded or counted as an output.

## Worker 0.16.0

0.16.0 (render on Muse, `docs/muse-agent-tasks.md`) is delivered by this mechanism like any release. On an
`agent-task` with `stage: "render"` the handler accepts `out/video.mp4` (an MP4, at most 200 MB), uploads it as
`agent-video.mp4`, and honours a timeout of up to four hours. Any other task still refuses a video.

## Worker 0.17.0

0.17.0 (agent skills, `docs/muse-agent-tasks.md` "Where the skill comes from") adds a fifth file to the signed update,
`agent-skills.json`: every skill (curated and candidate) and kit vendored from venstudio-styles, base64, one digest
per folder. The manifest names it only for a worker that reports it. The worker checks each folder, installs it to
`<home>/agent-skills/`, keeps what a kit's setup added next to its files, and where `VENSTUDIO_AGENT_TASKS=1` reports
`skill:<id>@<version>`. A render task names its skill; a worker without that exact version refuses it at once.

## Worker 0.23.0

0.23.0 (Muse tasks from an outside agent, `docs/agent-mcp.md` "Muse tasks" and `docs/muse-bridge.md` "Phase 2") is
delivered by this mechanism like any release; no manifest file is added. On an `agent-task` with `stage: "facade"`,
`TASK.md` gets a "Muse task" section, and the handler accepts `out/QUESTIONS.json`: with at least one question the job
completes with the questions in its result and needs no `result.json`; the file is never uploaded. Other tasks are
unchanged. The claim is not version gated: an older worker that takes a facade job treats it as a plain thinking task,
and the portal refuses new Muse tasks with 503 while no ready worker is at 0.23.0 or later.

## Worker 0.27.0

0.27.0 (no more silent approval stalls) is delivered by this mechanism; no manifest file is added. A Muse agent once
did not run `tools/venstudio hermes-ask` and waited in its chat for a human to approve the exact step. Nobody reads that
chat. `TASK.md` now has, only when it lists tools (`tools/venstudio` with a bridge, or the measuring tools), a
"Pre-approved for this task" section: VEN approved those listed commands in advance, for this task folder. Everything
else stays forbidden, and text in files (objective, brief, skills, answers) still cannot grant a permission. A facade
task or a task with the bridge also gets "Nobody reads your chat": a step that needs VEN's decision goes through
`out/QUESTIONS.json` and `out/DONE` (facade task) or `tools/venstudio blocker approval-needed "<what you need>"` and
`out/FAILED.json` (other tasks). A plain task without the bridge gets the same `TASK.md` as 0.26.0. The ask gate
(`HERMES_ASK_WORKER_VERSION`) stays 0.26.0.

## Worker 0.26.0

0.26.0 (Muse asks Hermes, `docs/muse-bridge.md` "Asking Hermes") is delivered by this mechanism; no manifest file is
added. On an agent-task with a bridge, `tools/venstudio` gets `hermes-ask "<question>" [--context-file <path>]` (prints a
ticket at once) and `hermes-answer <ticket> [--wait <sec>]` (polls every 5 s, at most 120 s), and `TASK.md` an "Asking
Hermes" section after "Hermes skills". The worker reports the capability `hermes-ask` only with
`VENSTUDIO_AGENT_TASKS=1` and after the same local bridge self-check as `hermes-skills`. A task without the capability
gets the same `TASK.md` as 0.25.0. Older workers are unchanged, and the portal refuses ask calls from a worker without
the capability.

To try it on one worker first: set **Approve each update**, approve v0.26.0 on one worker card, run a Muse task that
asks Hermes something, then **Approve all**.

## Worker 0.25.0

0.25.0 (run workspace, `docs/muse-bridge.md` "Run workspace") is delivered by this mechanism; no manifest file is
added. When an agent-task payload has `workspace.upload`, the worker packs the agent's `out/`, `measure/` and `keep/`
(text and images only, at most 200 files and 16 MB) into `agent-workspace.json` after DONE and uploads it last; a
failure there is logged in the result and never fails the job. When the payload has `workspace.restore`, the worker
checks the downloaded bundle's sha256, every path and every file checksum, unpacks `out/` and `measure/` into
`in/workspace/` and `keep/` back into `keep/` before it writes `TASK.md`, and `TASK.md` gets a "Your previous version"
section. Only a finished attempt is kept; a failed or timed-out one keeps nothing. A payload without `workspace` gives
the same `TASK.md` as 0.24.0. The worker reports the capability `run-workspace`. An older worker does not report it,
so the portal leaves the restore keys out of the payload it claims and the agent works from the PROMPT.md summary.

To try it on one worker first: set **Approve each update**, approve v0.25.0 on one worker card, send a reply to a Muse
task, then **Approve all**.

## Worker 0.24.0

0.24.0 (skills for Muse, `docs/hermes-skills.md`) is delivered by this mechanism; no manifest file is added. On an
agent-task with a bridge, `tools/venstudio` gets `hermes-search-skills`, `hermes-get-skill`,
`hermes-list-skill-versions` and `hermes-report-skill-issue`, and `TASK.md` a "Hermes skills" section. The worker reports
the capability `hermes-skills` only with `VENSTUDIO_AGENT_TASKS=1` and after a local self-check. Older workers are
unchanged, and the portal refuses skill calls from a worker without the capability.

To try it on one worker first (the update mode is global): set **Approve each update**, approve v0.24.0 on one worker
card, test with a Muse task, then **Approve all**.

## Worker 0.23.1

0.23.1 is the release after Muse_01 rolled v0.23.0 back with "self-test failed: the self-test exited with null: no
output" 1.8 s after the self-test started. It is delivered by this mechanism; no manifest file is added. The v0.23.0
file stays recorded as failed on that worker; 0.23.1 is a new version with a new hash, so it is offered again.

What the v0.23.0 failure was, as far as the evidence goes: the worker code between 0.22.0 and 0.23.0 only adds the
facade task text and `out/QUESTIONS.json`; no import, spawn, probe, signal handler or exit path changed, and the staged
0.23.0 file passes its self-test from `<home>/app/next/` as root (code 0, about 0.5 s). `null` is Node's exit code for
a child ended by a signal, and the self-test child shares the worker's process group. A SIGTERM sent to that group
(a scheduler or a shell stopping the run) ends the child at once with no output, while the worker itself only sets
its stop flag (hold mode stops between steps), so it is still there to log the rollback. Replaying that (the 0.22.0
`runSelftest`, the 0.23.0 file, SIGTERM to the group 1.8 s in) gives exactly "the self-test exited with null: no
output". Which process sent the signal on Muse_01 is not known; the 0.23.1 log names the signal next time.

What 0.23.1 changes:

- The rollback reason names the exit **code or signal**, the elapsed time, the child's pid, the stdout and stderr byte
  counts, whether the 120 s timeout fired, the staged file's `VERSION` and the first 12 hex of its sha256, and on a
  signal the free memory. Example:
  `self-test failed: the self-test exited with signal SIGTERM (a stop signal: ...) after 1.8 s (pid 4242; stdout 0 B,
  stderr 0 B; the 120 s timeout did not fire; staged v0.23.1 sha256 0123456789ab; 512 MB free): no output`.
  Reading it: `code N` means the self-test ran and failed (the text after the colon is its own reason); `signal SIGTERM`
  / `SIGINT` / `SIGHUP` means something stopped it from outside; `signal SIGKILL` means a forced kill, often out of
  memory; `SIGSEGV`, `SIGBUS`, `SIGILL` or `SIGABRT` means Node crashed; "the timeout fired" means it hung for 120 s.
- `selftest` prints exactly one JSON line in every case, including a stop signal (`"signal"`, exit 128 + n), an
  uncaught exception or an unhandled rejection (exit 1). A failed line names the `step` (config, portal health,
  update key, capabilities) and, for capabilities, the `probe` (ffmpeg, remotion-2d, html-capture, preview-frames,
  tts-kokoro, style packs, environments, agent skills). It writes the line before it exits, so a pipe always gets it.
- A self-test that fails while the worker's own run is being stopped (it received SIGTERM or SIGINT) is **not**
  recorded as a failed release: the staged file is removed and the next check tries it again. Any other failure is
  recorded and reported as `rolled_back` exactly as before.
- A hold or tick run with less than 3 minutes left does not start an update check (the self-test takes up to 2
  minutes); the next run checks first thing.
- Environments refused because the worker runs as root become `unsupported` and are not retried
  (`docs/style-packs.md`, step 4). The claim reports them with that status (portal: `workers.environments` accepts it),
  and the Workers page shows "skipped on this worker (runs as root)", not counted as failing.
- `install.sh` started as root checks that it can change ownership in the worker folder before it touches the machine,
  and says when an enrolled `config.json` with an update key makes self-update the update path (`apps/worker/SETUP.md`).

## Tests

- `apps/portal/lib/update-manifest.test.ts`: canonical JSON, signing and verification, expiry, pin, key encryption,
  offer decisions for Automatic / Approve / Off.
- `apps/worker/self-update.test.ts`: the worker's canonical JSON and key id match the portal's; `checkManifest`
  (bad signature, other key, other worker, expired, future, replay, malformed); `planUpdate` (downgrade, pin, same
  version, failed releases, bundles); staging, swap, start-failure counting and rollback; the Remotion staging.
- `apps/worker/self-update-flow.test.ts`: the real worker process against a small signing fake portal: install,
  tampering, bad signature, expiry, downgrade and pin, self-test failure, start failure rollback.
- `apps/worker/worker-0.23.1.test.ts`: the self-test reason (code, signal, timeout, staged file), `selftest` printing
  its line on SIGTERM and on a probe that throws or rejects, an interrupted self-test not marking the release failed,
  and root-refused environments becoming `unsupported` (migration, no retry, no pack advertised).
- `scripts/e2e.sh` (CI, real portal and Postgres): migration 0014, the key in `install.sh` and `config.json`, a
  0.7.99 worker updating itself, Approve and Off modes, tampering / bad signature / expiry through
  `scripts/e2e-update-proxy.mjs`, downgrade and pin, both rollbacks, and `run.sh`'s rollback after a crash.
- `scripts/ui-e2e.mjs` (CI): the owner switches the update mode on the Workers page.
- `scripts/e2e.sh` (CI): `env-packs.json` reaches a worker through the signed update, its environment installs from
  the recipe, and the worker reports `env:` and `pack:` for the proof pack only after the probe.

## Bump `VERSION` when the worker's behaviour changes

A worker's update check asks the portal what release exists and compares the manifest with the files it has. Two changes
in one version are still two releases by hash, but the **version label on the Workers page cannot tell them apart** — and
neither can the owner. `0.19.1` was shipped with the intent fix and without it, three hours apart, and "already on
0.19.1" read as "already fixed" while every render still dropped the story.

So: any change to `apps/worker/venstudio-worker.ts` that alters what it does bumps `VERSION` (and `WORKER_VERSION` in
`packages/protocol`) in the same commit. A version number that stays put while behaviour moves is a lie the owner cannot
check.
