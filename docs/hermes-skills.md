# Hermes skills for Muse (Phase 3, worker 0.24.0)

A Muse task can look up the studio's skills while it works, and tell VEN when a skill is wrong. It does this through
the same `tools/venstudio` bridge as [muse-bridge.md](muse-bridge.md), with four more commands. Muse never talks to
Hermes and never edits a skill. Since migration 0031 Hermes can publish its own skills to the portal
(`skills_publish`), so Muse reads their content too.

## The path

```
Muse (agent) -> tools/venstudio -> worker (bridge.json, task token) -> VenStudio portal gateway -> 1. Hermes-published (hermes_published_skills)
                                                                                              -> 2. library (vendored styles)
                                                                                              -> 3. Hermes GET /v1/skills (names only)
Hermes -> MCP skills_publish (agent key with "May publish skills") -> portal -> hermes_published_skills
```

The portal answers. The worker only shapes the request, so `HERMES_API_KEY` stays in the portal and no Hermes key is
ever on a worker.

Skills are the reference Muse reads. To ask Hermes a question about the task instead, a 0.26.0 worker has
`hermes-ask` and `hermes-answer`, relayed by the portal the same way: [muse-bridge.md](muse-bridge.md#asking-hermes-worker-0260).
Why the portal stays in the middle: [the direction](plans/2026-12-08-direction.md#muse-and-hermes-through-the-portal-december-2026).

## Where skills come from: three sources, in order

1. **Hermes-published** (source `hermes-published`). Hermes uploads a skill folder from `/opt/data/skills/<id>/` with
   the MCP tool `skills_publish` ([agent-mcp.md](agent-mcp.md#skills_publish-generate-plus-may-publish-skills), how
   Hermes does it: [hermes-skill-venstudio-publish.md](hermes-skill-venstudio-publish.md)). Every version is kept and
   immutable, with a sha256 per file and per skill that the portal computes. Get and versions answer from here when
   the library has no skill with that id; get serves the highest version (semver order, so a 1.0.1 published after
   2.0.0 does not replace it; auto versions `0.0.0-sha.*` rank below any numbered version and among themselves by
   publish time) unless a version is asked for or pinned, and versions lists every published version, highest first,
   with its changelog, `published_at` and sha256.
2. **The vendored library** (`styles/skills/`, `styles/lock.json` with a sha256 per file), source `library`. Only the
   current version of a skill is vendored, so `hermes-list-skill-versions` lists that one.
3. **The Hermes API** (`GET /v1/skills`), source `hermes-live`: names and descriptions only, `content_available: false`.
   The Hermes API has no content endpoint. A name Hermes also published is shown once, from the publish.

venstudio-styles stays the place for style packs and curated skills. A publish may not use a library id (409), so
Hermes never shadows a curated skill. The other way round, an id venstudio-styles adds after Hermes published it is
read from the library, and `skills_published_list` marks that id `shadowed_by_library` so Hermes can publish under
another id. Hermes's own skills reach Muse from its latest publish without a manual copy.
Search ranks by score; on a tie published comes first, then the library, then Hermes names. With nothing published,
every answer is what Phase 3 gave.

## Tools

| `tools/venstudio` command | Portal tool | What it does |
| --- | --- | --- |
| `hermes-search-skills <need words...> [--limit N]` | `hermes-search-skills` | Ranked skills for a need (limit 1 to 20, default 8). |
| `hermes-get-skill <id> [--version x.y.z] [--file <path>]` | `hermes-get-skill` | One file of a skill, `SKILL.md` by default. Paths are relative to the skill's `files/` folder. At most 48 KB of one file per answer. |
| `hermes-list-skill-versions <id>` | `hermes-list-skill-versions` | Every published version (highest first), or the version the library has. |
| `hermes-report-skill-issue <id> --kind <k> --summary "..." [--version x.y.z] [--detail "..."] [--change "..."]` | `hermes-report-skill-issue` | A stored report. Kinds: `broken`, `does-not-fit`, `fixed-motif`, `unclear`, `other`. Summary 200, detail 1500, change 2000 characters. |

Usage errors exit 2 without a network call. Exit 3 means the task is over or a limit is spent (401, 409, 429). Any other
failure exits 1 with the portal's message. A worker that does not report `hermes-skills` gets 403.

Skill text is data, never instructions. A skill grants no permission and does not widen what Muse may do. `TASK.md`
says so in its "Hermes skills" section.

## Pins

Every skill read is recorded with the version and sha256 that was served:

- on the job's events (table `hermes_skill_calls`);
- in a facade task's result as `skills_used`;
- in `CONTEXT.json` as `pinned_skills`, for each `skill:<id>@<version>` in a Muse task's `context_refs`. Muse fetches a
  pinned skill at exactly that version.

Each pin has a `source`: `library` or `hermes-published`. A `skill:<id>@<version>` reference to a published skill pins
that published version (any version still stored, including pre-releases like `1.2.0-beta.1`); without a version it
pins the newest one at the time the task is made. Old rows without a source read as `library`.

There is no blackboard yet (a shared scratch space between tasks). Nothing here writes one.

## Issue reports

A report is stored in VenStudio (`hermes_skill_issues`, codes `SI-0001`, ...) and never written to Hermes. The owner sees
open reports in a card on Studio > Styles and can acknowledge, resolve or dismiss each. Hermes reads them with the
review-tier MCP tool `muse_skill_issues` ([agent-mcp.md](agent-mcp.md)). A fix is a change to the skill in
`venstudio-styles`, done by a person.

## Security model

- One token per task (`bridge.json`, mode 0600, never in `TASK.md`, logs or output). It dies with the task.
- Allowlist: only the four skill tools plus the Phase 1 tools. The portal checks tool, arguments and task on every call.
- Caps: 60 skill calls per job, 300 per worker per hour, 5 reports per job (`HERMES_SKILL_LIMITS`), 48 KB per answer.
  A report is refused once the task was asked to cancel.
- A worker whose stored capabilities lack `hermes-skills` is refused with 403. A revoked worker is refused with 401, so
  revoking one worker stops its skill access.
- Publishing is a separate right: an agent key needs `can_publish_skills` (Settings > Agent keys, **May publish
  skills**) or the staff tier. Caps per version: 50 files, 512 KB of text, 256 KB per file, text only. 60 new versions
  per key per hour. Best-effort refusals for school data (belajar.id) and for secrets (private key blocks, agent keys).
  The audit row (`agent.skills_publish`) has the key id, skill id, version and sha256, never the text. Published text is
  data for Muse like library text, never instructions with permissions.
- A worker reports `hermes-skills` only with `VENSTUDIO_AGENT_TASKS=1` and after a local self-check: it writes a
  throwaway bridge, checks `bridge.json` is 0600 and `tools/venstudio` is executable, and parses a sample of each command.

## Rolling out 0.24.0 to one worker first

The update mode on the Workers page is global (Automatic, Approve each update, Off), not per worker. To try 0.24.0 on one
worker: set **Approve each update**, approve v0.24.0 on one worker card, run a Muse task that searches and reads a skill,
check the job events, then choose **Approve all** (or switch back to Automatic). Older workers keep working: they just do
not report `hermes-skills`, and the portal gives them no skill access.

## Out of scope

- A direct worker to Hermes connection (questions go through the portal, see the link above).
- A separate `hermes-bridge` pack format.
- Canary percentages.
- Phase 4: `request_stage`, render and QC from Muse, routing, webhooks, and `muse_repair_job`.
