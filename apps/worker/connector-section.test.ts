/**
 * Worker 0.45.0: TASK.md mentions the VenStudio connector only when the portal says the worker's Muse has it
 * (payload.connector === true). Without the flag, TASK.md is exactly what it was.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { agentTaskMarkdown, connectorSection, VERSION } from "./venstudio-worker.ts";

const ID = "eeeeeeee-1111-4111-8111-000000000002";
const md = (payload: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  agentTaskMarkdown({ jobId: ID, payload, prompt: "x", context: [], inputs: [], ...extra });
const thinking = { stage: "thinking", prompt: "x" };

test("the worker is 0.45.0", () => {
  assert.equal(VERSION, "0.45.0");
});

test("the connector section appears only when payload.connector is true", () => {
  assert.match(md({ ...thinking, connector: true }), /## VenStudio connector/);
  assert.match(md({ ...thinking, connector: true }), /If your Muse has the VenStudio connector, call these tools directly \(same permissions and limits as tools\/venstudio\); you need no shell command for them\./);
  for (const v of [undefined, false, "true", 1, null]) assert.doesNotMatch(md({ ...thinking, connector: v }), /VenStudio connector/, String(v));
  assert.equal(md(thinking), md({ ...thinking, connector: false }));
});

test("the flag leaves the CLI section and the chat wording alone", () => {
  const withFlag = md({ stage: "facade", facadeType: "research", facadeTaskCode: "MU-0001", prompt: "x", context: [], connector: true }, { bridge: true });
  assert.match(withFlag, /## Studio bridge/);
  assert.match(withFlag, /tools\/venstudio get-run/);
  assert.match(withFlag, /## Pre-approved for this task/);
  assert.match(withFlag, /## Nobody reads your chat/);
  assert.match(withFlag, /Nobody at the studio reads your chat/);
  const without = md({ stage: "facade", facadeType: "research", facadeTaskCode: "MU-0001", prompt: "x", context: [] }, { bridge: true });
  assert.equal(withFlag.replace(connectorSection().join("\n") + "\n", ""), without);
});
