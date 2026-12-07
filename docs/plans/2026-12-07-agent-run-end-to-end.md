> **Parked (8 Dec 2026).** See `docs/plans/2026-12-08-direction.md`. `agent-run.ts` is not wired and is not the route.

# Satu agent task untuk seluruh alur berpikir sebuah run

Status: 7 Desember 2026. **Irisan 1 (modul murni `agent-run.ts` + tes) selesai; penyambungan ke portal belum.**
Yang belum: `director.ts`/`muse-stages.ts` belum memakai modul ini, worker belum diubah, dan pemukaan tool MCP
belum dibangun. Rencana ini disetujui pemilik dengan kalimat "Coba terapkan" atas konsep di bagian Ringkasan.

## Ringkasan (Bahasa Indonesia)

Keluhan pemilik, apa adanya:

> "Video yang dibuat tidak sebagus di Hermes dengan skill yang sama, jadi Muse hanya terima tugas tidak improvisasi
> seperti sebuah agent. Padahal jika aku kirim prompt melalui Muse dia akan jadi agen dan mengatur semua dari awal
> sampai akhir."

Tiga sebab terukur, bukan dugaan:

1. **Skill-nya tidak pernah ikut dikirim.** `skillBlock()` di `apps/portal/lib/studio/director.ts:524` mengirim
   paling banyak `MAX_SKILL_HINTS = 5` nama, masing-masing `MAX_SKILL_HINT_CHARS = 80` karakter, dalam DATA block
   berlabel "skills the owner has, use them when they fit". Tidak ada `SKILL.md`, tidak ada `references/`. Jadi
   "ditulis dengan skill yang sama" **salah secara konstruksi** — bahkan ketika Hermes yang menjawab tahap itu.
   Kontennya sudah ada di repo ini: `styles/skills/candidate/<id>/files/SKILL.md`.
2. **Overflow menukar otaknya diam-diam.** `MUSE_OVERFLOW` default `"1"` (`apps/portal/lib/server/env.ts:38`).
   `think()` di `apps/portal/lib/server/director.ts` baris ~432: kalau gerbang Hermes penuh atau Hermes sibuk,
   tahap yang sama diantrekan ke worker Muse — prompt sama, otak berbeda, tanpa catatan di run card. Karena
   `HERMES_MAX_CONCURRENCY` default 1 (`hermes-gate.ts:8`), ini sering menyala. Kualitas run jadi bergantung pada
   apakah Hermes kebetulan punya slot bebas.
3. **Tidak ada loop, dan Muse dipakai sebagai generator teks.** `startMuseStage` mengirim satu prompt sebagai
   `PROMPT.md` dan mengharap satu `result.json`; stage balik `pending` dan portal polling tiap 30 detik. Muse punya
   `bash`, `read_file`, `write_file`, `web_search`, `web_fetch`, `subagent_spawn`, `muse skills` — yang dikirim ke
   dia sebuah JSON schema.

Konsep yang disetujui: **Muse menjalankan sebuah video dari awal sampai akhir sebagai agent**, dengan Hermes
membekali skill dan tool. Bukan portal yang memotong pekerjaannya menjadi delapan tugas berurutan.

Perbaikannya sudah tercatat di aturan render repo ini sendiri:

> "Letting one agent run from idea to storyboard is the only way to get the loop Hermes actually executes, but the
> delivery has to keep the stage boundaries **inside** it: `idea.json`, `research.json`, `script.json`,
> `scene-spec.json` written as separate files in `out/`, each validated by its own schema before the next begins.
> One merged blob means a single bad stage re-runs everything, the owner's revision note has no stage to point at,
> and the per-stage retry and supersede the run page already implements stops working."

## 1. Kendala nyata yang mengubah bentuk irisan pertama

**Worker hanya menerima `result.json` sebagai file JSON di `out/`.** `collectAgentOutputs` di
`apps/worker/venstudio-worker.ts:7017` memeriksa tiap nama: `result.json` (≤ 256 KB), page file hanya untuk
`html-design`, `video.mp4` hanya untuk `render`, sisanya lewat `sniffFile` — yaitu media (PNG/JPEG/WebP/WAV/MP3/Ogg,
maks 10 file, 25 MB masing-masing). Ini artinya `out/idea.json` **ditolak** worker hari ini: aturan di atas tidak
bisa dijalankan apa adanya tanpa perubahan worker.

Karena itu irisan 1 memakai bentuk yang muat hari ini: satu **envelope** di `out/result.json`, satu kunci per tahap.
Yang dilindungi aturan itu tetap hidup — portal tetap memvalidasi artefak tiap tahap dengan validator tahap itu
sendiri, **berurutan**, dan tahu tahap mana yang gagal (`stage` + `done` di `AgentRunOutcome`), jadi retry per tahap
dan catatan revisi pemilik tetap punya tahap untuk ditunjuk. Yang hilang hanya resumability tingkat file di worker.

Kalau worker diubah (Irisan 3), nama yang sudah dideklarasikan di `payload.outputs[]` bisa diterima sebagai JSON
dan bentuk file-terpisah dipakai apa adanya. Worker sudah memvalidasi `outputs` dengan `AGENT_FILE_NAME_RE`, jadi
perubahannya kecil: generalisasi aturan `result.json` ke nama yang dideklarasikan portal. Butuh naik versi worker:
portal tidak memperbarui worker (`Rule 24`), dan naik versi worker menyetop run yang sedang mengantre (`Rule 27`).

## 2. Yang dibangun di Irisan 1

`apps/portal/lib/studio/agent-run.ts` (murni, tanpa db/fs/rahasia) + `agent-run.test.ts`:

- `agentRunPlan(recipe)` — busur satu tugas, dari `RECIPES`, dan menolak tahap yang bukan milik resep itu.
- `skillContextFile(skill)` — jalur konten: `SKILL.md` verbatim (dipotong pada batas byte), bukan 5 nama.
- `agentRunContext(...)` — materi run sebagai file konteks (`IDEA.md`, `RESEARCH.md`, `SCRIPT.md`,
  `STORYBOARD.md`, `SKILL.md`), diperiksa terhadap `MUSE_CONTEXT_LIMITS` (8 file, 200 KB) yang sama.
- `agentRunBrief(...)` — brief tunggal: kerjakan busur ini berurutan, satu jawaban di `out/result.json`.
- `agentRunPayload(...)` — payload satu job, `outputs: ["result.json"]`, `mode: "hold"`.
- `parseAgentRunResult(text, { stages, validate })` — membaca envelope dan memvalidasi tiap artefak berurutan
  dengan validator tahapnya; hasil `{ ok:false, stage, done, issues }` supaya portal bisa mencatat prefix yang
  lulus dan mengantre sisanya dari tahap yang gagal.

## 3. Irisan berikutnya

- **Irisan 2 — penyambungan.** `director.ts` memakai `agentRunPlan`/`agentRunPayload` ketika run memilih
  "Muse does the work"; ledger tahap tetap ditulis per tahap; `MUSE_OVERFLOW` diubah agar penukaran otak
  **terlihat** (kolom otak per tahap) atau default `0`.
- **Irisan 3 — perubahan worker.** Terima nama di `payload.outputs[]` sebagai JSON; naik versi; resumability
  tingkat file kembali.
- **Irisan 4 — permukaan tool MCP.** `docs/research/02-muse-connection-options.md` opsi F, yang ditandai
  "Not built": portal mengekspos MCP server dengan alat seperti `venstudio.next_job` dan `venstudio.report`,
  **Muse yang menarik**. Ini bagian "agent bisa menjadikan muse sebagai agent MCP": bukan membuat Muse lebih
  pintar, tapi memberinya objek studio (rencana channel, kontrak pack, library, catatan riset, asset store,
  laporan progres) alih-alih menjejalkannya sebagai file prompt sekali pakai.

## 4. Gerbang yang harus diputuskan pemilik

Gerbang QC dibangun untuk renderer tetap. `PUBLISH_GATES` (`apps/portal/lib/studio/qc.ts`) — G-technical lewat
ssim still-vs-video, G-presentation, G-assets, G-compliance, G-claims — dan tangga publish (`candidate` →
`proven`, min trials, 100% G-technical) mengukur **pack**, bukan **agent**. Kalau setiap video jadi bespoke:

- `pack:<id>@<version>` tak lagi berarti, jadi fixture emas (`fixtures/render/`) hilang acuannya;
- tidak ada yang bisa menolak render jelek secara otomatis, sehingga "sempurna" jadi penilaian mata pemilik saja.

Bukan alasan untuk berhenti; ini bagian yang harus dirancang bersama Irisan 2, bukan disusulkan. Pilihannya:
(a) agent merender **di dalam** kontrak pack yang sama (gerbang tetap berlaku), atau (b) run agent-authored
dipisahkan sebagai kelas sendiri dengan gerbang yang lebih ringan dan selalu `research only`.

## 5. Di luar lingkup

- MCP server dan kliennya (Irisan 4).
- Membuat Hermes menjadi direktur sinkron per run. `HERMES_MAX_CONCURRENCY` default 1: itu membuat throughput
  studio = throughput satu agent, sementara tujuannya 10 channel. Hermes membekali; Muse yang menjalankan.
- Menyambung upload YouTube (`Phase 5`, belum dibangun; bukan kendala pemilik).

## 6. Klaim yang belum terverifikasi

- `stage: "agent-run"` pada payload **belum diuji terhadap worker sungguhan.** Path worker yang membacanya
  (`p.stage === "html-design"`, `p.stage === "render"`) tidak menyala untuk nilai lain, dan tidak ada whitelist
  tahap di worker — tapi ini klaim integrasi, dan tes unit bukan bukti integrasi (`Rule 8`). Tes #1: satu job
  nyata dengan `VENSTUDIO_AGENT_TASKS=1` dan `MUSE_AGENT_TASKS=1`.
- Ukuran envelope terhadap `MUSE_RESULT_MAX_BYTES` (256 KB) belum diukur pada run nyata dengan 4 tahap penuh.
