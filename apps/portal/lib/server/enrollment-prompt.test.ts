import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

/** The bootstrap the portal prints is the one place a pairing code used to leak. These are its invariants. */
const actions = readFileSync(new URL("../../app/(app)/workers/actions.ts", import.meta.url), "utf8");
const workers = readFileSync(new URL("./workers.ts", import.meta.url), "utf8");

test("the bootstrap prompt and command carry no pairing code", () => {
  assert.doesNotMatch(actions, /\$\{code\}/, "the code is shown once on the page, never in text an owner pastes into a chat");
  assert.match(actions, /--code-file \/home\/hatch\/\.venstudio-code/, "the install reads the code from the file that gets deleted");
  assert.match(actions, /do not print the code or ask me for it/, "the prompt says what not to do with it");
});

test("the hourly recovery it asks for needs no root", () => {
  assert.doesNotMatch(actions, /run sudo \/home\/hatch/, "a recurring root schedule is what this setup exists to avoid");
  assert.match(actions, /run \/home\/hatch\/venstudio\/run\.sh hold/);
  assert.match(actions, /No sudo/);
});

test("a full agent reads the hook wording before it writes the hook", () => {
  const dry = actions.indexOf("--inbox-hook-dry-run");
  const run = actions.indexOf("bash install.sh --inbox-hook`");
  assert.ok(dry > 0 && run > dry, "dry run first, then --inbox-hook, then the install that confirms it");
});

test("a pairing code is short-lived", () => {
  assert.match(workers, /ENROLLMENT_MINUTES = 15/);
});