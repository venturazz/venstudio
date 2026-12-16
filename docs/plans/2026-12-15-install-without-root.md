# Install tanpa root: satu langkah istimewa, bukan seluruh installer

Status: implemented (`install.sh`, portal setup message).

## Masalahnya

Pesan setup dari **Workers → Add a worker** meminta satu perintah besar:

```
sudo bash install.sh --portal ... --code ... --mode hold --with-remotion --profile muse-full --inbox-confirmed
```

Root sebenarnya hanya perlu untuk **satu** hal: pustaka sistem headless Chromium. Sisanya — Node.js, ffmpeg, worker,
enrollment, renderer — semuanya masuk ke direktori milik akun biasa. Yang terjadi di lapangan: agen di VM Muse menolak,
karena (a) perintah pertama yang ia lihat adalah gerbang "STOP if unavailable" yang tidak bisa ia verifikasi, (b) `sudo`
atas skrip hasil unduhan adalah pola yang paling sering ditolak, dan (c) kode sekali-pakai ditempel di pesan.

## Perubahan

### `apps/worker/install.sh`

- **`--check`** — melaporkan apa yang sudah ada (node, ffmpeg, pustaka Chromium, direktori, enrollment) dan berhenti
  tanpa mengubah apa pun. Exit **0** = install tidak perlu root; exit **1** = perlu `--system-deps-only`. Pustaka
  diperiksa lewat *soname* di cache `ldconfig`, bukan nama paket, karena apt mengganti nama paket antar rilis (t64).
- **`--system-deps-only`** — hanya memasang pustaka Chromium sebagai root, lalu keluar. Tidak membuat akun, tidak
  `chown`, tidak mengunduh worker, tidak enroll. Wajib root; tanpa root keluar dengan kode 2 dan pesan yang jelas.
- `install_system_deps` diangkat keluar dari blok root supaya kedua jalur memakai satu definisi.

### Pesan setup (`apps/portal/app/(app)/workers/actions.ts`)

Urutan baru: unduh → verifikasi sha256 → `--check` → (hanya bila perlu) `sudo ... --system-deps-only` → install dan
enroll **tanpa sudo**. Gerbang "verify the hook first / STOP if unavailable" dihapus dari depan; catatan inbox
dipindah ke belakang sebagai hal yang diperiksa **setelah** hold pertama, karena hook itu hanya dipakai `agent-task`,
bukan render.

## Yang sengaja tidak diubah

- Jalur root sekali-jalan tetap ada dan tetap benar: `sudo bash install.sh ...` memasang pustaka lalu menyerahkan
  direktori ke akun yang sudah memilikinya (`stat -c %U`), atau ke `--user NAME`. Deteksi pemilik itu **sudah ada**
  sebelumnya (baris 100-104) dan tetap dipakai.
- Tidak ada versi worker yang naik: yang berubah hanya `install.sh` dan teks pesan. Portal menghitung sha256
  `install.sh` yang disajikan, jadi pemeriksaan sha256 di pesan tetap valid.
- `--stay-root` tidak berubah.

## Verifikasi

- `node --test apps/worker/install-script.test.ts` — 10/10, termasuk tiga baru: `--check` yang menolak menyentuh mesin
  (tidak ada `useradd`/`chown`/`npx`), `--check` yang menyatakan "ready without root" saat pustaka lengkap, dan
  `--system-deps-only` yang hanya memanggil `install-deps`.
- Smoke nyata: `bash install.sh --check --with-remotion` di host tanpa pustaka lengkap → exit 1 dengan daftar soname
  yang hilang; `--system-deps-only` tanpa root → exit 2.
- Gerbang penuh: typecheck, build, unit, worker.

## Ditambahkan setelahnya (2026-12-15): jalur tanpa root untuk pustakanya

Rencana di atas memperlakukan pustaka Chromium sebagai satu-satunya hal yang menuntut root, sehingga `--check` keluar 1
bila pustaka kurang. Itu benar selama root adalah satu-satunya jalan memasangnya. Ternyata bukan: berkas `.deb`-nya
publik dan `dpkg-deb -x` ke `<home>/libs` tidak menyentuh apa pun di luar direktori worker, jadi install bisa
memasangnya sendiri tanpa hak istimewa. Perubahan lanjutan itu:

- `--check` keluar **0** bila pustaka kurang tetapi bisa di-unpack sendiri (menyebut `<home>/libs`), dan keluar **1**
  hanya bila jalan itu tertutup: `--no-user-libs`, atau tidak ada `apt-get`/`dpkg-deb`.
- `--system-deps-only` menjadi **salah satu dari dua** jalan, bukan satu-satunya. Isinya tidak berubah.
- Pesan setup portal tidak perlu menyuruh `sudo` sebelum mencoba install.

Alasannya praktis: di mesin yang sudo-nya tidak ditawarkan (atau tidak mau diberikan, karena installernya memang
menjalankan kode dari portal), jalan "satu perintah root" membuat worker tidak bisa dipasang sama sekali — dan itu
bertentangan dengan tujuan pemasangan otomatis.
