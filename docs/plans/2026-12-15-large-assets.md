Status: implemented first slice, not a production rollout.

## Ringkasan (Bahasa Indonesia)

Aset besar (GLB, tekstur, audio) tidak muat dan tidak boleh masuk ke bundle skill JSON yang sudah ditandatangani. Slice ini menambah jalur distribusi terpisah: portal menandatangani manifest per worker, worker memverifikasi tanda tangan, lalu mengunduh hanya blob yang hilang atau rusak ke cache lokal. Tidak ada URL jarak jauh, tidak ada executable, tidak ada proxy. Operator menyiapkan manifest dengan `scripts/stage-large-assets.mjs` dari direktori aset yang sudah ditinjau; tidak ada unggahan otomatis dari Hermes.

## Current boundaries

- Opt-in: `VENSTUDIO_LARGE_ASSETS=1` pada worker, dan manifest hanya untuk UUID worker itu. Worker tanpa flag mengabaikan jalur ini; run lama tidak terpengaruh.
- Sinkronisasi hanya di antara job, tidak pernah di tengah render. `checkEveryMs` mengatur interval; kegagalan tidak membatalkan job yang sudah berjalan.
- Tidak ada transport aset dari Hermes ke portal di PR ini. Hermes tetap mengembangkan skill; `scripts/hermes-candidates.mjs` dari PR #73 menemukan kandidat teks. Aset besar tetap lokal sampai operator menyalinnya ke `ARTIFACT_DIR/large-assets/blobs` dan menulis manifest per worker.
- Verifikasi: Ed25519 tanda tangan portal + SHA256 per blob + limit ukuran + allowlist ekstensi. Blob yang rusak diperbaiki otomatis; blob yang berubah sumber ditolak.
- `VISUAL_ASSETS.json` di inbox memberi Muse path ke set yang sudah terverifikasi, tetapi tidak memaksa penggunaan. Muse tetap bertanggung jawab atas hasil visual.
- Tidak ada rollback otomatis versi portal-side; `--revoke` menghapus manifest worker, lalu worker berikutnya melihat 204 dan menghapus pointer lokal.

## Reproduce from repository root (Node 24)

1. `node --test apps/worker/large-assets.test.ts` — server lokal, Ed25519, rollback, repair, reuse, download gagal.
2. `ARTIFACT_DIR=/tmp/assets node scripts/stage-large-assets.mjs --stage /opt/data/robloxkit/assets_lib <worker-uuid> 1.0.0 actors` — 40 GLB asli dipindai, disalin ke cache konten-teralamat, manifest ditulis. Ulangi: `copied: 0`.
3. `ARTIFACT_DIR=/tmp/assets node scripts/stage-large-assets.mjs --list` dan `--revoke <worker-uuid>`.

## Next independent releases

1. Portal-side approval UI dan diff per worker, dengan rollback versi yang tersimpan.
2. Hermes-side exporter yang menulis kandidat ke `ARTIFACT_DIR/large-assets/staging/` untuk ditinjau, bukan ke repo styles.
3. On-demand fetch: worker mengunduh blob hanya ketika run membutuhkannya, bukan saat idle.
4. Dashboard Skill Manager yang menampilkan status sinkronisasi per worker.
