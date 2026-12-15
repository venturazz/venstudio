# Full Agent report: name why `agent-task` is off (worker 0.32.0)

Status: implemented.

## Ringkasan (Bahasa Indonesia)

`agent-task`, `muse-still`, `muse-attach`, `hermes-ask`, `hermes-skills` dan semua `skill:*` tidak ditentukan versi
worker, melainkan opt-in lokal di VM Muse: mode harus `hold`, file `agent-profile` harus berisi `muse-full`, dan
`VENSTUDIO_AGENT_TASKS` **tidak** boleh ada di environment karena nilai apa pun (termasuk `0`) menimpa file itu. Dua
worker dengan versi sama karena itu bisa melaporkan capability berbeda. Sebelumnya portal hanya menampilkan satu teks
generik untuk keempat sebab, sehingga salah satu Muse tampak "belum support" tanpa alasan yang bisa ditindak.

Sekarang worker mengirim keputusannya sendiri (`waiters.agent_status`), dan portal menyebut **satu** syarat yang belum
terpenuhi: mode bukan hold, override environment, atau profil belum diset.

## What changed

- `packages/protocol/src/index.ts` — `AgentStatusReport` (`profile`, `override`, `enabled`) di `ClaimRequest`; `WORKER_VERSION` 0.32.0.
- `apps/worker/venstudio-worker.ts` — `readAgentStatus` (dipakai `agentProfileEnabled`), snapshot `VENSTUDIO_AGENT_TASKS`
  sebelum proses menulisnya sendiri, dikirim pada setiap claim; `VERSION` 0.32.0.
- `apps/portal/db/migrations/0034_worker_agent_status.sql` — `workers.agent_status jsonb`.
- `apps/portal/app/api/worker/claim/route.ts` — validasi dan simpan.
- `apps/portal/lib/studio/worker-agent-status.ts` — `parseWorkerAgentStatus` dan `fullAgentReason` (pure).
- `apps/portal/lib/queue-reasons.ts` — alasan `agent-task` menyebut satu syarat, bukan tiga.
- `apps/portal/app/(app)/workers/page.tsx` — Full Agent check menampilkan `fullAgentReason`.

## Out of scope

Fleet-wide provisioning role and a per-worker "expected capability" contract; the portal still does not verify the
inbox hook itself (it cannot: the hook runs on the VM).
