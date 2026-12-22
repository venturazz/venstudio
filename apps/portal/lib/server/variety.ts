import "server-only";
import { db } from "./db.ts";
import { readProduce, libraryOfResult } from "../studio/produce.ts";
import { footprintOf, VARIETY_K, type Footprint } from "../studio/variety.ts";

/**
 * Variety gate, database side (rules in studio/variety.ts). Reads the channel's last produced videos of the same
 * template (so the same style) from the idea stage output of each run, and what the worker reported for a produce job.
 * Both fail soft: a history that cannot be read is an empty history, never a failed run.
 */

/** The last VARIETY_K produced videos of this channel and template, newest first, other than `runId`. */
export async function loadVarietyHistory(run: { id: string; channelId: string | null; templateId: string | null }): Promise<Footprint[]> {
  if (!run.channelId || !run.templateId) return [];
  try {
    const rows = await db()`
      SELECT r.code, s.output
      FROM pipeline_runs r
      JOIN LATERAL (
        SELECT output FROM pipeline_stages
        WHERE run_id = r.id AND stage = 'idea' AND output ? 'produce'
        ORDER BY attempt DESC LIMIT 1
      ) s ON true
      WHERE r.channel_id = ${run.channelId} AND r.template_id = ${run.templateId} AND r.id <> ${run.id} AND r.state <> 'cancelled'
      ORDER BY r.created_at DESC
      LIMIT ${VARIETY_K}
    `;
    const out: Footprint[] = [];
    for (const r of rows) {
      const p = readProduce(r.output);
      if (p) out.push(footprintOf(p, typeof r.code === "string" ? r.code : ""));
    }
    return out;
  } catch (err) {
    console.error("variety: history not loaded", run.id, err);
    return [];
  }
}

/** What the worker said of a finished produce job: its measuring result and the skill ids of its library. */
export async function produceJobFacts(jobId: string): Promise<{ measure: unknown; library: string[] | undefined }> {
  try {
    const [j] = await db()`SELECT result FROM jobs WHERE id = ${jobId}`;
    const result = j?.result as Record<string, unknown> | null | undefined;
    return { measure: result && typeof result === "object" ? result.measure : undefined, library: libraryOfResult(result) };
  } catch (err) {
    console.error("variety: job facts not loaded", jobId, err);
    return { measure: undefined, library: undefined };
  }
}
