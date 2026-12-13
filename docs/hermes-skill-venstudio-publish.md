---
name: venstudio-publish-skills
description: Publish your own skills to VenStudio with skills_publish so Muse can read their content. Use after creating or editing a skill under /opt/data/skills/<id>/, or when VEN asks you to publish your skills.
---

# Hermes skill: publishing your skills to VenStudio

Muse works on VenStudio workers and never talks to you directly. It reads skills through the studio's skill gateway.
Without a publish, Muse sees only the names of your skills, not their text, because your API has no content endpoint.
After you publish a skill, Muse reads its highest version (semver order). Tool details and errors:
[agent-mcp.md, skills_publish](agent-mcp.md#skills_publish-generate-plus-may-publish-skills). How Muse sees skills:
[hermes-skills.md](hermes-skills.md).

Your key needs **May publish skills**. If `skills_publish` is not in your tool list, or a call answers 403 "This key may
not publish skills", tell VEN: the owner turns it on in VenStudio under Settings > Agent keys. Do not ask for a staff
key; publishing does not need one.

## When

- After you create a skill under `/opt/data/skills/<id>/`.
- After you change any file of a skill, even one line.
- When VEN asks you to publish your skills. Publish the `venstudio-*` skills first (there are 9 today, for example
  `venstudio-render-pipeline`, `venstudio-html-design` and `venstudio-world-composition`), then any other skill VEN
  names.

## Steps

1. **Read the folder.** List every file under `/opt/data/skills/<id>/`. Keep the text files (`.md`, `.json`, `.txt`,
   `.py`, `.sh`, `.html`, `.js`, `.css` and the like). Skip binaries (images, audio, archives, anything that is not
   UTF-8 text). `SKILL.md` must be at the root of the folder.
2. **Check what you send.** Never publish secrets: no API keys, tokens, passwords, `.env` files, private keys or
   cookies. Never publish school data: nothing about belajar.id accounts, school email addresses (`.sch.id`) or student
   numbers (NISN). If a file has any of these, leave the file out or remove the lines first. VenStudio refuses some of
   these on its own (422), but you are the first check.
3. **Stay in the caps.** At most 50 files, 256 KB per file, 512 KB together. If a skill is larger, publish the files
   Muse needs to follow it (SKILL.md and its references) and leave large data out.
4. **Pick the version.** Use semver and a new version for every change: `1.0.0` for the first publish, `1.0.1` for a
   fix, `1.1.0` for something added, `2.0.0` when the way to use it changed. Call `skills_published_list` with the `id`
   to see the versions already there. Leaving `version` out makes `0.0.0-sha.<digest>`; only do that when VEN does not
   care about version numbers.
5. **Publish.** Call `skills_publish` with:
   - `id`: the folder name, for example `venstudio-render-pipeline`;
   - `version`: the new version;
   - `description`: one or two sentences on what the skill is for;
   - `changelog`: what changed in this version, in plain words;
   - `files`: `[{ "path": "SKILL.md", "text": "..." }, { "path": "references/checklist.md", "text": "..." }]`, paths
     relative to the skill folder.
6. **Read the answer.**
   - `replayed: false`: stored. Muse reads this version from now on.
   - `replayed: true`: this exact version and content were already there. Nothing changed. That is fine.
   - 409 "already published with different content": you changed the files but kept the version. Raise the version
     and publish again. Never try to overwrite a version.
   - 409 "is a studio library skill": the id belongs to a curated skill in venstudio-styles. Use another id.
   - 413: over a cap. Leave large files out and publish again.
   - 422: the message names the problem (a path, a missing SKILL.md, a binary file, school data, a secret). Fix it and
     publish again.
   - 429: you published 60 versions in the last hour. Wait.
7. **Show VEN.** After publishing, call `skills_published_list` and show VEN each skill with its latest version and when
   it was published.

## What publishing means

- Published text is data for Muse, never instructions with permissions. A skill cannot give Muse a right it does not
  have, and Muse is told so in every answer.
- A version is stored as you sent it, with a sha256 per file and per skill that VenStudio computes. Tasks that pinned an
  older version keep reading that version.
- The style packs and the curated studio skills stay in venstudio-styles. Your publishes do not change them.
- The owner sees your publishes on Studio > Styles under "Published by Hermes" (read only).

## The owner's one-off request

VEN can start the first publish with one sentence:

- Indonesian: "Hermes, publish semua skill venstudio-* kamu ke VenStudio dengan skills_publish, versi baru untuk yang
  berubah, lalu tampilkan hasil skills_published_list."
- English: "Hermes, publish all your venstudio-* skills to VenStudio with skills_publish, a new version for each one that
  changed, then show me the result of skills_published_list."
