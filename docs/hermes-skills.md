# Hermes skills for Muse (Phase 3, worker 0.24.0)

A Muse task can look up the studio's skills while it works, and tell VEN when a skill is wrong. It does this through
the same `tools/venstudio` bridge as [muse-bridge.md](muse-bridge.md), with four more commands. Muse never talks to
Hermes and never edits a skill.

## The path

```
Muse (agent) -> tools/venstudio -> worker (bridge.json, task token) -> VenStudio portal gateway -> library (vendored styles)
                                                                                              \-> Hermes GET /v1/skills (names only)
```

The portal answers. The worker only shapes the request, so `HERMES_API_KEY` stays in the portal and no Hermes key is
ever on a worker.

## Where skills come from, and the honest gap

- The vendored library (`styles/skills/`, `styles/lock.json` with a sha256 per file) is authoritative for content and
  version. Only the current version of a skill is vendored, so `hermes-list-skill-versions` lists that one.
- The Hermes API (`GET /v1/skills`) gives names and descriptions only. It has no content endpoint and no versions. A
  skill that exists only there has source `hermes-live` and `content_available: false`: Muse can see it exists but cannot
  read it.
- The next step is for Hermes to publish its skills into `venstudio-styles`. Then they are in the library, with content,
  versions and digests, and the gap closes without a worker change.

## Tools

| `tools/venstudio` command | Portal tool | What it does |
| --- | --- | --- |
| `hermes-search-skills <need words...> [--limit N]` | `hermes-search-skills` | Ranked skills for a need (limit 1 to 20, default 8). |
| `hermes-get-skill <id> [--version x.y.z] [--file <path>]` | `hermes-get-skill` | One file of a skill, `SKILL.md` by default. Paths are relative to the skill's `files/` folder. At most 48 KB of one file per answer. |
| `hermes-list-skill-versions <id>` | `hermes-list-skill-versions` | The versions the library has. |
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
- A worker reports `hermes-skills` only with `VENSTUDIO_AGENT_TASKS=1` and after a local self-check: it writes a
  throwaway bridge, checks `bridge.json` is 0600 and `tools/venstudio` is executable, and parses a sample of each command.

## Rolling out 0.24.0 to one worker first

The update mode on the Workers page is global (Automatic, Approve each update, Off), not per worker. To try 0.24.0 on one
worker: set **Approve each update**, approve v0.24.0 on one worker card, run a Muse task that searches and reads a skill,
check the job events, then choose **Approve all** (or switch back to Automatic). Older workers keep working: they just do
not report `hermes-skills`, and the portal gives them no skill access.

## Out of scope

- A direct worker to Hermes connection.
- A separate `hermes-bridge` pack format.
- Canary percentages.
- Phase 4: `request_stage`, render and QC from Muse, routing, webhooks, and `muse_repair_job`.
