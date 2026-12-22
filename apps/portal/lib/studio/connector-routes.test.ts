/**
 * The connector depends on two facts about the app that nothing else would catch: Muse sends no redirect-following
 * credentials, so an authenticated request must never be redirected (a redirect, a trailing-slash rewrite or a
 * middleware that answers 307/308 would make the key vanish), and every connector route must be dynamic JSON.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const portal = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p: string) => readFileSync(join(portal, p), "utf8");

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

test("next.config.ts has no redirects, no trailingSlash and no rewrites", () => {
  const cfg = stripComments(read("next.config.ts"));
  assert.doesNotMatch(cfg, /redirects\s*\(/);
  assert.doesNotMatch(cfg, /trailingSlash/);
  assert.doesNotMatch(cfg, /rewrites\s*\(/);
});

test("there is no middleware that could answer an authenticated request", () => {
  for (const p of ["middleware.ts", "middleware.js", "src/middleware.ts", "proxy.ts", "src/proxy.ts"]) assert.equal(existsSync(join(portal, p)), false, p);
});

test("connector routes are dynamic, answer JSON, and POST routes answer GET with a JSON 405", () => {
  const routes = ["app/api/connector/mcp/route.ts", "app/api/connector/tools/[name]/route.ts", "app/api/connector/me/route.ts", "app/api/connector/openapi.json/route.ts"];
  for (const r of routes) {
    const src = read(r);
    assert.match(src, /export const dynamic = "force-dynamic"/, r);
    assert.doesNotMatch(src, /redirect\(|NextResponse\.redirect|Response\.redirect/, r);
  }
  for (const r of ["app/api/connector/mcp/route.ts", "app/api/connector/tools/[name]/route.ts"]) {
    const src = read(r);
    assert.match(src, /export async function GET/, r);
    assert.match(src, /status: 405/, r);
    assert.match(src, /Allow: "POST"/, r);
  }
});

test("a revoked key loses every tier: each connector route authenticates first, with the one fixed 401", () => {
  // whoami and every tool go through the MCP or the REST door, and /me has its own route. All three check the key before
  // anything else, so no tool (Tier 1 reads included) has a path that skips it. The 401 body is one constant for a
  // missing, malformed, unknown and revoked key (muse-connector.test.ts).
  for (const r of ["app/api/connector/mcp/route.ts", "app/api/connector/tools/[name]/route.ts", "app/api/connector/me/route.ts"]) {
    const src = stripComments(read(r));
    const auth = src.indexOf("authenticateConnector(request)");
    assert.ok(auth > 0, r);
    assert.match(src.slice(auth, auth + 120), /if \(!auth\.ok\) return auth\.response/, r);
    for (const later of ["runConnectorTool(", "connectorMe(", "readConnectorBody("]) {
      const at = src.indexOf(later, src.indexOf("export async function"));
      assert.ok(at === -1 || at > auth, `${r}: ${later} before authentication`);
    }
  }
  const server = stripComments(read("lib/server/muse-connector.ts"));
  assert.match(server, /decideKeyAccess\(row \? \{ keyRevoked: row\.revoked_at !== null/);
});

test("hermes_ask routes allow a long call: maxDuration covers the 60 s wait", () => {
  for (const r of ["app/api/connector/mcp/route.ts", "app/api/connector/tools/[name]/route.ts"]) assert.match(read(r), /export const maxDuration = (9\d|1\d\d)/, r);
});
