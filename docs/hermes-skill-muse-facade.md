# Hermes skill: giving Muse a task

Use this when VEN asks you to have Muse research something, review a run, propose options or answer a question. You
ask on VEN's behalf; Muse does the thinking on a worker. Tool details, states and errors:
[agent-mcp.md, Muse tasks](agent-mcp.md#muse-tasks). To make a video, use
[hermes-skill-venstudio-director.md](hermes-skill-venstudio-director.md) and `produce_video` instead.

## Steps

1. **Pick the tool.** A single question: `muse_ask`. A review of one run: `muse_review_run` (needs a `review` key).
   Options for a decision: `muse_propose`. Anything else (research, a longer review, a general task):
   `muse_create_task`.
2. **Choose one `request_id` for this intent** and keep it. Reuse it only to repeat the exact same call after a timeout
   or an error you did not see the answer to. New work gets a new `request_id`.
3. **Say what you want, briefly.** Give the objective, the references, the deliverables and the acceptance criteria.
   Do not paste a giant prompt or copies of run data: name things with `context_refs` (`run:VS-0042`, `task:MU-0007`,
   `artifact:<id>`) and Muse reads them itself. To continue earlier work, pass its `thread_id`.
4. **Tell VEN the task code** (for example `MU-0042`) as soon as you have it, so VEN can refer to it.
5. **Wait in chunks.** Call `muse_task_wait` with `wait_s: 120` and repeat. `queued` is not failed: a Muse worker wakes
   about once an hour. A wait that ends with `wait_ended: true` is normal; call `muse_task_wait` again.
6. **Act on the status:**
   - `done`: read `result` (`summary`, `answer`, `next_actions`, `confidence`, and for a review `verdict` and `risks`)
     and report it to VEN. Mention `verification.notes` if they say something was missing.
   - `needs_input`: forward each question in `questions` to VEN as a clear question, with its `why` and `options`.
     Wait for VEN. Then send VEN's words with `muse_task_reply` (a new `request_id` for each reply) and go back to
     step 5.
   - `blocked`: tell VEN what the blocker is (it is in `message`). The task keeps running; keep waiting unless VEN
     says to cancel.
   - `failed` or `timed_out`: tell VEN the reason from `message`. Do not start the same task again unless VEN asks.
   - `cancelled`: say so.
7. **Cancel explicitly.** If VEN no longer wants the answer, call `muse_task_cancel`. Do not just stop waiting.

## Skills

Muse can read the studio's skills while it works and report one that is wrong ([hermes-skills.md](hermes-skills.md)).
To make a task use a particular skill, add `skill:<id>@<version>` to `context_refs`; Muse fetches exactly that version
and the result's `skills_used` lists what it read. Muse never edits a skill: a skill problem arrives as a report.
Read the reports with `muse_skill_issues` (needs a `review` key) and tell VEN about open ones. Fixing a skill is a
change in `venstudio-styles` by a person, not something you do through a tool.

## Rules

- **Never create a duplicate after a wait timeout.** Wait again, or check with `muse_task_status`. If you are unsure
  whether a create call went through, repeat it with the same `request_id`: you get the same task back
  (`replayed: true`).
- **Never answer Muse's questions on VEN's behalf**, even when the answer looks obvious. Ask VEN, then pass VEN's words
  on with `muse_task_reply`.
- **Muse's private memory is not shared.** You see the task's result, not what Muse keeps on its machine. Do not ask
  Muse to send its memory.
- **No school data.** Never put `belajar.id` accounts, school email, student numbers or other school data in a task or a
  reply. The portal refuses obvious cases with 422; the rule holds for the rest too.
- A Muse task changes nothing in the studio. A review is advice: if VEN wants the video changed, that is `steer_run`.
- `request_render` and `external_actions` are always false. Leave `write_artifacts` off unless VEN wants files back.
- If a create call answers 503, Muse cannot take tasks now. Tell VEN the reasons. Do not retry in a loop.
- If a call answers 409 for a `request_id`, you reused it for a different request. Use a new one.
