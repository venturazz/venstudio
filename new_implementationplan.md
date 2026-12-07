# new_implementationplan.md — VenStudio: agen yang menjalankan video, dari awal sampai akhir

Status: 7 Desember 2026. Catatan ini merangkum **semua** yang sudah dibahas dan diperiksa bersama, plus apa yang
sudah diterapkan dan apa yang belum. Ditujukan sebagai serah-terima ke Kiro.

Repositori: `venturazz/venstudio`. Branch kerja: `feat/agent-run-end-to-end` (dari `origin/feat/portal-foundation`).

---

## 0. Ringkasan eksekutif (Bahasa Indonesia)

Tujuan pemilik: **website otomatisasi yang mengatur worker untuk membuat video dan mengunggahnya ke YouTube.**

Kesimpulan utama: **VenStudio sudah menjadi website itu.** Yang salah bukan pilihan repo, dan bukan upload YouTube.

1. **Upload YouTube belum dibangun** — `docs/architecture-autonomous-studio.md`: `| upload | Phase 5, not built |`.
   Pemilik menyatakan ini **bukan** kendala besarnya.
2. **Kendala sebenarnya: video tidak sebagus di Hermes dengan skill yang sama**, karena Muse hanya menerima satu
   tugas sempit, bukan menjalankan alur sebagai agent. Ini terukur, dan sudah punya perbaikan yang tertulis di
   aturan repo sendiri.
3. **Konsep yang disetujui:** Muse menjalankan sebuah video dari awal sampai akhir sebagai **agent**; Hermes
   **membekali** (skill + tool), bukan menjadi direktur sinkron per run.

MuseLink-Turbo bukan jawaban: ia konektor akses mesin (file + eksekusi perintah lewat tunnel Tailscale/Cloudflare),
tanpa rendering, tanpa kode YouTube, dan arah transportnya berlawanan dengan keputusan yang sudah diambil
`docs/research/02-muse-connection-options.md`.

---

## 1. Audit jujur: apa yang sudah ada dan apa yang tidak

### 1.1 Yang sudah ada

- **Portal** (Next.js + Postgres) memecah sebuah run menjadi tahap: `idea`, `research`, `script`, `storyboard`
  atau `scene-spec`/`skill-brief`/`html-design`, `assets`, `voice`, `render`, `qc`. Definisi: `lib/studio/recipes.ts`.
- **Hermes sudah menjadi "otak" studio, sebagai server.** `apps/portal/lib/server/hermes.ts:11`:
  *"Client for the Hermes Agent API server (the studio's 'brain': skills, workflows, memory)"*, dipanggil dengan
  `model: "hermes-agent"`.
- **Worker** menarik pekerjaan (outbound), merender, dan mengunggah hasil. `apps/worker/venstudio-worker.ts`.
- **Gerbang QC dan tangga publish** sudah ada: `apps/portal/lib/studio/qc.ts` (`PUBLISH_GATES` = G-technical,
  G-presentation, G-assets, G-compliance, G-claims).
- **Konten skill sudah di-vendor di repo ini**: `styles/skills/candidate/<id>/files/SKILL.md`, dengan `styles/lock.json`
  mencatat sha256 tiap file. Sumber: `venturazz/venstudio-styles`.
- **Jalur render sudah mengirim materi skill ke Muse**: `lib/studio/muse-stage.ts:352-354` — `SKILL.md` (24 KB),
  `BRIEF.md` (120 KB), `CONTRACT.md`, `SPEC.json`, plus narasi sebagai `in/narration.wav`.

### 1.2 Tiga sebab terukur kenapa hasilnya lebih jelek dari Hermes

**Sebab 1 — skill-nya tidak pernah ikut dikirim ke tahap berpikir.**
`apps/portal/lib/studio/director.ts:520-531`:

```ts
export const MAX_SKILL_HINTS = 5;
const MAX_SKILL_HINT_CHARS = 80;
export function skillBlock(hints) {
  const names = (hints ?? []).map(h => h.replace(/\s+/g," ").trim().slice(0, MAX_SKILL_HINT_CHARS))
    .filter(Boolean).slice(0, MAX_SKILL_HINTS);
  if (names.length === 0) return "";
  return dataBlock("skills the owner has, use them when they fit", names.join(", "), ...);
}
```

Yang sampai ke penulis: **paling banyak 5 nama × 80 karakter.** Tidak ada `SKILL.md`, tidak ada `references/`.
Jadi klaim "ditulis dengan skill yang sama" **salah secara konstruksi** — bahkan ketika Hermes yang menjawab,
karena Hermes di sini dipanggil lewat API dengan prompt sempit, bukan sebagai agent yang membaca skill-nya.
Bandingkan: `styles/skills/candidate/dan-koe/files/SKILL.md` dan berkas-berkas di `files/`-nya.

**Sebab 2 — overflow menukar otaknya diam-diam.**
`apps/portal/lib/server/env.ts:37-38`: `MUSE_OVERFLOW` default `"1"` — *"when Hermes is busy or its gate is full,
idea, research and script go to a ready Muse worker instead of waiting"*. Di `apps/portal/lib/server/director.ts`,
`think()`:

```ts
if (overflowOn && (hermesGateFull() || (await hermesBusyNow()))) {
  const moved = await takeOver("Hermes is busy");
  if (moved) return moved;
}
```

Dengan `HERMES_MAX_CONCURRENCY` default 1 (`apps/portal/lib/server/hermes-gate.ts:8`: *"bounded concurrency in this
process: one model turn at a time by default"*), ini sering menyala. Prompt sama, otak berbeda, **tanpa catatan di
run card**. Kualitas jadi bergantung apakah Hermes kebetulan punya slot bebas.

**Sebab 3 — Muse dipakai sebagai generator teks, dan tidak ada loop.**
`apps/portal/lib/server/muse-stages.ts`, `startMuseStage`:

```ts
const payload = museStagePayload({ stage: o.stage, prompt: messagesText(o.prompt), runId, project });
return createJob({ type: "agent-task", channelId, createdBy: null, payload });
```

Dokumentasi jalur ini: *"the Hermes prompt as `PROMPT.md`, `result.json` as the deliverable."* Satu prompt masuk,
satu JSON keluar, lalu stage kembali `pending` dan portal polling tiap 30 detik. Muse punya `bash`, `read_file`,
`write_file`, `web_search`, `web_fetch`, `search`, `subagent_spawn`, `muse skills` (`plugins/superpowers/skills/
using-superpowers/references/muse-tools.md`); yang dikirim ke dia sebuah JSON schema.

### 1.3 Perbaikannya sudah tertulis di aturan repo ini sendiri

Aturan render studio (sudah ada sebelum catatan ini):

> *"Letting one agent run from idea to storyboard is the only way to get the loop Hermes actually executes, but the
> delivery has to keep the stage boundaries **inside** it: `idea.json`, `research.json`, `script.json`,
> `scene-spec.json` written as separate files in `out/`, each validated by its own schema before the next begins.
> One merged blob means a single bad stage re-runs everything, the owner's revision note has no stage to point at,
> and the per-stage retry and supersede the run page already implements stops working."*

Artinya ini **perubahan bentuk pengiriman**, bukan rewrite.

---

## 2. Kendala teknis yang mengubah bentuk irisan pertama

**Worker hanya menerima `result.json` sebagai file JSON di `out/`.** `collectAgentOutputs` di
`apps/worker/venstudio-worker.ts:7017` memeriksa tiap nama: `result.json` (≤ 256 KB), page file hanya untuk
`html-design`, `video.mp4` hanya untuk `render`, sisanya lewat `sniffFile` → hanya media (PNG/JPEG/WebP/WAV/MP3/Ogg,
maks 10 file, 25 MB masing-masing). Jadi `out/idea.json` **ditolak** hari ini.

Konsekuensi: bentuk "file terpisah" di atas butuh perubahan worker (Irisan 3). Irisan 1 memakai bentuk yang muat
hari ini: **satu envelope di `out/result.json`**, satu kunci per tahap. Yang dilindungi aturan itu tetap hidup,
karena `parseAgentRunResult` memvalidasi tiap artefak **berurutan dengan validator tahapnya sendiri** dan
mengembalikan `stage` + `done`, sehingga retry per tahap dan catatan revisi tetap punya tahap untuk ditunjuk.

---

## 3. MCP dan pertanyaan "kalau Hermes bergerak sebagai MCP, masih perlu styles?"

> **DIREVISI — baca bagian 8.** Bagian ini benar soal styles, tapi salah soal peran Hermes. Jalan yang membuat
> Hermes benar-benar menjalankan video adalah `POST /v1/runs` (bukan `mcp-serve`, yang tidak bisa mengeksekusi
> apa pun), dan MCP dipakai dengan arah terbalik: VenStudio yang mengekspos, Hermes yang jadi klien.

**Jawaban: ya — dan perannya justru makin penting.** MCP tidak menggantikan styles; MCP menjadi **cara
mengantarkannya**.

Pack/style hari ini membawa enam hal, dan kalau dirender bebas oleh agent tanpa pack, lima di antaranya hilang:

1. **Kontrak** (`plan.elements`, `motionTokens`, `world`, `library`, `craftText`) — kosakata yang dipakai
   `sceneSpecPrompt` dan `validateSceneSpec` untuk memeriksa hasil. Tanpa pack, tidak ada yang bisa divalidasi.
2. **Binding renderer** (`renderer.engine`, `minWorkerVersion`, `composition`) — mesin mana yang bisa mengerjakannya.
3. **Binding skill + pin versi** — `styles/lock.json` menyimpan sha256 tiap file skill. Ini yang membuat pertanyaan
   "skill versi apa yang membuat video ini" punya jawaban.
4. **Look terukur** (palet, ukuran caption, safe box, kecepatan potong) — sumber angka di `catalog.ts`.
5. **Kapabilitas worker** — job diklaim lewat `pack:<id>@<version>`. Tanpa ini, pekerjaan bisa jatuh ke worker yang
   tidak mampu menjalankannya.
6. **Status + tangga publish** (`draft`/`lab`/`trial`/`proven`) — dasar G-technical dan tangga naik kelas.

Yang **berubah** kalau Hermes bergerak sebagai MCP: pack berhenti menjadi **parameter yang di-inline ke prompt** dan
menjadi **permukaan tool yang agent tarik saat butuh** — mis. `venstudio.pack(id)`, `venstudio.library()`,
`venstudio.skill(id)`, `venstudio.report()`. Ini justru pemakaian pack yang lebih baik: kontrak dibaca saat relevan,
bukan dijejalkan. Dan masalah "5 nama × 80 karakter" hilang dengan sendirinya.

Arah ini sudah dipilih repo ini sendiri. `docs/research/02-muse-connection-options.md` opsi F, ditandai
**"Not built"**:

> *"portal exposes an MCP server; Muse agent uses tools like `venstudio.next_job`, `venstudio.report`"* — alatnya
> **Muse yang menarik**, bukan portal yang mendorong. *"Useful for agent-driven work … not for wake-up."*

Arah tarik itu juga yang menjaga batas kepercayaan: `apps/portal/lib/server/hermes.ts:11` menegaskan *"Hermes can run
terminal commands, so it must only be reachable on the internal Docker network. Only the portal holds
`HERMES_API_KEY`; workers never see it."* Worker adalah komponen paling tidak dipercaya (ia menjalankan kode pack
yang tidak di-review: `installEnvironment()` menolak uid 0 justru karena resepnya mengunduh binary dan menjalankan
`pip install`).

**Catatan penting untuk desain:** jangan jadikan Hermes direktur **sinkron per run**. `HERMES_MAX_CONCURRENCY`
default 1, jadi throughput studio akan menjadi throughput satu agent — sementara tujuannya 10 channel. Hermes
membekali (skill + tool MCP); Muse yang menjalankan, dan 10 worker tetap paralel.

---

## 4. Yang sudah diterapkan di sesi ini (Irisan 1)

### 4.1 Berkas baru

| Berkas | Isi |
|---|---|
| `apps/portal/lib/studio/agent-run.ts` | Modul murni: busur satu tugas agent, jalur konten skill, envelope, parser berurutan. Tanpa db/fs/rahasia. |
| `apps/portal/lib/studio/agent-run.test.ts` | 14 tes untuk modul di atas. |
| `docs/plans/2026-12-07-agent-run-end-to-end.md` | Rencana lengkap (audit, kendala worker, irisan, gerbang). |

### 4.2 Permukaan API `agent-run.ts`

```ts
AGENT_RUN_STAGES = ["idea","research","script","storyboard","scene-spec"]
AGENT_RUN_KIND = "venstudio-agent-run"   // penanda envelope
AGENT_RUN_STAGE = "agent-run"            // payload.stage; sengaja bukan salah satu tahap tunggal
AGENT_RUN_MAX_RESULT_BYTES = 256 * 1024  // = MUSE_RESULT_MAX_BYTES (batas worker)
AGENT_RUN_TIMEOUT_SEC = 3000             // worker meng-clamp non-render ke 50 menit
SKILL_CONTEXT_FILE = "SKILL.md"
AGENT_RUN_SKILL_MAX_BYTES = 40 * 1024

agentRunPlan(recipe) -> { stages, pictureStage }        // dari RECIPES, tidak pernah menambah tahap yang bukan milik resep
skillContextFile(skill) -> ContextFile | null           // SKILL.md verbatim + baris provenance
agentRunStageFile(stage) -> "IDEA.md" | ...             // nama file konteks per tahap
agentRunContext({stages, prompts, skill}) -> ContextFile[]   // materi run + skill, dalam MUSE_CONTEXT_LIMITS
agentRunIssues({stages, context, prompt}) -> string[]   // penolakan sebelum job diantre
agentRunBrief({stages, project, skillId}) -> string     // brief tunggal untuk seluruh busur
agentRunPayload({prompt, context, stages, runId, project, channelId?, timeoutSec?}) -> object
agentRunValidators() -> { idea, research, script, storyboard }   // scene-spec/skill-brief butuh kontrak pack: pemanggil menambahkan
parseAgentRunResult(text, {stages, validate}) -> AgentRunOutcome
```

`AgentRunOutcome` yang gagal membawa `{ stage, done, issues }`: tahap yang harus diulang, dan prefix tahap yang
sudah lulus (supaya ledger tidak diulang).

### 4.3 Bukti yang dijalankan (bukan klaim)

```
node --test apps/portal/lib/studio/agent-run.test.ts   ->  14 lulus, 0 gagal
npm run test:unit                                      ->  751 lulus, 0 gagal
npm run typecheck                                      ->  portal + worker bersih
npm run build                                          ->  (lihat catatan PR)
```

### 4.4 Cara memverifikasi sendiri

```bash
# CI memakai: if [ -f package-lock.json ]; then npm ci; else npm install; fi
# Repo ini tidak menyimpan lockfile, jadi pakai npm install. Node di CI: 24.
npm install
node --test apps/portal/lib/studio/agent-run.test.ts
npm run test:unit && npm run test:worker && npm run typecheck && npm run build
```

---

## 5. Irisan berikutnya (untuk Kiro)

### Irisan 2 — Penyambungan ke portal (belum)

**Tujuan:** sebuah run yang memilih "Muse does the work" mengantre **satu** `agent-task` untuk seluruh alur
berpikir, bukan satu per tahap.

**Berkas yang disentuh:** `apps/portal/lib/server/director.ts`, `apps/portal/lib/server/muse-stages.ts`.

**Bentuk:** di `think()`, sebelum cabang `runsOnMuse`/overflow, jika executors run memilih muse dan resepnya
mendukung, bangun `agentRunPlan(runRecipeOf(run.config))`, kumpulkan prompt tiap tahap dengan builder yang sudah ada
(`ideaPrompt`, `researchPrompt`, `scriptPrompt`, `storyboardPrompt`/`sceneSpecPrompt`), baca `SKILL.md` pack dari
`styles/skills/<status>/<id>/files/SKILL.md`, lalu `agentRunPayload(...)`. Setelah jawaban diterima,
`parseAgentRunResult` menentukan tahap mana yang lulus; catat tiap tahap lulus ke ledger yang ada, dan antre ulang
hanya dari `stage` yang gagal.

**Kriteria terima:**
- Satu job `agent-task` per run untuk busur berpikir (bukan 3–4 job).
- Ledger `pipeline_runs` tetap berisi baris per tahap, dengan urutan dan status sama seperti jalur lama.
- Run card menampilkan **otak mana** yang menjawab tiap tahap (`hermes` atau `muse`) — menutup Sebab 2.
- Tahap yang gagal bisa di-retry sendiri tanpa mengulang tahap sebelumnya.
- `npm run test:unit`, `npm run typecheck`, `npm run build` bersih.

### Irisan 3 — Perubahan worker (belum)

**Tujuan:** `out/idea.json` dan artefak lain yang dideklarasikan di `payload.outputs[]` diterima sebagai JSON.

**Berkas:** `apps/worker/venstudio-worker.ts` (`collectAgentOutputs`, ~baris 7017), `AGENT_MAX_FILES`, versi worker.

**Kriteria terima:** nama yang sudah dideklarasikan di `payload.outputs[]` diterima sebagai JSON hingga 256 KB
masing-masing, batas 10 file tetap; file media tetap seperti sekarang; tes lama tidak berubah perilaku. Naikkan versi
worker dan catat di `docs/worker-updates.md` (portal tidak memperbarui worker; naik versi menyetop run yang antre).

### Irisan 4 — Permukaan tool MCP (belum) — opsi F di `docs/research/02`

**Tujuan:** agent menarik objek studio, bukan menerimanya sebagai file prompt sekali pakai.

**Kandidat alat:** `venstudio.next_job`, `venstudio.report`, `venstudio.pack(id)` (kontrak + look terukur +
skill binding), `venstudio.skill(id)` (SKILL.md), `venstudio.library()`, `venstudio.channel_plan()`.

**Keputusan yang harus diambil:** arah server (portal yang mengekspos, Muse yang menarik — sesuai opsi F) dan
autentikasi (token per worker, bukan kunci Hermes).

### Keputusan gerbang (harus dijawab pemilik sebelum Irisan 2 selesai)

`PUBLISH_GATES` (`lib/studio/qc.ts`) mengukur **pack**, bukan **agent**. Kalau setiap video jadi bespoke:
`pack:<id>@<version>` tak lagi berarti, fixture emas (`fixtures/render/`) hilang acuannya, dan tak ada yang bisa
menolak render jelek otomatis. Pilihannya:
- **(a) agent merender di dalam kontrak pack yang sama** → gerbang tetap berlaku; atau
- **(b) run agent-authored jadi kelas sendiri**, gerbang lebih ringan, dan selalu `research only`.

---

## 6. Yang belum terverifikasi (jujur)

- `payload.stage = "agent-run"` **belum diuji terhadap worker sungguhan.** Path worker yang membacanya
  (`p.stage === "html-design"`, `p.stage === "render"`) tidak menyala untuk nilai lain, dan tidak ada whitelist
  tahap di worker — tapi ini klaim integrasi, dan tes unit bukan bukti integrasi. **Tes #1:** satu job nyata dengan
  `VENSTUDIO_AGENT_TASKS=1` di worker dan `MUSE_AGENT_TASKS=1` di portal.
- Ukuran envelope terhadap batas 256 KB belum diukur pada run nyata dengan busur penuh.
- Irisan 1 **tidak mengubah perilaku produksi apa pun**: `agent-run.ts` belum dipanggil siapa pun.

## 7. Di luar lingkup

- MCP server dan kliennya (Irisan 4).
- Menjadikan Hermes direktur sinkron per run (lihat bagian 3).
- Upload YouTube / `Phase 5` — bukan kendala pemilik, tapi tetap kosong; `PUBLISH_GATES` dan `claimsGate` sudah
  menunggu, hanya jalur OAuth ke Google yang belum ada.
- MuseLink-Turbo: tidak dipakai sebagai base. Yang layak dipinjam hanya model otorisasinya (grant persisten +
  audit tag, mode eksekusi per token, konsol approval out-of-band).

---

## 8. KOREKSI 7 Desember 2026 — bagaimana Hermes sebenarnya menjalankan videonya

Bagian 3 di atas masih menempatkan Hermes sebagai "pembekal". Itu **terlalu rendah**. Premis pemilik benar: Hermes
punya VPS sendiri (container `hermes-9h8uxekbmieshvnsqhkrtlsq`, host Coolify yang sama dengan portal) dan skill-nya
memang sudah ada di sana — terverifikasi, 9 skill VenStudio lokal di `/opt/data/skills/`:
`venstudio-render-pipeline`, `venstudio-portal-ci`, `venstudio-asset-maker`, `venstudio-hermes-render-stage`,
`venstudio-research`, `venstudio-html-design`, `venstudio-presentation-advisory`, `venstudio-style-pack-handover`,
`venstudio-world-composition`.

### 8.1 MCP bukan jalurnya — Hermes melarangnya sendiri

`hermes mcp-serve` (plugin resmi) menyatakan di dokumentasinya:

> **"Terminal, file, code execution, process, kanban and delegation are never exposed, whatever the profile
> enables — by design**, so a connected client cannot get a shell outside the approval prompts."
>
> **"a queue worker that 'calls Hermes over MCP' is sending chat messages and reading replies. It is not
> submitting work."**

Yang diekspos hanya 10 tool messaging + approval (plus web/vision/image-gen/skills/TTS dengan `--tools`), dan
transportnya **stdio-only**. Jadi "panggil MCP, Hermes langsung mengarahkan tool untuk bikin video" **tidak
mungkin**: lewat MCP, Hermes-nya sendiri tidak punya shell untuk membuat video.

### 8.2 Yang benar: `POST /v1/runs` — dan portal sudah berdiri di server itu

Portal memanggil `` `${cfg.base}/v1/chat/completions` `` (`apps/portal/lib/server/hermes.ts:169`), plus
`/v1/capabilities` dan `/v1/skills`. Server yang **sama** juga punya **Runs API**, yang menjalankan satu *run agent*
alih-alih satu turn chat. Dari dokumentasi Hermes (`/user-guide/features/api-server`):

| Endpoint | Gunanya untuk studio |
|---|---|
| `POST /v1/runs` | Menjalankan satu run agent. `Idempotency-Key` (retensi 24 jam, replay setelah gateway restart, `409 idempotency_key_conflict` kalau payload berbeda) — jadi job yang di-retry tidak menggandakan video. |
| `GET /v1/runs/{id}` | Status terminal (`completed`/`failed`/`cancelled`/`interrupted`), untuk polling dan rekonsiliasi run card. |
| `GET /v1/runs/{id}/events` | SSE dengan `: keepalive` tiap 10 detik; **selalu** mengirim event tool. Ini yang memberi run card progres nyata, bukan tebakan. |
| `POST /v1/runs/{id}/stop` | Cancel. |
| `POST /v1/runs/{id}/approval` | **Portal bisa menjawab kartu approval Hermes.** Inilah "konsol approval out-of-band" yang di bagian 7 disebut layak dipinjam dari MuseLink — ternyata sudah tersedia di Hermes sendiri. |
| `POST /v1/runs/{id}/clarify` | Portal bisa menjawab pertanyaan balik Hermes, jadi agen yang butuh keputusan tidak menggantung. |

Platform `api_server` memakai `unattended_mode` default **`deny`** untuk perintah berbahaya — jadi run dari portal
aman secara bawaan, dan portal-lah yang memutuskan kapan meng-approve lewat `/approval`.

**Kesimpulan:** perubahannya bukan "menambah MCP", tapi **mengganti `/v1/chat/completions` menjadi `/v1/runs`.**
Jauh lebih murah daripada membangun permukaan MCP, tidak ada protokol baru, dan itu yang membuat Hermes — di
VPS-nya sendiri, dengan skill lokal — benar-benar menjalankan loop: baca skill, tulis script dan scene spec,
periksa hasilnya sendiri, ulangi.

### 8.3 MCP tetap dipakai — tapi Hermes yang jadi kliennya

Aturan keputusan di dokumentasi Hermes persis kalimat pemilik, hanya perannya dibalik:

> *"The caller wants the **studio's** tools as native tools → **expose that system as an MCP server and let Hermes
> be the client.** MCP is a tool surface; it is not a job protocol."*

Jadi: **VenStudio yang mengekspos MCP; Hermes yang jadi klien MCP.** Hermes memanggil `venstudio.next_job`,
`venstudio.render`, `venstudio.report`, `venstudio.pack` sebagai tool native, dan **worker Muse yang merender.**
Itu harfiah "Hermes mengarahkan toolnya untuk membuat video" — dengan CPU-nya di fleet Muse, bukan di box portal.

**Peringatan yang harus dipatuhi:** *"Two protocols in one path is a smell: picking MCP for job submission and
`/v1/runs` for execution means the same work is described twice, in two schemas."* Jadi jangan pakai MCP untuk
mengirim pekerjaan. `/v1/runs` untuk kerja yang dikerjakan Hermes; MCP hanya untuk tool yang Hermes panggil.

### 8.4 Batas jujur: Hermes memikirkan, bukan merender 20 video sehari

Box Hermes ini **aarch64, tanpa GPU, uid 10000**, dan menampung portal + Postgres sekaligus. Blender x64-only.
Merender di sini berarti mencuri CPU portal Anda sendiri. Memikirkan di Hermes itu murah — dan itulah keuntungan
sebenarnya dari skill yang sudah lokal. Merender tetap pekerjaan fleet Muse.

### 8.5 Dampak ke irisan

- **Irisan 2 berubah:** bukan "penyambungan `agent-run.ts` ke `muse-stages.ts`", tapi **penyambungan ke
  `/v1/runs`** di `apps/portal/lib/server/hermes.ts` — dengan `Idempotency-Key` per run, `GET /v1/runs/{id}` untuk
  status, `GET /v1/runs/{id}/events` untuk progres run card, serta `/approval` dan `/clarify` disambungkan ke
  halaman run. `agent-run.ts` tetap berguna: ia yang membakukan kontrak artefak dan memvalidasi hasilnya per tahap.
- **Irisan 4 berubah arah:** VenStudio mengekspos MCP, Hermes klien. Bukan sebaliknya.
- **`mcp-serve` tidak dipakai sama sekali** untuk jalur ini.

---

## 9. Vendroid MCP sebagai preseden — apa yang sama dan apa yang tidak (7 Des 2026)

Vendroid adalah MCP server yang **sudah berjalan** di infrastruktur yang sama, dan Hermes memakainya sebagai
klien sekarang. Jadi ia menguji pola di bagian 8.3 pada kenyataan, bukan di atas kertas.

### 9.1 Cara Vendroid terpasang (fakta)

`/opt/data/config.yaml`:

```yaml
mcp_servers:
  vendroid:
    url: "https://android.venturabyte.com/mcp"
    headers:
      Authorization: "Bearer ${VENDROID_MCP_TOKEN}"
    timeout: 900
    connect_timeout: 30
    trust: full
```

- Transport **HTTP** (bukan stdio), di host publik dengan Caddy di depan. `GET /mcp` menjawab **405** — POST-only,
  sebagaimana streamable HTTP.
- Token bearer yang sama juga membuka **HTTP API biasa**: `GET https://android.venturabyte.com/api/builds` → **200**,
  plus `/api/builds/<id>/apk`. Jadi ada dua jalur ke sistem yang sama: MCP untuk agen, HTTP untuk artefak.
- Tool terdaftar sebagai `mcp_vendroid_*`. Server punya **40 tool**; klien sesi ini mendaftarkan sebagian (~37).
- Tool yang menulis (`start_build`, `git_commit`) **di balik approval prompt**; tanpa orang di prompt ia menjawab
  "user did not approve".
- Yang diekspos adalah **workspace + perangkat + antrean build**: `create_project`, `write_file`, `apply_edits`,
  `start_build`, `get_build`, `logcat`, `screenshot`, `device_action`, `play_check`, dan git. **Tool-nya yang
  melakukan pekerjaan itu** — Hermes mengatur, runner yang mengeksekusi.

### 9.2 Yang sama dengan rencana VenStudio

- **Arahnya identik**: sistem eksternal mengekspos MCP, **Hermes klien**. Sesuai aturan keputusan di bagian 8.3.
- **Infrastrukturnya identik**: `android.venturabyte.com` dan `studio.venturabyte.com` berada di domain dan VPS
  yang sama (`/api/health` portal → 200). Jadi MCP portal VenStudio bisa persis
  `https://studio.venturabyte.com/mcp` dengan bearer token — **tidak ada infrastruktur baru yang dibutuhkan.**

### 9.3 Perbedaan yang paling penting

Vendroid adalah kontrol-plane untuk **mesin yang mengeksekusi**. Tool MCP-nya *melakukan* hal: build, install,
screenshot. Rencana MCP portal VenStudio sebaliknya hanya **membaca keadaan dan mengantre** — `venstudio.next_job`,
`venstudio.report`, `venstudio.pack`: pekerjaannya tetap dikerjakan worker Muse.

Konsekuensinya: **Vendroid adalah template untuk "Hermes mengendalikan mesin yang mengerjakan", yang setara dengan
Hermes → renderer, bukan Hermes → portal.** Jadi ada dua permukaan MCP yang berbeda dan tidak boleh dicampur:

| | Isi | Bentuk terdekat di VenStudio hari ini |
|---|---|---|
| **A. Portal MCP** (opsi F di `docs/research/02`) | Data studio: rencana channel, pack, library, catatan riset, progres | HTTP API worker (`/api/worker/*`, `/install/*`) — sudah ada, bukan MCP |
| **B. Renderer MCP** (bentuk Vendroid) | Eksekusi: render, jalankan pack, ambil artefak | Antrean job worker + `agent-task` — sudah ada, bukan MCP |

Kalau yang diinginkan adalah "Hermes mengarahkan tool untuk membuat video", yang dibutuhkan adalah **B** — dan B
hari ini sudah ada sebagai API worker, belum perlu MCP. Yang benar-benar belum ada adalah **A**, dan A tidak
mempercepat produksi; A membuat Hermes tahu konteks studio.

### 9.4 Pelajaran approval

Vendroid menunjukkan jebakannya: tool tulis di balik approval prompt, dan tanpa manusia di prompt jawabannya
"user did not approve". Solusi di VenStudio **bukan** merutekan lewat API token untuk menghindari gerbang, tapi
menaruh gerbang manusianya di portal — dan itu sudah tersedia: `POST /v1/runs/{id}/approval` (bagian 8.2). Jadi:
approval di portal, eksekusi di worker, jangan dua protokol di satu jalur.

### 9.5 Satu ketidakcocokan yang layak dibereskan

Konfigurasi hidup menyebut `trust: full`, sedangkan skill `vendroid-android-runner` mendokumentasikan
`trust: untrusted`. Salah satu sudah basi. Ini tidak menghambat rencana VenStudio, tapi jangan menyalin nilainya
ke `mcp_servers.venstudio` sebelum tahu mana yang benar.

---

## 10. KESIMPULAN — yang terbaik untuk VenStudio supaya worker bekerja seperti Hermes

### 10.1 Koreksi atas saran saya sendiri di bagian 3

Di bagian 3 saya menolak menjadikan Hermes direktur karena `HERMES_MAX_CONCURRENCY` default 1, dengan alasan
"throughput studio menjadi throughput satu agent". **Itu terlalu keras.** Yang terserialisasi hanya **berpikir**,
bukan seluruh run. Berpikir (idea → research → script → picture plan) adalah beberapa menit model; render adalah
menit sampai puluhan menit ffmpeg/Godot/Remotion — dan render itulah yang paralel di fleet Muse. Jadi Hermes di
jalur berpikir tidak membatasi throughput 20 video/hari; yang membatasinya adalah kapasitas render, dan itu justru
alasan fleet Muse ada. Kalau nanti benar-benar menjepit, `HERMES_MAX_CONCURRENCY` menerima 1..8.

Angka pasti waktu berpikir **belum saya ukur** — itu tes #2 di bawah. Yang saya klaim hanya arahnya: berpikir jauh
lebih pendek daripada merender.

### 10.2 Lima hal yang membuat Hermes bagus, dan mana yang bisa dipindahkan

| Yang membuat Hermes bagus | Bisa dipindahkan ke worker? |
|---|---|
| (a) Membaca **isi** skill, bukan namanya | **Ya, murah.** Cukup kirim `SKILL.md`. Sudah dikerjakan di jalur render (24 KB), belum di tahap berpikir. |
| (b) **Satu konteks** untuk seluruh tugas | **Ya.** Satu `agent-task` untuk busur, bukan delapan panggilan tanpa ingatan. |
| (c) **Loop**: render satu frame, lihat, perbaiki | **Ya, dengan kerja.** `frame-preview.ts` sudah loop ini, tapi hanya untuk look yang menyusun, dan hanya satu revisi. |
| (d) **Tool**: shell, file, web, tulis program | **Ya.** Muse sudah punya semuanya; VenStudio yang tidak memakainya. |
| (e) **Penilaian**: memutuskan look, cast, beat | **Tidak dipindahkan — dipindah pemiliknya.** Ini yang butuh model terkuat, jadi ini pekerjaan Hermes. |

Kesimpulannya jelas: **worker tidak bisa "menjadi" Hermes. Yang bisa dilakukan adalah berhenti menahan empat hal
yang membuat Hermes bagus, dan menyerahkan satu pekerjaan yang butuh penilaian sungguhan kepada agent yang
skill-nya sudah lokal.**

### 10.3 Pembagian kerja yang direkomendasikan

1. **Hermes = sutradara, lewat `POST /v1/runs`.** Satu run agent per busur berpikir sebuah video. Portal sudah
   berdiri di server itu (`hermes.ts:169`); yang berubah hanya endpoint-nya, dari `/v1/chat/completions` menjadi
   `/v1/runs` — dengan `Idempotency-Key` per run, `GET /v1/runs/{id}` untuk status, `/events` untuk progres run
   card, dan `/approval` + `/clarify` disambungkan ke halaman run. Skill lokal Hermes (9 skill VenStudio) akhirnya
   benar-benar terpakai.
2. **Worker Muse = tangan.** Paralel, merender apa yang ditentukan sutradara. Worker sudah menerima materi skill
   di jalur render; itu dipertahankan.
3. **MCP = belakangan, arah A saja** (portal mengekspos, Hermes klien). Untuk membuat Hermes tahu konteks studio —
   **bukan** untuk mengirim pekerjaan. Jangan pakai MCP submit + `/v1/runs` eksekusi: dua protokol di satu jalur.
4. **Approval di portal, eksekusi di worker.** Gerbang manusianya `POST /v1/runs/{id}/approval`, bukan approval
   prompt di transport — itu pelajaran Vendroid.

### 10.4 Urutan kerja (dari yang paling murah)

1. **Kirim isi skill, bukan labelnya.** `skillBlock` (`director.ts:520`) → `skillContextFile` (sudah ada di
   `agent-run.ts`). Menutup Sebab 1. Menyentuh semua tahap sekaligus.
2. **Satu `agent-task` untuk busur** memakai `agentRunPayload` + `parseAgentRunResult` (sudah ada, sudah diuji).
   Menutup "Muse cuma terima tugas".
3. **`/v1/runs` menggantikan `/v1/chat/completions`** di `hermes.ts`. Ini yang membuat berpikir dikerjakan Hermes
   dengan loop-nya sendiri.
4. **Buat otak terlihat per tahap** — kolom otak di run card, atau `MUSE_OVERFLOW=0`. Menutup Sebab 2.
5. **Beri render loop-nya** — perluas `frame-preview` dari "look yang menyusun" ke setiap render, jurinya vision
   check, dengan batas jumlah revisi. Menutup Sebab 3. **Ini pekerjaan rekayasa yang sebenarnya.**
6. **Putuskan jalur gerbang:** agent merender **di dalam kontrak pack** (gerbang tetap berlaku) atau run
   agent-authored jadi kelas sendiri dengan gerbang lebih ringan dan selalu `research only`.

Langkah 1–4 murah dan terukur. Langkah 5 yang menentukan apakah hasilnya benar-benar menyamai Hermes. Langkah 6
keputusan pemilik, dan harus diambil sebelum 5 selesai.

### 10.5 Tes yang harus ada sebelum mengklaim berhasil

1. **Satu job nyata** dengan `VENSTUDIO_AGENT_TASKS=1` + `MUSE_AGENT_TASKS=1`: apakah worker menerima
   `stage: "agent-run"` dan envelope di `out/result.json`.
2. **Ukur waktu berpikir vs waktu render** pada run yang sama, untuk menguji klaim 10.1.
3. **Satu run `/v1/runs`**: apakah Hermes benar-benar menjalankan loop dengan skill lokalnya, dan apakah
   `/events` memberi progres yang bisa ditampilkan.
4. **A/B satu video yang sama**: jalur lama vs jalur baru, dinilai oleh pemilik. Tanpa ini, "lebih bagus" hanya
   opini.
