import "server-only";
import type { Sql, TransactionSql } from "postgres";
import { db } from "./db.ts";
import { addOwnerNote, capText, MEMORY_MAX_CHARS } from "../studio/produce.ts";

/**
 * The Muse agent's memory per channel and style (migration 0025, produce.ts): its own notes, rewritten after every
 * video it produces, and the owner's notes on its videos. Read into NOTES.md at the start of the next produce task.
 */

type Q = Sql | TransactionSql;

export async function readMuseMemory(channelId: string | null, styleId: string): Promise<{ notes: string; ownerNotes: string } | null> {
  if (!channelId || !styleId) return null;
  const [r] = await db()`SELECT notes, owner_notes FROM muse_memory WHERE channel_id = ${channelId} AND style_id = ${styleId}`;
  return r ? { notes: String(r.notes ?? ""), ownerNotes: String(r.owner_notes ?? "") } : null;
}

/** Replaces the agent's notes with the ones it wrote for this video. An empty answer keeps the old notes. */
export async function saveMuseNotes(channelId: string | null, styleId: string, runId: string, notes: string): Promise<void> {
  const text = capText(notes, MEMORY_MAX_CHARS);
  if (!channelId || !styleId || !text) return;
  await db()`
    INSERT INTO muse_memory (channel_id, style_id, notes, run_id, updated_at) VALUES (${channelId}, ${styleId}, ${text}, ${runId}, now())
    ON CONFLICT (channel_id, style_id) DO UPDATE SET notes = EXCLUDED.notes, run_id = EXCLUDED.run_id, updated_at = now()
  `;
}

/** Puts the owner's note on a produced video in front of the earlier ones, inside the caller's transaction. */
export async function addMuseOwnerNote(tx: Q, channelId: string | null, styleId: string, note: string): Promise<void> {
  if (!channelId || !styleId || !note.trim()) return;
  const [r] = await tx`SELECT owner_notes FROM muse_memory WHERE channel_id = ${channelId} AND style_id = ${styleId} FOR UPDATE`;
  const next = addOwnerNote(String(r?.owner_notes ?? ""), note, new Date().toISOString());
  await tx`
    INSERT INTO muse_memory (channel_id, style_id, owner_notes, updated_at) VALUES (${channelId}, ${styleId}, ${next}, now())
    ON CONFLICT (channel_id, style_id) DO UPDATE SET owner_notes = EXCLUDED.owner_notes, updated_at = now()
  `;
}
