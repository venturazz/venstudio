#!/usr/bin/env node
/**
 * verify-flight.mjs — worked example, not a library.
 *
 * Nine claims about one landing, each reduced to a number and printed with a pass/fail. This is the
 * shape to copy: take the things you would otherwise say in a review comment ("it touches down on
 * the centreline", "it never sinks into the runway", "it stops before the end"), and find the
 * measurement that settles each one.
 *
 * It reads the flight path from the page's own model, `window.K.flight(t)`, so the checks describe
 * the same numbers the renderer used — not a second implementation that can drift from it.
 *
 *   WEB=../voxel-plane/web THREE_DIR=/path/to/three node tools/examples/verify-flight.mjs
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HARNESS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "still-harness.mjs");
const WEB = process.env.WEB ?? "web";
const THREE_DIR = process.env.THREE_DIR;            // set when the page imports three by URL
const EXTRA = THREE_DIR ? ["--three", THREE_DIR] : [];
const TD = 33.4;          // touchdown, the timestamp this scene puts contact at

/** Ask the page for 401 samples of its flight path and reduce the double-stringified answer. */
function flightSamples() {
  const out = execFileSync("node", [HARNESS, "probe", String(TD), `JSON.stringify((() => {
    const rows = [];
    for (let i = 0; i <= 400; i++) { const t = i * 0.1; const p = window.K.flight(t);
      rows.push([t, p.x, p.z, p.hdg, p.y - 24, p.fold, p.pitch, p.v]); }
    return rows; })())`, "--web", WEB, ...EXTRA], { encoding: "utf8" });

  for (const line of out.split("\n").map(s => s.trim()).filter(Boolean).reverse()) {
    if (!/^["[]/.test(line)) continue;
    try {
      let v = JSON.parse(line);
      if (typeof v === "string") v = JSON.parse(v);      // the harness stringifies its own output
      if (Array.isArray(v)) return v;
    } catch { /* keep looking */ }
  }
  throw new Error("no JSON in probe output:\n" + out.slice(-400));
}

const rows = flightSamples();
const at = t => rows[Math.round(t * 10)];
const col = (k, from = 10.5, to = TD) => rows.filter(r => r[0] > from && r[0] < to).map(r => r[k]);

// Heading is radians and wraps at 2π, so "on the runway heading" needs a circular distance, not
// a subtraction — 360.3° and 0.3° are the same direction.
const offHeading = rad => { const d = ((rad * 180) / Math.PI % 360 + 360) % 360; return Math.min(d, 360 - d); };

const minHeight = Math.min(...rows.map(r => r[4]));
const alignedAt = rows.find(r => r[0] >= 29 && offHeading(r[3]) < 1.5)?.[0] ?? NaN;
const sink = (at(TD - 0.5)[4] - at(TD)[4]) / 0.5;
const td = at(TD), stopped = at(38);
const offCentre = Math.abs(td[1]);
const onRunway = r => Math.abs(r[1]) < 38 && r[2] > -1500 && r[2] < 1300;

const checks = [
  ["never below the tarmac", `min wheel height ${minHeight.toFixed(3)}`, minHeight >= -0.001],
  ["level on the centreline before contact", `aligned at ${alignedAt.toFixed(1)} s, touchdown ${TD} s`, TD - alignedAt >= 3],
  ["gentle contact", `sink ${sink.toFixed(1)} units/s`, sink < 30],
  ["on the centreline", `|x| ${offCentre.toFixed(1)} of 38 half-width`, offCentre < 12],
  ["stops on the runway", `stopped at z ${stopped[2].toFixed(0)}`, onRunway(stopped)],
  ["gear down and locked", `fold ${at(31)[5].toFixed(2)} at 31 s`, at(31)[5] < 0.01],
  ["wings level at contact", `heading ${((td[3] * 180) / Math.PI).toFixed(1)} deg, ${offHeading(td[3]).toFixed(1)} off runway heading`, offHeading(td[3]) < 1.5],
  ["airborne means airborne", `${col(4).filter(h => h < -0.001).length} samples below 0`, col(4).every(h => h >= -0.001)],
  ["it actually stops", `speed ${stopped[7].toFixed(0)} at 38 s`, Math.abs(stopped[7]) < 1],
];

let failed = 0;
for (const [claim, evidence, ok] of checks) {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"}  ${claim.padEnd(40)} ${evidence}`);
}
console.log(failed ? `\n${failed} claim(s) do not hold` : "\nall claims hold");
process.exit(failed ? 1 : 0);