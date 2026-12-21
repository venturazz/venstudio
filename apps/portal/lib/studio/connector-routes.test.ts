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
