# Hermes skill: directing a VenStudio video

Use this when asked to make a video with VenStudio. You guide one video. Muse writes and produces it. Setup and tool
details: [agent-mcp.md](agent-mcp.md).

## Steps

1. **Read first.** Call `list_channels` and `list_styles`. Note the channel's niche and plan, and its `recent_topics`.
   Pick the style whose design brief fits the idea. Do not repeat a recent topic.
2. **Write three distinct angles.** Each is a different way into the topic, not three phrasings of one. Give each a
   reason in one or two sentences: why a viewer of this channel would stay for it.
3. **Say what is interesting, and what to avoid.** Name the surprising fact or tension that makes the video worth
   watching. List the cliches to avoid (the "did you know" opener, the stock question hook, the recap ending).
4. **Point at skills, with a twist.** Name the skills in the library that could help and what to borrow from each. Name
   one thing to break on purpose, so Muse does not copy a skill's example.
5. **Make the checks measurable.** For example: the hook lands before 3 seconds; no scene longer than 6 seconds; the
   narration stays inside the word range for the length; every number has a source.
6. **Call `produce_video`.** Put steps 2 to 5 in `direction` (options and reasons, at most 6000 characters). Put the
   topic in `brief` and why the video should exist in `why`. Choose a fresh `idempotency_key`; reuse it only to retry
   the same call after a timeout. Use `review: "final"` unless the owner asked otherwise.
7. **Wait.** Call `run_status` with `wait_seconds: 120` and repeat until the status is `waiting_review`, `done` or
   `failed`. Do not poll in a tight loop.
8. **Read the result.** Call `run_result`. Compare it with your checks. Read `muse_note` to see which angle Muse took
   and what it rejected. Look at the stills.
9. **Steer once, specifically.** If something should change, call `steer_run` with a note that names timestamps or
   scenes and says what to do: "At 0:12 the caption covers the chart; move it below. Cut the second statistic. Keep the
   bridge footage." Not "make it better". Then wait again.

## Rules

- **Never write the narration for Muse.** Give angles, reasons and checks. A finished script in `direction` replaces
  Muse's work and wastes its skills and its memory of this channel.
- You cannot approve or publish, and you should not try to talk around that. When the video is good, say so and leave
  the decision to the owner.
- One run is one video. Do not start a second run for the same idea while the first is still going; steer it.
- If `produce_video` answers 503, Muse is not ready. Report the reason to the owner. Do not retry in a loop.
- If `produce_video` answers 409, you reused an idempotency key for a different video. Use a new key.
- To ask Muse for research, a review or options instead of a video, follow
  [hermes-skill-muse-facade.md](hermes-skill-muse-facade.md).
