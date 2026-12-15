import { test } from "node:test";
import assert from "node:assert/strict";
import { htmlCaptureTimeoutMs, remotionTimeoutMs, HTML_CAPTURE_MAX_MS, HTML_CAPTURE_STALL_MS } from "./venstudio-worker.ts";

test("the html-capture budget scales with the video, and a stall is caught long before the ceiling", () => {
  // The floor: a short render still gets room, because a heavy page draws slowly whatever the length.
  assert.equal(htmlCaptureTimeoutMs(10), 45 * 60_000);
  // Two minutes of wall clock per second of video: a 60 s render may take two hours on a software-rasterized page.
  assert.equal(htmlCaptureTimeoutMs(60), 120 * 60_000);
  // The ceiling: a page that crawls forever still ends.
  assert.equal(htmlCaptureTimeoutMs(300), HTML_CAPTURE_MAX_MS);
  // A page drawn in a browser is slower than a Remotion render of the same length, which is why one deadline for both
  // killed a nearly finished capture at 40 min.
  assert.ok(htmlCaptureTimeoutMs(60) > remotionTimeoutMs(60));
  // The watchdog is what protects against a hang, so it must fire well before the ceiling.
  assert.ok(HTML_CAPTURE_STALL_MS < htmlCaptureTimeoutMs(10));
});