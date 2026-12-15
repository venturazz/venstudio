# Tolerable limits: a render budget that adapts, and prose that is cut instead of rejected

Status: implemented (worker 0.33.0).

## Dua masalah, dua akar

### 1. `html-capture did not finish within 40 min`

`captureHtml` mengukur seluruh render dengan **satu** timer dinding: `setTimeout(..., o.timeoutMs)`. Pemanggil
memberinya `remotionTimeoutMs(durationSec)` = `max(10 min, 40 s per detik video)` — jadi video 60 detik mendapat tepat
40 menit, berapa pun berat halamannya. Dua akibat:

- Timer tidak pernah di-reset. Render yang sudah 95% selesai tetap dimatikan pada menit ke-40, lalu job di-requeue ke
  worker lain — persis yang terlihat: tugas Muse_01 terlempar ke Muse_02.
- Satu anggaran untuk dua mesin yang berbeda. Remotion merender template; `html-capture` menjalankan halaman di Chromium,
  dan pack WebGL lewat llvmpipe bisa butuh detik per frame. Renders memang bervariasi satu orde besaran.

**Perbaikan.** Anggarannya bukan lagi deadline, melainkan **watchdog kemajuan**:

- `HtmlCaptureOptions.stallMs` (default `HTML_CAPTURE_STALL_MS` = 10 menit): gagal hanya bila **tidak ada frame** yang
  selesai selama itu. Render yang lambat tapi terus menggambar tidak pernah dipotong.
- Plafon absolut `htmlCaptureTimeoutMs(durationSec)` = `min(6 jam, max(45 menit, 2 menit per detik video))`, hanya untuk
  mengakhiri halaman yang merayap selamanya.
- `drewAt` disegarkan setelah `init` selesai dan setiap frame/still berhasil. Init (60 s) dan satu frame (30 s) sudah
  punya timeout sendiri, jadi watchdog 10 menit berada di atasnya.
- Pesan gagal sekarang membedakan sebab: `… did not finish within N min (reached its ceiling)` versus
  `drew no frame for N min: the page is hung or too heavy for this machine`.

### 2. `Idea 1 angle is longer than 400 characters`

`validateIdeas` memakai helper `text()` yang **menolak** seluruh jawaban bila satu field melewati batas. Batas 400
karakter untuk `angle` (dan 300 untuk `hook`) terlalu kecil untuk prosa yang diminta soal "angle" — satu kalimat panjang
membuang seluruh tahap Idea dan run-nya.

**Perbaikan.** Helper `prose()` baru: memangkas di batas kata dan menandainya dengan `…`, tidak pernah menggagalkan
tahap. Batasnya dinaikkan ke `IDEA_ANGLE_MAX` 1200 dan `IDEA_HOOK_MAX` 600. `title` tetap batas keras (140) karena ia
label, bukan prosa. Dipakai juga oleh `validateProduce` (`idea.angle`, `idea.why`), dan blok "chosen idea" yang dikirim
ke tahap berikutnya dinaikkan agar tidak memotong angle yang sekarang lebih panjang.

## Batas yang sengaja tidak diubah

Batas struktural tetap keras: jumlah idea, skor 0–100, `sourceUrl` harus http(s), `title` 140, dan seluruh batas
payload/schema. Yang dilonggarkan hanya **panjang prosa** dan **kesabaran menunggu render**, karena keduanya tidak
membuat hasil salah — hanya membuang pekerjaan yang sudah benar.

## Verifikasi

- `node --test apps/portal/lib/studio/director.test.ts apps/portal/lib/studio/produce.test.ts` — 28/28.
- `node --test apps/worker/capture-timeout.test.ts` — 1/1 (floor, skala, plafon, dan watchdog < plafon).
- Gerbang penuh: typecheck, build, unit, worker.