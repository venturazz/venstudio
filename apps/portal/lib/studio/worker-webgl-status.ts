/**
 * The WebGL2 verdict a worker reports on its own machine (worker 0.34.0+), and the plain-words reason a pack that draws
 * with WebGL2 is not advertised. Pure: no DB, no `server-only` imports, so the Workers page and the queue explanations
 * can both use it, and `node --test` can import it.
 *
 * Why it exists: `detectCapabilities` withholds `pack:blocky-story` and `pack:voxel-build` when the WebGL2 probe fails on
 * that machine, and that withholding cascades — `muse-still` needs `pack:blocky-story`, and every style that draws with
 * it drops out of the worker's offer. The portal used to show a bare count ("1 missing"); this turns it into the cause
 * and the repair.
 */
import type { WebglStatusReport } from "@venstudio/protocol";

export type WebglStatus = WebglStatusReport;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Read a stored `workers.webgl_status` value. Tolerates the JSON-string-in-jsonb shape an early claim could leave
 * behind, and returns null for anything that is not a well-formed report, so a bad row reads as "not reported".
 */
export function parseWorkerWebglStatus(input: unknown): WebglStatus | null {
  let raw = input;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!isRecord(raw)) return null;
  if (typeof raw.needed !== "boolean") return null;
  if (typeof raw.ready !== "boolean") return null;
  if (!(raw.reason === null || typeof raw.reason === "string")) return null;
  if (!Array.isArray(raw.packs) || raw.packs.some((p) => typeof p !== "string")) return null;
  const out: WebglStatus = {
    needed: raw.needed,
    ready: raw.ready,
    reason: typeof raw.reason === "string" ? raw.reason.slice(0, 300) : null,
    packs: (raw.packs as string[]).slice(0, 20),
  };
  // Worker 0.40.0+: the style-index packs this machine lacks. A worker that never sent the field keeps it absent, so
  // "not reported" cannot be read as "nothing is missing".
  if (Array.isArray(raw.missing)) out.missing = (raw.missing as unknown[]).filter((m): m is string => typeof m === "string").slice(0, 20);
  return out;
}

/** `pack:<id>` names for a list of pack ids, for the sentences below. */
const packsList = (ids: string[]): string => ids.map((p) => `pack:${p}`).join(", ");

/**
 * What this machine's WebGL2 failure costs, and how to repair it, or "" when nothing is withheld. One paragraph the
 * Workers page and the queue explanation can print verbatim.
 *
 * `null` (an older worker, or one that has not reported yet) deliberately returns "": missing information is not a
 * fault, and inventing a cause would be worse than saying nothing.
 */
export function webglGapNote(status: WebglStatus | null): string {
  if (!status) return "";
  const missing = status.missing ?? [];
  // A pack the style index names but this machine never installed is a gap even when WebGL2 draws: nothing is withheld,
  // it simply is not here, and the repair is the installer rather than a library. Said before the withheld case so the
  // two are never confused.
  if (missing.length > 0 && status.ready) {
    const one = missing.length === 1;
    return (
      `${packsList(missing)} ${one ? "is" : "are"} named by the style index but not installed on this machine, so the styles that ` +
      `draw with ${one ? "it" : "them"} are missing from this worker's offer. WebGL2 is fine here (the probe passed), so this is an ` +
      `install and not a library: re-run the installer once — no root needed, and it keeps the enrolment — or leave it to the ` +
      `worker, which provisions itself on the next start now that the gap is named. Then run \`run.sh selftest\`: its webgl field ` +
      `is the authoritative verdict.`
    );
  }
  if (!status.needed || status.ready) return "";
  const names = status.packs.length > 0 ? packsList(status.packs) : "the WebGL2 packs";
  const are = status.packs.length === 1 ? "is" : "are";
  const why = status.reason ? ` The probe said: ${status.reason}.` : "";
  // A browser that draws black is a different fault from a machine that cannot start Chromium, and it takes a different
  // repair: installing libraries or reinstalling the same build would change nothing.
  const repair = /drew black/i.test(status.reason ?? "")
    ? " This is the browser build, not this machine's libraries: the renderer provisions a Chrome-for-Testing build that" +
      " renders black here. Point the worker at a Chromium that draws (`VENSTUDIO_CHROMIUM_PATH`), then run `run.sh selftest`."
    : " This is a machine capability, not a version problem: the worker already launches Chromium with `--use-angle=swiftshader`." +
      " Install the Chromium libraries — re-running the install needs no root for that (it unpacks them into the worker's own" +
      " directory, and `--with-remotion` also fetches the Remotion browser if it is absent); where root is allowed," +
      " `sudo bash install.sh --system-deps-only` does the same machine-wide. Then run `run.sh selftest` — its `webgl` field" +
      " is the authoritative verdict.";
  // Both faults at once: the probe failed and the pack is not here either, so the installer has to run before anything else.
  const notInstalled =
    missing.length > 0
      ? ` ${packsList(missing)} ${missing.length === 1 ? "is" : "are"} also named by the style index and not installed here, so the installer has to run before the probe can pass at all.`
      : "";
  return (
    `WebGL2 is unavailable on this machine, so ${names} ${are} withheld and every style that draws with it drops out of this worker's offer.${why}${repair}${notInstalled}`
  );
}
