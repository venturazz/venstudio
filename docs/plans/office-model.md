# Office model: multi-office video production (design only)

**Status: not built.** Nothing in this file exists in the code. It records the intended shape so the connector keys,
workers and tasks being built now do not make it harder later.

## Why

VenStudio is one studio today: one owner team, one set of channels, workers and keys. A production company with several
offices (for example a news desk and a kids' desk, or two countries) needs to share the software but not the data, the
workers or the spend. An **office** is that boundary.

## The office is the tenant boundary

An office owns its channels, workers, connector keys, agent keys, tasks, runs, assets and skills. A query that reads
any of these filters by `office_id`. Nothing crosses an office unless a rule says so (see "Shared things").

`office_id` goes on:

| Table | Notes |
| --- | --- |
| `channels` | A channel belongs to exactly one office. |
| `workers` | A worker serves one office. Enrollment codes carry the office. |
| `worker_connector_keys` | Inherited from the worker, stored for a direct filter and an index. |
| `agent_keys` | Hermes and other outside agents are per office. A key sees only its office. |
| `jobs`, `muse_tasks`, `muse_threads` | Inherited from the run or the key that made them. |
| `pipeline_runs` and their stages, reviews, QC | Inherited from the channel. |
| `assets`, `artifacts` | Inherited from the run or uploader. Files stay in one storage tree with the office in the path. |
| skills and style packs | Library skills stay global. Published and candidate skills are per office, with a flag to share. |

## Roles

Per office, per user: `owner`, `editor`, `viewer`.

- `owner`: manages workers and keys, approves publishing, sets budgets, invites people.
- `editor`: starts and steers runs, answers review items, cannot manage workers, keys or budgets.
- `viewer`: reads runs, artifacts and the timeline.

A user can belong to several offices with a different role in each. The current single-studio roles map to: studio owner
becomes owner of the default office. A platform-level `admin` (not a role in any office) creates offices and can read
audit logs, and nothing else.

## Pools and routing

- A **pool** is a named set of workers inside one office (for example "fast", "3D", "overnight").
- A channel has a **home worker** today (`channels.home_worker_id`, with the 0039 lock for jobs that inherited it). In
  the office model the channel gets an optional **home pool** next to it. Routing order for a job: explicit pin, then the
  channel's home worker, then the channel's home pool, then any ready worker of the office.
- Channel-agent routing (a channel's own Muse agent, as the facade's `agent` field names it today) maps to "the home
  worker of that channel". It stays an explicit lock and is never bypassed by pool routing.
- A job never runs on a worker of another office. The claim query adds `office_id = worker.office_id`.

## Budgets and quotas

Per office, per month and per day:

- worker-minutes (render time), Hermes tokens or calls, storage bytes, and published videos;
- soft limit (warn the owner) and hard limit (new runs and asks are refused with a clear message, running jobs finish);
- the connector caps already built (calls per key and per worker) stay per key, and an office-wide cap sits above them.

Usage is counted from existing tables (jobs, hermes calls, artifacts) into a per-office rollup, not from a new meter on
the hot path.

## Agent keys per office

Agent keys (`vsk_`) and connector keys (`vsw_`) each carry their office through their worker or their own row. A key
sees one office only. Creating a key is an office-owner action. A platform admin cannot read a key, only revoke it.

## Additive migration path

Every step is reversible and ships before the next one starts.

1. **Add** a nullable `office_id uuid` to each table above, and an `offices` table with one row: the **default
   office**. No code reads the column yet.
2. **Backfill**: set `office_id` of every existing row to the default office, in batches. Add indexes
   `(office_id, ...)` that match the busiest queries.
3. **Write path**: every insert sets `office_id` (from the session, the worker or the key). Reads still do not filter.
   A check script reports any row written without one.
4. **Read path**: add the filter to every query behind a flag, per route, with tests that a second office cannot see
   the first one's rows (the same shape as the connector's cross-worker tests).
5. **Enforce**: make the column `NOT NULL`, add foreign keys, turn the flag on everywhere, remove the fallback to the
   default office.

A single-office studio never has to know: it stays in the default office and nothing in its day changes.

## Shared things, on purpose

Some things stay global: the curated skill library, the style packs, the worker release and its signing key. An office
may opt in to share its published skills with another office by name. Sharing is explicit and one way per grant.

## Not built

All of it: the `offices` table, `office_id` columns, roles, pools, budgets, per-office keys and routing. The connector
(see [../muse-connector.md](../muse-connector.md)) is built for a single studio, one key per worker, which is the
smallest piece that this design needs and does not conflict with it.
