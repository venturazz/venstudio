import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import * as worker from "./venstudio-worker.ts";

const id = "123e4567-e89b-42d3-a456-426614174000";
test("only an approved image bound to the original task and digest can cross sessions", async () => {
  assert.equal(typeof worker.approveStill, "function");
  const home = await mkdtemp(join(tmpdir(), "still-"));
  try {
    const file = join(home, "frame.png");
    const data = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const sha = createHash("sha256").update(data).digest("hex");
    await writeFile(file, data);
    await assert.rejects(worker.readApprovedStill(home, id, sha));
    await assert.rejects(worker.approveStill(home, "../x", file));
    await symlink(file, file + ".link");
    await assert.rejects(worker.approveStill(home, id, file + ".link"));
    assert.equal(await worker.approveStill(home, id, file), sha);
    assert.deepEqual(await worker.readApprovedStill(home, id, sha), data);
    await assert.rejects(worker.readApprovedStill(home, id.replace(/^1/, "2"), sha));
    await assert.rejects(worker.readApprovedStill(home, id, "a".repeat(64)));
    await writeFile(file, "not an image");
    await assert.rejects(worker.approveStill(home, id, file));
  } finally { await rm(home, { recursive: true, force: true }); }
});
