import "server-only";
import { db } from "./db.ts";
import { latestGatesByRun } from "./reviews.ts";
import type { GateResult } from "../studio/qc.ts";
import type { ReviewKind, ReviewPayload, ReviewState } from "../studio/review.ts";

export interface RunSummary {
  id: string;
  /** The short number a person can say ("VS-0042"), from migration 0026. Empty if the row has none. */
  code: string;
  topic: string;
  state: string;
  channelName: string;
  templateId: string;
  level: number;
  createdAt: Date;
  finishedAt: Date | null;
  /** The stage the run is at, from the newest stage row. */
  currentStage: string;
}

export interface StageView {
  id: string;
  stage: string;
  attempt: number;
  state: string;
  output: Record<string, unknown>;
  error: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  /** Set while the stage waits for a rate-limited Hermes. */
  notBefore: Date | null;
}

export interface WorkOrderView {
  id: string;
  stage: string;
  shotRef: string;
  executor: string;
  state: string;
  spec: Record<string, unknown>;
  attempts: number;
  provider: string;
  error: string;
  jobId: string;
  /** Why a pending order is waiting (for example Hermes is rate limited), and until when. */
  waitReason: string;
  notBefore: Date | null;
}

export interface RunReviewView {
  id: string;
  stage: string;
  kind: ReviewKind;
  state: ReviewState;
  payload: ReviewPayload;
  note: string;
  createdAt: Date;
}

export interface RunDetail {
  run: RunSummary & { config: Record<string, unknown> };
  /** The newest attempt of each stage, in pipeline order. */
  stages: StageView[];
  attempts: number;
  workOrders: WorkOrderView[];
  reviews: RunReviewView[];
  gates: GateResult[];
}

export const STAGE_ORDER = ["idea", "research", "script", "storyboard", "scene-spec", "skill-brief", "html-design", "preview", "assets", "voice", "draft", "render", "qc", "approval", "upload", "claim-watch", "publish", "learn"];

function obj(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function summaryFrom(r: Record<string, unknown>): RunSummary {
  return {
    id: r.id as string,
    code: (r.code as string | null) ?? "",
    topic: (r.topic as string | null) ?? "",
    state: r.state as string,
    channelName: (r.channel_name as string | null) ?? "",
    templateId: (r.template_id as string | null) ?? "",
    level: Number(r.autonomy_level),
    createdAt: r.created_at as Date,
    finishedAt: (r.finished_at as Date | null) ?? null,
    currentStage: (r.current_stage as string | null) ?? "",
  };
}

export async function listRuns(limit = 30): Promise<RunSummary[]> {
  const rows = await db()`
    SELECT r.id, r.code, r.topic, r.state, r.template_id, r.autonomy_level, r.created_at, r.finished_at, c.name AS channel_name,
      (SELECT s.stage FROM pipeline_stages s WHERE s.run_id = r.id ORDER BY s.started_at DESC NULLS FIRST, s.attempt DESC LIMIT 1) AS current_stage
    FROM pipeline_runs r LEFT JOIN channels c ON c.id = r.channel_id
    WHERE r.kind = 'production'
    ORDER BY r.created_at DESC
    LIMIT ${limit}
  `;
  return rows.map((r) => summaryFrom(r));
}

export async function getRun(id: string): Promise<RunDetail | null> {
  const sql = db();
  const [r] = await sql`
    SELECT r.id, r.code, r.topic, r.state, r.template_id, r.autonomy_level, r.created_at, r.finished_at, r.config, c.name AS channel_name
    FROM pipeline_runs r LEFT JOIN channels c ON c.id = r.channel_id
    WHERE r.id = ${id}
  `;
  if (!r) return null;
  const [stageRows, orderRows, reviewRows, gates] = await Promise.all([
    sql`SELECT id, stage, attempt, state, output, error, started_at, finished_at, not_before FROM pipeline_stages WHERE run_id = ${id} ORDER BY attempt`,
    sql`SELECT id, stage, shot_ref, executor, state, spec, attempts, provider, error, job_id, wait_reason, not_before FROM work_orders WHERE run_id = ${id} ORDER BY shot_ref`,
    sql`SELECT id, stage, kind, state, payload, note, created_at FROM review_items WHERE run_id = ${id} ORDER BY created_at DESC`,
    latestGatesByRun([id]),
  ]);
  const newest = new Map<string, StageView>();
  for (const s of stageRows) {
    const view: StageView = {
      id: s.id as string,
      stage: s.stage as string,
      attempt: s.attempt as number,
      state: s.state as string,
      output: obj(s.output),
      error: (s.error as string | null) ?? null,
      startedAt: (s.started_at as Date | null) ?? null,
      finishedAt: (s.finished_at as Date | null) ?? null,
      notBefore: (s.not_before as Date | null) ?? null,
    };
    const prev = newest.get(view.stage);
    if (!prev || view.attempt > prev.attempt) newest.set(view.stage, view);
  }
  const stages = [...newest.values()].sort((a, b) => STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage));
  const current = [...stages].reverse().find((s) => s.state !== "skipped");
  return {
    run: { ...summaryFrom({ ...r, current_stage: current?.stage ?? "" }), config: obj(r.config) },
    stages,
    attempts: stageRows.length,
    workOrders: orderRows.map((w): WorkOrderView => ({
      id: w.id as string,
      stage: w.stage as string,
      shotRef: (w.shot_ref as string | null) ?? "",
      executor: w.executor as string,
      state: w.state as string,
      spec: obj(w.spec),
      attempts: typeof w.attempts === "number" ? w.attempts : 0,
      provider: (w.provider as string | null) ?? "",
      error: (w.error as string | null) ?? "",
      jobId: (w.job_id as string | null) ?? "",
      waitReason: (w.wait_reason as string | null) ?? "",
      notBefore: (w.not_before as Date | null) ?? null,
    })),
    reviews: reviewRows.map((v): RunReviewView => {
      const p = obj(v.payload);
      return {
        id: v.id as string,
        stage: v.stage as string,
        kind: v.kind as ReviewKind,
        state: v.state as ReviewState,
        payload: { summary: typeof p.summary === "string" ? p.summary : "", error: typeof p.error === "string" ? p.error : undefined },
        note: (v.note as string | null) ?? "",
        createdAt: v.created_at as Date,
      };
    }),
    gates: gates.get(id) ?? [],
  };
}

export interface WaitingRun {
  runId: string;
  topic: string;
  channelName: string;
  stage: string;
  until: Date;
  /** The stage's stored wait (why it waits: a rate limit or a slow answer), for pacing.ts stageWaitText. */
  hermesWait: unknown;
}

/** Runs whose current stage waits for a rate-limited Hermes, for the Review inbox. Database only, no network. */
export async function listWaitingRuns(limit = 20): Promise<WaitingRun[]> {
  const rows = await db()`
    SELECT r.id, r.topic, c.name AS channel_name, s.stage, s.not_before, s.output->'hermesWait' AS hermes_wait
    FROM pipeline_stages s
    JOIN pipeline_runs r ON r.id = s.run_id
    LEFT JOIN channels c ON c.id = r.channel_id
    WHERE s.state = 'pending' AND s.not_before IS NOT NULL AND r.state = 'running'
    ORDER BY s.not_before
    LIMIT ${limit}
  `;
  const out: WaitingRun[] = [];
  for (const r of rows) {
    const until = r.not_before instanceof Date ? r.not_before : null;
    if (!until) continue;
    out.push({
      runId: r.id as string,
      topic: (r.topic as string | null) ?? "",
      channelName: (r.channel_name as string | null) ?? "",
      stage: r.stage as string,
      until,
      hermesWait: r.hermes_wait ?? null,
    });
  }
  return out;
}
