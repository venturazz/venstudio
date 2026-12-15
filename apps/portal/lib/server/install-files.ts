import "server-only";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { env } from "./env.ts";
import { REMOTION_BUNDLE_NAME, REMOTION_RUNTIME_FILES, projectBundle } from "../install-bundle.ts";
import { PACKS_FILE_NAME, packsIndexText } from "../style-packs-index.ts";
import { htmlPackSources, remotionPackSources, servedAgentSkills, servedEnvPacks, servedPacksIndex } from "./style-packs.ts";
import { AGENT_SKILLS_FILE_NAME, agentSkillsText } from "../agent-skills.ts";
import { ENV_PACKS_FILE_NAME, envPacksText } from "../env-packs.ts";
import { publicSigningKey } from "./update-key.ts";

/**
 * The Chrome for Testing build every worker installs and pins.
 *
 * 131.0.6778.33 is the build a Muse agent verified on these GPU-less VMs: it passed the WebGL2 probe and `readPixels`
 * there, with ANGLE + SwiftShader rasterising on the CPU. A newer Chrome for Testing build initialises SwANGLE on the
 * same machines and hands back black frames, which costs every pack that uses WebGL2 and muse-still with them. The
 * installer proves the build starts and reports this version; the worker's own probe is what proves it draws, so a build
 * that regresses is reported as a black render rather than silently taking the packs away. Move the fleet here.
 */
export const WORKER_BROWSER_VERSION = "131.0.6778.33";

/**
 * Public install files for workers. Muse VMs can't read the private GitHub repo,
 * so the portal serves the worker itself. These files contain no secrets.
 */
export const INSTALL_FILES: Record<string, { source: string; type: string; template?: boolean; bundle?: boolean; packs?: boolean; envPacks?: boolean; agentSkills?: boolean }> = {
  "SETUP.md": { source: "SETUP.md", type: "text/markdown; charset=utf-8", template: true },
  // Old name, kept so existing links keep working.
  "AGENT_DEPLOY.md": { source: "SETUP.md", type: "text/markdown; charset=utf-8", template: true },
  "install.sh": { source: "install.sh", type: "text/x-shellscript; charset=utf-8", template: true },
  "venstudio-worker.ts": { source: "venstudio-worker.ts", type: "text/plain; charset=utf-8" },
  // The Remotion renderer for remotion-2d (install.sh --with-remotion): the runtime next to the worker plus the render
  // project of every vendored remotion-2d style pack, and the pages of every html-capture pack under html/ (worker
  // 0.10.0+ renders them in that project's Chromium; lib/server/style-packs.ts).
  [REMOTION_BUNDLE_NAME]: { source: "../render-remotion", type: "application/json; charset=utf-8", bundle: true },
  // The index of the vendored style packs (worker 0.9.0+ installs it and reports pack:<id>@<version>).
  [PACKS_FILE_NAME]: { source: "styles/lock.json", type: "application/json; charset=utf-8", packs: true },
  // The packs with an environment, with their files (worker 0.12.0+ installs them to <home>/packs/ and their
  // environments between jobs, reporting env:<id>@<version> only after each probe passes).
  [ENV_PACKS_FILE_NAME]: { source: "styles/lock.json", type: "application/json; charset=utf-8", envPacks: true },
  // The skills (curated and candidate) and their kits (worker 0.17.0+ installs them to <home>/agent-skills/ and
  // reports skill:<id>@<version>; a Muse render of a skill goes only to a worker that reports it).
  [AGENT_SKILLS_FILE_NAME]: { source: "styles/lock.json", type: "application/json; charset=utf-8", agentSkills: true },
};

export function portalUrl() {
  return env().APP_URL.replace(/\/+$/, "");
}

export async function renderInstallFile(name: string): Promise<string | null> {
  const entry = INSTALL_FILES[name];
  if (!entry) return null;
  const dir = path.resolve(/*turbopackIgnore: true*/ process.cwd(), env().WORKER_DIR);
  if (entry.packs) return packsIndexText(await servedPacksIndex());
  if (entry.envPacks) return envPacksText(await servedEnvPacks());
  if (entry.agentSkills) return agentSkillsText(await servedAgentSkills());
  if (entry.bundle) {
    // Read every listed file first; the reader passed to projectBundle is synchronous.
    const root = path.join(/*turbopackIgnore: true*/ dir, entry.source);
    const texts = new Map<string, string>();
    for (const rel of REMOTION_RUNTIME_FILES) texts.set(rel, await readFile(path.join(/*turbopackIgnore: true*/ root, rel), "utf8"));
    return JSON.stringify(projectBundle((rel) => texts.get(rel) as string, await remotionPackSources(), await htmlPackSources()));
  }
  const body = await readFile(path.join(/*turbopackIgnore: true*/ dir, entry.source), "utf8");
  if (!entry.template) return body;
  let out = body.replaceAll("{{PORTAL_URL}}", portalUrl());
  // The build the fleet renders with. One place decides it, as with the installer itself: a worker that picks its own
  // browser is how one VM ends up drawing and another hands back black frames.
  out = out.replaceAll("{{BROWSER_VERSION}}", WORKER_BROWSER_VERSION);
  // install.sh carries the update signing key, so the owner's one sha256 check of install.sh also pins the key the
  // worker will trust for automatic updates (docs/worker-updates.md). Creates the key pair on first use.
  // Without a usable key the script is still served, with an empty key: install.sh then warns that automatic updates
  // stay off, which is the safe side (the Workers page shows why).
  if (out.includes("{{UPDATE_PUBLIC_KEY}}")) {
    const key = await publicSigningKey().then(
      (k) => k.publicKey,
      (err: unknown) => {
        console.error("update signing key unavailable; install.sh served without it:", err);
        return "";
      },
    );
    out = out.replaceAll("{{UPDATE_PUBLIC_KEY}}", key);
  }
  return out;
}

/** SHA-256 of a served install file, so the owner can check the downloaded copy is the same. */
export async function installFileSha256(name: string): Promise<string | null> {
  const body = await renderInstallFile(name);
  return body === null ? null : createHash("sha256").update(body).digest("hex");
}
