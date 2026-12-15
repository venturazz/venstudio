Status: implemented first slice, not a production rollout.

## Ringkasan (Bahasa Indonesia)

`venstudio-styles` tetap menjadi sumber pack, skill berkas, dan kit yang ditinjau. Registry membaca `styles/lock.json` dari hasil sinkronisasi repo itu, bukan katalog kedua yang diisi manual. Hermes `skills_publish` tetap untuk panduan teks. Skill pribadi tidak otomatis menjadi paket yang dapat dijalankan. Kandidat bukan persetujuan.

## Current boundaries

- `director.startRun` freezes the selected pack and its declared skill and kit dependencies. `run_result.asset_lock` describes intent. Entries without a skill link are pack-only, not evidence of asset use. A new scene is not automatically authored by this change. Application-specific visual QC remains separate.
- `registryLock` checks for drift before ordinary preview/render dispatch. Worker `verifyRegistry` compares the installed index, template if provided and declared skill/kit files before locked jobs. `claimJob` excludes clients without asset-lock-v1. A stale index can still be refused at execution. Jobs created before the lock keep legacy behavior. Only the pilot requires its own scene-specific GL checks. The digest is not proof that an agent used a given material.
- Update portal and workers together: if no worker reports asset-lock-v1 new locked jobs wait. Use a staging channel first, verify preview, render and the result lock before wider rollout. Do not downgrade workers with pinned jobs outstanding. Restore exact bundles on drift, or start a fresh run.

## Reproduce from repository root (Node 24)

1. `node scripts/verify-asset-registry.mjs` installs the real vendored skills and pack index in disposable storage and rejects a modified shared kit. No script from a skill runs.
2. `node scripts/hermes-candidates.mjs "$HERMES_HOME/skills/creative" > "$TMPDIR/review.json"` produces local metadata only. Repeat to discover changes. It is not a daemon. The name check against bundled skills does not search the text-only database. External paths are a heuristic on the entry document. Inspect all linked files manually, including licensing, runtime requirements and private data.
3. To prepare a candidate, select ONE row, preserve id/path/sha256, add reviewed and redistributable true after review, include (explicit relative paths including SKILL.md), description, version, requires, packs, optional kit, and source {repo, commit, path, licence, copyright} from real reviewed provenance. Run `node scripts/hermes-candidates.mjs "$HERMES_HOME/skills/creative" "$TMPDIR/one.json" "$TMPDIR/candidates"`. No automatic upload, overwrite or execution. Validate with the styles repo, review separately before inclusion. The entire signed skills bundle has a 9 MiB decoded budget. CI exercises serialization and installation, not just schema validation.
4. `node scripts/hermes-candidates.mjs --assets DIR` inventories supported visual/audio binaries only. Review that manifest. Append `CACHE_DIR EXPECTED_SHA256` to stage and verify blobs locally. Repeating it should copy zero unchanged objects. Keep cache outside source. Metadata, licences and scripts need separate review. This cache is not a remote download service.

## Next independent releases

1. Approved large asset transport: signed manifests with explicit entrypoints and licence records, resumable worker retrieval, limits and rollback. Do not put large libraries inside the current skills JSON.
2. Expose per-worker readiness, approvals, diffs and rollback in Studio. Verify via UI and real claims on a staging channel.
3. Reviewed Muse proposals through the existing issue bridge; no automatic adoption. Visual reference evaluation and dynamic scenes need their own live acceptance tests.
