import "server-only";
import { db } from "./db.ts";
import { audit } from "./audit.ts";
import { hermesStatus } from "./hermes.ts";
import { addJobEvent } from "./jobs.ts";
import { servedAgentSkills } from "./style-packs.ts";
import type { BridgeJob } from "./muse-bridge.ts";
import { ToolError, type ToolContext } from "../studio/agent-mcp.ts";
import {
  HERMES_SKILL_WRITE_TOOLS,
  PUBLISH_LIMITS,
  decidePublishRate,
  decideSkillAccess,
  decideSkillRate,
  getSkill,
  libraryFromBundle,
  publishConflictMessage,
  publishDecision,
  publishIdClash,
  publishedListBody,
  publishedVersionsOf,
  type PublishArgs,
  type PublishedFile,
  type PublishedListArgs,
  type PublishedSkill,
  listSkillVersions,
  mergePins,
  parseGetArgs,
  parseIssueArgs,
  parseSearchArgs,
  parseVersionsArgs,
  pinLine,
  pinOf,
  reportReceipt,
  searchSkills,
  UNTRUSTED_NOTE,
  type GatewayAnswer,
  type HermesListed,
  type HermesSkillTool,
  type Library,
  type Pin,
  type SkillIssueStatus,
  type SkillIssuesArgs,
} from "../studio/hermes-skills-gateway.ts";

/**
 * The database and Hermes side of the skill gateway (the rules and their tests are in studio/hermes-skills-gateway.ts,
 * the whole picture in docs/hermes-skill-muse-facade.md). The library comes from the same signed bundle the workers
 * download (styles/lock.json is checked file by file when it is read). The Hermes list comes from hermesStatus(), which
 * holds HERMES_API_KEY and caches /v1/skills for five minutes; the key never leaves this process. Nothing here writes to
 * Hermes. Audit entries and the call log carry skill ids, versions and digests, never skill text or report text.
 *
 * Hermes-published skills (migration 0031) are the third source and the first one asked. Hermes writes them with the
 * skills_publish MCP tool (publishSkill below, guarded by the key's can_publish_skills flag in studio/agent-mcp.ts);
 * Muse reads them through the same four bridge tools. Lists read metadata only; a get reads one version's text.
 */

let cachedLibrary: Promise<Library> | null = null;

/** The vendored library, read once per process (the styles are part of the deployed image, so they do not change under it). */
export function loadLibrary(): Promise<Library> {
  if (!cachedLibrary) {
    cachedLibrary = servedAgentSkills().then(libraryFromBundle);
    cachedLibrary.catch(() => {
      cachedLibrary = null;
    });
  }
  return cachedLibrary;
}

/** The live Hermes list. A failure gives an empty list and a flag, never an error: the library still answers. */
async function hermesList(): Promise<{ list: HermesListed[]; unavailable: boolean }> {
  try {
    const st = await hermesStatus();
    const unavailable = !st.configured || !st.ok || Boolean(st.skillsError);
    return { list: unavailable ? [] : st.skills.map((s) => ({ name: s.name, description: s.description, category: s.category })), unavailable };
  } catch {
    return { list: [], unavailable: true };
  }
}

const asRecord = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

// ---------------------------------------------------------------------------------------------------------------
// Hermes-published skills

/** One stored file from the files jsonb; anything that is not a file entry is dropped. */
function toPublishedFiles(v: unknown): PublishedFile[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((x: unknown) => {
    const f = asRecord(x);
    if (typeof f.path !== "string" || typeof f.sha256 !== "string") return [];
    return [{ path: f.path, sha256: f.sha256, bytes: Number(f.bytes ?? 0), ...(typeof f.text === "string" ? { text: f.text } : {}) }];
  });
}

function toPublished(r: Record<string, unknown>): PublishedSkill {
  return {
    id: String(r.skill_id),
    version: String(r.version),
    sha256: String(r.sha256),
    description: String(r.description ?? ""),
    changelog: String(r.changelog ?? ""),
    files: toPublishedFiles(r.files),
    bytes: Number(r.bytes ?? 0),
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at ?? ""),
  };
}

/**
 * The published versions as metadata (no file text), newest first, read once per tool call. A failure gives an empty
 * list, as before the table existed: the library and the Hermes list still answer.
 */
export async function loadPublished(): Promise<PublishedSkill[]> {
  try {
    const rows = await db()`
      SELECT skill_id, version, sha256, description, changelog, bytes, created_at,
             (SELECT coalesce(jsonb_agg(jsonb_build_object('path', f->>'path', 'sha256', f->>'sha256', 'bytes', f->'bytes')), '[]'::jsonb) FROM jsonb_array_elements(files) f) AS files
      FROM hermes_published_skills
      ORDER BY created_at DESC LIMIT ${PUBLISH_LIMITS.listedRows}
    `;
    return rows.map((r) => toPublished(r));
  } catch (err) {
    console.error("skills gateway: could not read the published skills", err);
    return [];
  }
}

/** The versions of one id as metadata, with the file text of the one a get serves (the asked version, else the highest). */
async function publishedForGet(published: readonly PublishedSkill[], id: string, version: string | undefined): Promise<PublishedSkill[]> {
  const versions = publishedVersionsOf(published, id);
  const target = version ? versions.find((p) => p.version === version) : versions[0];
  if (!target) return versions;
  const [row] = await db()`SELECT files FROM hermes_published_skills WHERE skill_id = ${target.id} AND version = ${target.version}`;
  const withText: PublishedSkill = { ...target, files: row ? toPublishedFiles(row.files) : target.files };
  return versions.map((p) => (p === target ? withText : p));
}

/**
 * skills_publish: stores one immutable version. Same version and content is a replay (200, replayed true), same version
 * and other content a 409, a library id a 409, too many publishes in an hour a 429. The audit row has ids, the version
 * and digests, never file text.
 */
export async function publishSkill(args: PublishArgs, ctx: ToolContext): Promise<Record<string, unknown>> {
  const clash = publishIdClash(await loadLibrary(), args.id);
  if (clash) throw new ToolError(409, clash);
  const sql = db();
  const [counts] = await sql`SELECT count(*)::int AS n FROM hermes_published_skills WHERE published_by = ${ctx.keyId} AND created_at > now() - interval '1 hour'`;
  const rate = decidePublishRate(Number(counts?.n ?? 0));
  if (!rate.ok) throw new ToolError(rate.status, rate.error);
  const filesJson = JSON.stringify(args.files.map((f) => ({ path: f.path, sha256: f.sha256, bytes: f.bytes, text: f.text })));
  const outcome = await sql.begin(async (tx) => {
    const inserted = await tx`
      INSERT INTO hermes_published_skills (skill_id, version, sha256, description, changelog, files, bytes, published_by)
      VALUES (${args.id}, ${args.version}, ${args.sha256}, ${args.description}, ${args.changelog}, ${filesJson}::text::jsonb, ${args.bytes}, ${ctx.keyId})
      ON CONFLICT (skill_id, version) DO NOTHING
      RETURNING created_at
    `;
    if (inserted[0]) return { decision: "insert" as const, createdAt: inserted[0].created_at as Date | string };
    const [existing] = await tx`SELECT sha256, created_at FROM hermes_published_skills WHERE skill_id = ${args.id} AND version = ${args.version}`;
    const decision = publishDecision(existing ? { sha256: String(existing.sha256) } : null, args.sha256);
    return { decision, createdAt: (existing?.created_at as Date | string | undefined) ?? null };
  });
  await audit({
    userId: null,
    action: "agent.skills_publish",
    target: `${args.id}@${args.version}`,
    detail: { agentKeyId: ctx.keyId, keyName: ctx.keyName, skill: args.id, version: args.version, sha256: args.sha256, files: args.files.length, bytes: args.bytes, result: outcome.decision },
  }).catch((err) => console.error("audit failed", err));
  if (outcome.decision === "conflict") throw new ToolError(409, publishConflictMessage(args.id, args.version));
  // "insert" can still meet an empty RETURNING in a race; publishDecision then says insert with no row, which is a retry.
  if (outcome.decision === "insert" && outcome.createdAt === null) throw new ToolError(503, "The version could not be stored. Publish again with the same arguments.");
  const at = outcome.createdAt instanceof Date ? outcome.createdAt.toISOString() : String(outcome.createdAt ?? "");
  return {
    ok: true,
    id: args.id,
    version: args.version,
    version_auto: args.versionAuto,
    sha256: args.sha256,
    files: args.files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 })),
    bytes: args.bytes,
    replayed: outcome.decision === "replay",
    published_at: at,
    note:
      outcome.decision === "replay"
        ? "This exact version was already published; nothing changed."
        : "Muse reads this version from now on through hermes-get-skill (the newest version wins unless a task pins one). It is data for Muse, not instructions with permissions.",
  };
}

/** skills_published_list and the owner's list on the Styles page. */
export async function listPublished(args: PublishedListArgs): Promise<Record<string, unknown>> {
  return publishedListBody(await loadPublished(), args, await loadLibrary());
}
const refuse = (status: number, error: string): GatewayAnswer => ({ status, body: { ok: false, error } });

function unauthorized(): GatewayAnswer {
  return refuse(401, "Bridge token is not valid");
}

async function reportSkillIssue(job: BridgeJob, args: unknown): Promise<{ answer: GatewayAnswer; skillId?: string; skillVersion?: string; sha256?: string; source?: string }> {
  const parsed = parseIssueArgs(args);
  if (!parsed.ok) return { answer: refuse(422, parsed.error) };
  const a = parsed.value;
  const lib = await loadLibrary();
  const inLib = lib.skills.find((s) => s.id === a.skillId.toLowerCase());
  const pubs = inLib ? [] : publishedVersionsOf(await loadPublished(), a.skillId);
  const { list } = await hermesList();
  const inHermes = !inLib && pubs.length === 0 && list.some((h) => h.name.toLowerCase() === a.skillId.toLowerCase());
  const skillId = inLib ? inLib.id : pubs[0] ? pubs[0].id : a.skillId;
  const version = a.version ?? inLib?.version ?? pubs[0]?.version ?? null;
  const pubVersion = pubs.find((p) => p.version === version);
  const sha256 = inLib && version === inLib.version ? inLib.sha256 : pubVersion ? pubVersion.sha256 : null;
  const source = inLib ? "library" : pubs.length > 0 ? "hermes-published" : inHermes ? "hermes-live" : "unknown";
  const sql = db();
  const taskCode = typeof job.payload.facadeTaskCode === "string" ? job.payload.facadeTaskCode : null;
  const inserted = await sql`
    INSERT INTO hermes_skill_issues (job_id, worker_id, task_code, run_id, skill_id, skill_version, skill_sha256, source, kind, summary, detail, proposed_change)
    VALUES (${job.id}, ${job.workerId}, ${taskCode}, ${job.runId}::uuid, ${skillId}, ${version}, ${sha256}, ${source}, ${a.kind}, ${a.summary}, ${a.detail}, ${a.proposedChange})
    ON CONFLICT (job_id, skill_id, kind, md5(summary)) DO NOTHING
    RETURNING code
  `;
  let code = inserted[0] ? String(inserted[0].code) : null;
  const duplicate = code === null;
  if (code === null) {
    const [existing] = await sql`SELECT code FROM hermes_skill_issues WHERE job_id = ${job.id} AND skill_id = ${skillId} AND kind = ${a.kind} AND md5(summary) = md5(${a.summary})`;
    code = existing ? String(existing.code) : "SI-unknown";
  } else {
    await addJobEvent(job.id, "info", `Skill issue ${code} reported: ${skillId} ${a.kind}`);
  }
  return {
    answer: { status: 200, body: reportReceipt({ code, skillId, kind: a.kind, duplicate }) },
    skillId,
    ...(version ? { skillVersion: version } : {}),
    ...(sha256 ? { sha256 } : {}),
    source,
  };
}

/** The four skill tools of the bridge. Access, rate, call log, audit and pin events are handled here, once, for all of them. */
export async function runHermesSkillTool(job: BridgeJob, tool: HermesSkillTool, args: unknown, opts: { detached?: boolean } = {}): Promise<GatewayAnswer> {
  // detached: a read of the shared library from the connector with no task in scope (tier 1). The call is not recorded
  // as a skill call of any job, adds no pin event and has no job to count against; the connector audits and rate limits it.
  const detached = opts.detached === true;
  const sql = db();
  if (!job.workerId) return unauthorized();
  const [worker] = await sql`SELECT status, capabilities FROM workers WHERE id = ${job.workerId}`;
  const access = decideSkillAccess({
    workerCapabilities: worker && Array.isArray(worker.capabilities) ? (worker.capabilities as unknown[]).filter((c): c is string => typeof c === "string") : null,
    workerStatus: worker ? String(worker.status) : null,
  });
  if (!access.ok) return refuse(access.status, access.error);
  if ((HERMES_SKILL_WRITE_TOOLS as readonly string[]).includes(tool) && job.cancelRequested) {
    return refuse(409, "This task was asked to cancel. Stop work and leave out/ as it is.");
  }
  const [counts] = await sql`
    SELECT
      count(*) FILTER (WHERE job_id = ${job.id})::int AS job_calls,
      count(*) FILTER (WHERE job_id = ${job.id} AND tool = 'hermes-report-skill-issue')::int AS job_reports,
      count(*) FILTER (WHERE worker_id = ${job.workerId} AND created_at > now() - interval '1 hour')::int AS worker_calls
    FROM hermes_skill_calls WHERE worker_id = ${job.workerId} OR job_id = ${job.id}
  `;
  const rate = decideSkillRate({ tool, jobCalls: Number(counts?.job_calls ?? 0), jobReports: Number(counts?.job_reports ?? 0), workerCallsLastHour: Number(counts?.worker_calls ?? 0) });
  if (!rate.ok) return refuse(rate.status, rate.error);

  let answer: GatewayAnswer;
  const logged: { skillId?: string; skillVersion?: string; sha256?: string; source?: string; query?: string } = {};
  if (tool === "hermes-report-skill-issue") {
    const r = await reportSkillIssue(job, args);
    answer = r.answer;
    Object.assign(logged, { skillId: r.skillId, skillVersion: r.skillVersion, sha256: r.sha256, source: r.source });
  } else {
    const lib = await loadLibrary();
    const published = await loadPublished();
    const { list, unavailable } = await hermesList();
    if (tool === "hermes-search-skills") {
      const p = parseSearchArgs(args);
      if (!p.ok) answer = refuse(422, p.error);
      else {
        logged.query = p.value.query;
        answer = {
          status: 200,
          body: {
            ok: true,
            query: p.value.query,
            results: searchSkills(lib, list, p.value.query, p.value.limit, published),
            library_commit: lib.commit,
            ...(unavailable ? { hermes_unavailable: true, note: "Hermes did not answer, so only the studio library and the skills Hermes published are listed." } : {}),
            untrusted: UNTRUSTED_NOTE,
          },
        };
      }
    } else if (tool === "hermes-get-skill") {
      const p = parseGetArgs(args);
      if (!p.ok) answer = refuse(422, p.error);
      else {
        answer = getSkill(lib, list, p.value, await publishedForGet(published, p.value.id, p.value.version));
        logged.skillId = p.value.id;
        const pinned = asRecord(answer.body.pinned);
        if (answer.status === 200 && typeof pinned.id === "string") {
          const pin = pinOf({ id: String(pinned.id), version: String(pinned.version), sha256: String(pinned.sha256) }, pinned.source === "hermes-published" ? "hermes-published" : "library");
          Object.assign(logged, { skillId: pin.id, skillVersion: pin.version, sha256: pin.sha256, source: pin.source });
          const [seen] = await sql`SELECT 1 AS x FROM hermes_skill_calls WHERE job_id = ${job.id} AND tool = 'hermes-get-skill' AND skill_id = ${pin.id} AND skill_version = ${pin.version} AND sha256 IS NOT NULL LIMIT 1`;
          if (!seen && !detached) await addJobEvent(job.id, "info", pinLine(pin));
        } else if (answer.status === 200) logged.source = "hermes-live";
      }
    } else {
      const p = parseVersionsArgs(args);
      if (!p.ok) answer = refuse(422, p.error);
      else {
        answer = listSkillVersions(lib, list, p.value.id, published);
        logged.skillId = p.value.id;
      }
    }
  }
  if (detached) return answer;
  await sql`
    INSERT INTO hermes_skill_calls (job_id, worker_id, tool, skill_id, skill_version, sha256, source, query)
    VALUES (${job.id}, ${job.workerId}, ${tool}, ${logged.skillId?.slice(0, 100) ?? null}, ${logged.skillVersion ?? null}, ${logged.sha256 ?? null}, ${logged.source ?? null}, ${logged.query?.slice(0, 200) ?? null})
  `;
  const reportLengths = tool === "hermes-report-skill-issue" ? { reportChars: JSON.stringify(asRecord(args)).length } : {};
  await audit({
    workerId: job.workerId,
    action: `muse_bridge.${tool}`,
    target: job.id,
    detail: { runId: job.runId, status: answer.status, skill: logged.skillId ?? null, version: logged.skillVersion ?? null, sha256: logged.sha256 ?? null, ...reportLengths },
  });
  return answer;
}

/** The skill versions a job read (get-skill answers from a publish or the library), unique by id@version, in the order read. */
export async function pinsForJob(jobId: string): Promise<Pin[]> {
  const rows = await db()`SELECT skill_id AS id, skill_version AS version, sha256, source FROM hermes_skill_calls WHERE job_id = ${jobId} AND tool = 'hermes-get-skill' AND sha256 IS NOT NULL ORDER BY id`;
  return mergePins(rows);
}

/** The same for every attempt of a Muse task (each attempt is its own job). */
export async function pinsForTask(taskId: string): Promise<Pin[]> {
  const rows = await db()`
    SELECT c.skill_id AS id, c.skill_version AS version, c.sha256, c.source
    FROM hermes_skill_calls c JOIN jobs j ON j.id = c.job_id
    WHERE j.payload->>'facadeTaskId' = ${taskId} AND c.tool = 'hermes-get-skill' AND c.sha256 IS NOT NULL
    ORDER BY c.id
  `;
  return mergePins(rows);
}

export interface SkillIssueRow {
  id: string;
  code: string;
  taskCode: string | null;
  runId: string | null;
  skillId: string;
  skillVersion: string | null;
  skillSha256: string | null;
  source: string | null;
  kind: string;
  summary: string;
  detail: string;
  proposedChange: string;
  status: SkillIssueStatus;
  statusNote: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Reports newest first, for the Styles page and the muse_skill_issues tool. */
export async function listSkillIssues(opts: { status?: SkillIssuesArgs["status"]; skill?: string; limit: number }): Promise<SkillIssueRow[]> {
  const status = opts.status && opts.status !== "all" ? opts.status : null;
  const rows = await db()`
    SELECT id, code, task_code, run_id, skill_id, skill_version, skill_sha256, source, kind, summary, detail, proposed_change, status, status_note, created_at, updated_at
    FROM hermes_skill_issues
    WHERE (${status}::text IS NULL OR status = ${status}) AND (${opts.skill ?? null}::text IS NULL OR skill_id = ${opts.skill ?? null})
    ORDER BY created_at DESC LIMIT ${Math.max(1, Math.min(50, opts.limit))}
  `;
  return rows.map((r) => ({
    id: String(r.id),
    code: String(r.code),
    taskCode: (r.task_code as string | null) ?? null,
    runId: (r.run_id as string | null) ?? null,
    skillId: String(r.skill_id),
    skillVersion: (r.skill_version as string | null) ?? null,
    skillSha256: (r.skill_sha256 as string | null) ?? null,
    source: (r.source as string | null) ?? null,
    kind: String(r.kind),
    summary: String(r.summary),
    detail: String(r.detail ?? ""),
    proposedChange: String(r.proposed_change ?? ""),
    status: String(r.status) as SkillIssueStatus,
    statusNote: (r.status_note as string | null) ?? null,
    createdAt: r.created_at as Date,
    updatedAt: r.updated_at as Date,
  }));
}

/** The owner's decision on a report. Returns false when there is no such report. */
export async function setSkillIssueStatus(id: string, status: Exclude<SkillIssueStatus, "open">, note: string): Promise<boolean> {
  const rows = await db()`UPDATE hermes_skill_issues SET status = ${status}, status_note = ${note.slice(0, 500) || null}, updated_at = now() WHERE id = ${id}::uuid RETURNING id`;
  return rows.length > 0;
}
