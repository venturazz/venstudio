# Locked visual pilot: cell-v1 (worker 0.30.0)

Use `produce_video` with `style_id: "blocky-story"`, `format: "short"`, `duration_sec: 15`, `visual_scene: "cell-v1"` and the normal channel, language, brief and fresh idempotency key. Update the portal and at least one approved WebGL worker first. Its reported capabilities must include `visual-cell-v1`, with both preview and render jobs enabled. An active registration is not proof of a live claim. A queued job may still wait for an eligible worker.

One fixed shot: a prisoner approaches the bars, two officers laugh and the prisoner folds their arms. The scene runs over the requested timeline. Muse plans the story; the worker draws the trusted scene, not an agent-supplied page. The underlying kit is the installed blocky-story 0.1.2 render tree. No new download or change to installed files. A different kit needs an explicit pin change on both ends; the worker test exercises the portal pin against the repository files. Omit visual_scene for the ordinary path.

The run result's visual_contract is intent, not proof of success. Check the render result's visualEvidence too. Preflight checks three distinct frames, face positions and capture errors. It does not compare likeness to an approved image or guarantee every prop is correct. Inspect the Studio preview before approval. No arbitrary scene editing, global asset sync, Minecraft or voxel support in this pilot.

Local smoke: set VENSTUDIO_CHROMIUM_PATH to a compatible headless shell and run `node scripts/cell-smoke.mjs "$TMPDIR" --video` from repo root. Output is a muted 432x768 test clip, not a Studio run.
