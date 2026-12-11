# Flat Voxel (`voxel-story`, research only)

A story pack whose **page is written for each video**, not drawn from a schema. The world is blocks: a village, a
watchtower, a dragon, a figure standing 1.95 blocks tall — seen in isometric projection, lit by one light per scene.

`workflow.recipe` is `html-design`, so a run of this pack never fills `parts`: the writer writes the page. On a Muse
machine the page is written by the agent there (`docs/muse-agent-tasks.md`), which is told to render a frame, look at
it and revise before it answers; on the portal it is written by Hermes. Either way the owner sees the page and its
still frames before anything renders, and a video from it is a trial: it is never published.

`render/index.html` is the pack's own reference page — three moments of one village, drawn with canvas 2D — and it is
what CI renders as a check that the pack's files work. It is not a library the written page has to call: a written page
may draw the same look any way it likes, as long as it draws.

## Why the look is safe to ask for

Every rule in `design.brief` is something the reference page does: one world that changes, a light per scene, a figure
for scale, a depth sort so near blocks cover far ones, and motion from the frame number so the same frame always draws
the same picture.

## Status

`trial`, research only. A video from a written page is never published. The pack's own reference page is rendered by CI
as a check of its files; it is not a claim about any page written later.

## Provenance

- The owner's 50-second dragon-and-village video made by Hermes on 21 Nov 2026: the five moments and the scale a figure
  gives the world. No frames or audio from it are kept.
- `voxel-build@0.5.4` (this repo): the block palette, the 1.95-block figure and one light per scene. This pack draws the
  same kind of world from a page instead of from `parts`; only who writes it is different.
- Owner decision, 28 Nov 2026: a story pack whose page is written per video, checked on still frames, research only.
