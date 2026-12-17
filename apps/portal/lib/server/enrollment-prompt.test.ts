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
test("a Muse worker is paired by approval, and its prompt name no code at all", () => {
  // The muse branch: --pair, no --code-file, and the sentence that tells the agent the step will wait.
  assert.match(actions, /p\.data\.host === "muse" \? "--pair" : "--code-file/);
  assert.match(actions, /Nothing secret is needed on this machine/);
  assert.match(actions, /do not paste a code into this chat/);
  // The code path survives for machines whose owner has the terminal.
  assert.match(actions, /--code-file \/home\/hatch\/\.venstudio-code/);
});

test("the one-liner the page offers asks the portal for a pairing rather than carrying a code", () => {
  const command = /const command =\s*\n([\s\S]*?);\n/.exec(actions)?.[1] ?? "";
  assert.match(command, /--pair/);
  assert.doesNotMatch(command, /--code/);
  assert.doesNotMatch(command, /\$\{code\}/);
});
