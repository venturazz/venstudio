/**
 * Variety gate: how close is a new produced video to the last ones of the same channel and style?
 *
 * Why: told in prose to "be original", Muse still follows a skill and every video of a channel comes out alike. A
 * number cannot be argued with, so the studio compares what it can measure: the colours of the page, the shape of the
 * scenes, the words, and the skills it took from. The score feeds produceGate: past TOO_SIMILAR the run is sent back
 * through the normal automatic revision, naming the earlier video and what to change. After the revision cap it is
 * only a note for the owner (produce.ts), never a hard failure.
 *
 * Pure: no database, no network. The loader that reads past runs is in server/variety.ts.
 */
import type { ProduceResult } from "./produce.ts";

/** How many of the channel's last produced videos (same style) a new one is compared with. */
export const VARIETY_K = 5;
/** Weights of the four parts of the score. They add up to 1. */
export const VARIETY_WEIGHTS = { palette: 0.25, structure: 0.3, text: 0.25, skills: 0.2 } as const;
/** From this combined score (0 to 1) the owner is told the video looks like an earlier one. */
export const VARIETY_WARN = 0.4;
/** From this combined score the video goes back for a revision. */
export const VARIETY_TOO_SIMILAR = 0.55;
/** Words in one n-gram of the narration and captions. */
export const NGRAM_SIZE = 3;

export interface Footprint {
  /** Run code of the earlier video (empty for the new one). */
  code: string;
  title: string;
  /** Colours of the page, bucketed (see paletteOf). */
  palette: string[];
  /** Scene length buckets in order: s (under 2 s), m (under 4 s), l. */
  durations: string[];
  beats: string[];
  /** Narration and scene captions. */
  text: string;
  skills: string[];
}

export interface VarietyParts {
  palette: number;
  structure: number;
  text: number;
  skills: number;
}

export interface VarietyReport {
  /** How many earlier videos were compared. 0 means there was nothing to compare with. */
  checked: number;
  level: "ok" | "warn" | "too-similar";
  score: number;
  closest: { code: string; title: string; score: number; parts: VarietyParts } | null;
  /** A plain line for the owner and the review. */
  summary: string;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function jaccard<T>(a: Iterable<T>, b: Iterable<T>): number {
  const x = new Set(a);
  const y = new Set(b);
  if (x.size === 0 && y.size === 0) return 0;
  let both = 0;
  for (const v of x) if (y.has(v)) both += 1;
  return both / (x.size + y.size - both);
}

/**
 * The colours a page uses as buckets: every hex colour in its files, each channel cut to 8 levels, so a tweak of a
 * digit is the same colour. Greys (all channels within 16 of each other) are left out: every page has black and white.
 */
export function paletteOf(texts: readonly string[]): string[] {
  const out = new Set<string>();
  for (const t of texts) {
    for (const m of t.matchAll(/#([0-9a-f]{6}|[0-9a-f]{3})\b/gi)) {
      const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
      const ch = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
      if (Math.max(...ch) - Math.min(...ch) < 16) continue;
      out.add(ch.map((c) => (c >> 5).toString(8)).join(""));
    }
  }
  return [...out].sort();
}

const durationBucket = (s: number) => (s < 2 ? "s" : s < 4 ? "m" : "l");

/** What the variety gate compares in a produced video. Pure. */
export function footprintOf(r: ProduceResult, code = ""): Footprint {
  const scenes = r.design?.scenes ?? [];
  return {
    code,
    title: r.idea.title,
    palette: paletteOf((r.design?.files ?? []).map((f) => f.text)),
    durations: scenes.map((s) => durationBucket(s.seconds)),
    beats: scenes.map((s) => String(s.beat)),
    text: [r.script, ...scenes.map((s) => s.caption)].join(" "),
    skills: [...new Set((r.skillsUsed ?? []).map((k) => k.id.toLowerCase()))].sort(),
  };
}

/** The shape of the scenes as one short string, for the owner and the do-not-repeat summary. */
export function structureSignature(f: Pick<Footprint, "durations" | "beats">): string {
  return `${f.beats.length} scenes: ${f.beats.map((b, i) => `${b}${f.durations[i] ?? ""}`).join(" ")}`;
}

function positional(a: readonly string[], b: readonly string[]): number {
  const n = Math.max(a.length, b.length);
  if (n === 0) return 0;
  let same = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] === b[i]) same += 1;
  return same / n;
}

/** Scene count, duration pattern and beat sequence, each 0 to 1, averaged. */
export function structureSimilarity(a: Footprint, b: Footprint): number {
  const n = Math.max(a.beats.length, b.beats.length);
  if (n === 0) return 0;
  const count = 1 - Math.abs(a.beats.length - b.beats.length) / n;
  return (count + positional(a.durations, b.durations) + positional(a.beats, b.beats)) / 3;
}

export function ngrams(text: string, size = NGRAM_SIZE): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  const out = new Set<string>();
  for (let i = 0; i + size <= words.length; i++) out.add(words.slice(i, i + size).join(" "));
  return out;
}

export function similarityParts(a: Footprint, b: Footprint): VarietyParts {
  return {
    palette: jaccard(a.palette, b.palette),
    structure: structureSimilarity(a, b),
    text: jaccard(ngrams(a.text), ngrams(b.text)),
    skills: jaccard(a.skills, b.skills),
  };
}

export function combinedScore(p: VarietyParts): number {
  return p.palette * VARIETY_WEIGHTS.palette + p.structure * VARIETY_WEIGHTS.structure + p.text * VARIETY_WEIGHTS.text + p.skills * VARIETY_WEIGHTS.skills;
}

/** Compares a new video with the earlier ones (newest first; only the first VARIETY_K count). Pure. */
export function varietyReport(now: Footprint, history: readonly Footprint[]): VarietyReport {
  const past = history.slice(0, VARIETY_K);
  if (past.length === 0) return { checked: 0, level: "ok", score: 0, closest: null, summary: "No earlier produced video of this channel and style to compare with." };
  let best: { f: Footprint; parts: VarietyParts; score: number } | null = null;
  for (const f of past) {
    const parts = similarityParts(now, f);
    const score = combinedScore(parts);
    if (!best || score > best.score) best = { f, parts, score };
  }
  const b = best as { f: Footprint; parts: VarietyParts; score: number };
  const score = round2(b.score);
  const level = b.score >= VARIETY_TOO_SIMILAR ? "too-similar" : b.score >= VARIETY_WARN ? "warn" : "ok";
  const closest = { code: b.f.code, title: b.f.title, score, parts: { palette: round2(b.parts.palette), structure: round2(b.parts.structure), text: round2(b.parts.text), skills: round2(b.parts.skills) } };
  const name = b.f.code ? `${b.f.code} (${b.f.title})` : `"${b.f.title}"`;
  const summary =
    level === "ok"
      ? `Different enough from the last ${past.length} video${past.length === 1 ? "" : "s"}: closest is ${name} at ${score}.`
      : `${level === "warn" ? "Close to" : "Too similar to"} ${name}: score ${score} (warn from ${VARIETY_WARN}, too similar from ${VARIETY_TOO_SIMILAR}).`;
  return { checked: past.length, level, score, closest, summary };
}

/** The gate issue for a too-similar video: names the earlier run and the parts to change, biggest first. Pure. */
export function varietyIssue(r: VarietyReport): string | null {
  if (r.level !== "too-similar" || !r.closest) return null;
  const hint: Record<keyof VarietyParts, string> = {
    palette: "use a different set of colours",
    structure: "change the number, length and order of the scenes",
    text: "write different narration and captions (the same phrases appear)",
    skills: "build on a different skill or on none",
  };
  const parts = (Object.keys(hint) as Array<keyof VarietyParts>).filter((k) => r.closest!.parts[k] >= 0.3).sort((a, b) => r.closest!.parts[b] - r.closest!.parts[a]);
  const what = parts.length > 0 ? parts.map((k) => `${hint[k]} (${k} ${r.closest!.parts[k]})`).join("; ") : "make a different video";
  const from = r.closest.code ? `${r.closest.code}, "${r.closest.title}"` : `"${r.closest.title}"`;
  return `Too similar to an earlier video of this channel, ${from} (score ${r.score}, limit ${VARIETY_TOO_SIMILAR}). Change: ${what}`;
}

/** "Do not repeat" section for BRIEF.md and NOTES.md: what the last videos looked like. "" when there are none. Pure. */
export function doNotRepeatMarkdown(history: readonly Footprint[]): string {
  const past = history.slice(0, VARIETY_K);
  if (past.length === 0) return "";
  const out = [
    "## Do not repeat",
    "",
    `The studio compares this video with these last ${past.length} of the channel in this style (colours, scene structure, words, skills). If it is too similar to one of them (score ${VARIETY_TOO_SIMILAR} or more), it is sent back. Choose differently on purpose.`,
    "",
  ];
  for (const f of past) {
    out.push(`- ${f.code ? `${f.code}: ` : ""}"${f.title.slice(0, 120)}". Colours (red, green, blue level 0 to 7): ${f.palette.length > 0 ? f.palette.join(" ") : "none"}. Structure: ${structureSignature(f)}. Skills: ${f.skills.length > 0 ? f.skills.join(", ") : "none"}.`);
  }
  return out.join("\n") + "\n";
}

/** The variety report stored on a produce stage output, or null for a run from before it. Pure. */
export function readVariety(output: unknown): VarietyReport | null {
  const v = typeof output === "object" && output !== null ? (output as Record<string, unknown>).variety : undefined;
  if (typeof v !== "object" || v === null) return null;
  const r = v as Partial<VarietyReport>;
  if (typeof r.checked !== "number" || typeof r.score !== "number" || typeof r.summary !== "string") return null;
  if (r.level !== "ok" && r.level !== "warn" && r.level !== "too-similar") return null;
  return { checked: r.checked, level: r.level, score: r.score, summary: r.summary, closest: r.closest ?? null };
}
