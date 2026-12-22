import "server-only";
import { randomBytes } from "node:crypto";
import { after } from "next/server";
import { db } from "./db.ts";
import { audit } from "./audit.ts";
import { addJobEvent } from "./jobs.ts";
import { continueAfterHermes } from "./muse-facade.ts";
import { hermesText } from "./hermes-json.ts";
import type { BridgeJob } from "./muse-bridge.ts";
import { facadeTaskScope } from "../studio/muse-bridge.ts";
import {
  HERMES_ASK_KIND,
  HERMES_ASK_LIMITS,
  HERMES_ASK_RETRIES,
  ANSWER_UNTRUSTED_NOTE,
  ASK_THREAD_LIMITS,
  TICKET_NOT_FOUND,
  answerView,
  askEventLine,
  askFailureText,
  askReceipt,
  busyOutcome,
  clockUtc,
  decideAskAccess,
  earlierAsksForPrompt,
  decideAskRate,
  decideTicketAccess,
  hermesAskMessages,
  parseAnswerArgs,
  parseAskArgs,
  shouldKick,
  ticketFrom,
  validateAskAnswer,
  type AskRow,
  type HermesAskStatus,
  type HermesAskTool,
} from "../studio/hermes-ask.ts";
import {
  READ_ONLY_ASK_LIMITS,
  READ_ONLY_TIMEOUT_MESSAGE,
  answerSummary,
  answerWasTruncated,
  capAnswerChars,
  decideReadOnlyAskRate,
  decideReadOnlyWait,
  readOnlyAskMessages,
  readOnlyFailureBody,
  refusalAuditDetail,
  type ReadOnlyCode,
} from "../studio/connector-readonly.ts";

/**
 * Muse asks Hermes (worker 0.26.0), database side. The rules and their tests are in studio/hermes-ask.ts, the whole
 * picture in docs/muse-bridge.md "Asking Hermes".
 *
 * hermes-ask stores the question as a ticket and returns at once; the question goes to Hermes in the background through
 * hermes-json.ts hermesText, the only place that holds the Hermes key, inside the shared gate. A busy Hermes (rate
 * limited, or the gate full) puts the ticket back to queued with busy_until; the next hermes-answer poll after that time
 * starts it again, as it does for a ticket a portal restart left behind. A slow Hermes (it took the question and did
 * not finish in time) fails the ticket, so the same question never runs twice. Each ask carries the earlier answered
 * asks of the same job, facade task or run, so Hermes can follow on. Every query is scoped by the job the bridge token
 * belongs to, so a task only ever reads its own tickets.
 *
 * An answer can come after the Muse job ended (Muse did not wait). The task is then needs_input, "waiting for Hermes's
 * answer", and settleAfterJob below starts the follow-up attempt through the reply path (continueAfterHermes), at most
 * once per ask. A job that is not a facade task only gets a job event: no pipeline stage is run again.
 */

type Answer = { status: number; body: Record<string, unknown> };
const refuse = (status: number, error: string): Answer => ({ status, body: { ok: false, error } });
const asRecord = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const dateOrNull = (v: unknown): Date | null => (v === null || v === undefined ? null : new Date(v as string | Date));

function toAskRow(r: Record<string, unknown>): AskRow {
  return {
    ticket: String(r.ticket),
    status: String(r.status) as HermesAskStatus,
    answer: (r.answer as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    attempts: Number(r.attempts ?? 0),
    busyUntil: dateOrNull(r.busy_until),
    createdAt: new Date(r.created_at as string | Date),
    startedAt: dateOrNull(r.started_at),
    answeredAt: dateOrNull(r.answered_at),
  };
}

/** Runs processAsk after the response is sent; outside a request (a test, a script) as a plain background promise. */
function inBackground(id: string) {
  const run = () => processAsk(id).catch((err) => console.error("hermes ask failed", err));
  try {
    after(run);
  } catch {
    void run();
  }
}

async function taskEvent(taskId: string | null, kind: "task.hermes_asked" | "task.hermes_answered", jobId: string, detail: Record<string, unknown>) {
  if (!taskId) return;
  await db()`INSERT INTO muse_task_events (task_id, kind, job_id, detail) VALUES (${taskId}::uuid, ${kind}, ${jobId}::uuid, ${JSON.stringify(detail)}::text::jsonb)`;
}

/**
 * After an ask settled (answered or failed): if its job already ended, the answer came too late for Muse to use.
 * A facade task continues from the answer (or stays needs_input with the error, see continueAfterHermes); any other job
 * only gets an event that says so. Never throws: the ask itself is already recorded.
 */
async function settleAfterJob(jobId: string, ticket: string, taskId: string | null, outcome: "answered" | "failed") {
  try {
    const [j] = await db()`SELECT status FROM jobs WHERE id = ${jobId}`;
    if (!j || !["succeeded", "failed", "cancelled"].includes(String(j.status))) return;
    if (!taskId) {
      await addJobEvent(jobId, "info", `Hermes ${outcome === "answered" ? "answered" : "could not answer"} ${ticket} after the job ended; nothing was run again`);
      return;
    }
    const result = await continueAfterHermes(jobId, ticket);
    const what = outcome === "answered" ? "Hermes's answer" : "Hermes's failure";
    await addJobEvent(jobId, "info", result === "continued" ? `${what} to ${ticket} started a follow-up attempt of the task` : `${what} to ${ticket} came after the job ended; the task did not continue by itself (${result})`);
  } catch (err) {
    console.error("hermes ask follow-up failed", ticket, err);
  }
}

async function workerAccess(job: BridgeJob): Promise<Answer | null> {
  if (!job.workerId) return refuse(401, "Bridge token is not valid");
  const [worker] = await db()`SELECT status, capabilities FROM workers WHERE id = ${job.workerId}`;
  const access = decideAskAccess({
    workerCapabilities: worker && Array.isArray(worker.capabilities) ? (worker.capabilities as unknown[]).filter((c): c is string => typeof c === "string") : null,
    workerStatus: worker ? String(worker.status) : null,
  });
  return access.ok ? null : refuse(access.status, access.error);
}

/** hermes-ask: checks, stores the ticket queued, records it, and starts the ask in the background. */
export async function askHermes(job: BridgeJob, args: unknown): Promise<Answer> {
  const denied = await workerAccess(job);
  if (denied) return denied;
  if (job.cancelRequested) return refuse(409, "This task was asked to cancel. Stop work and leave out/ as it is.");
  const parsed = parseAskArgs(args);
  if (!parsed.ok) return refuse(422, parsed.error);
  const sql = db();
  const [counts] = await sql`
    SELECT
      count(*) FILTER (WHERE job_id = ${job.id})::int AS job_asks,
      count(*) FILTER (WHERE worker_id = ${job.workerId} AND mode = 'task' AND created_at > now() - interval '1 hour')::int AS worker_asks
    FROM hermes_asks WHERE worker_id = ${job.workerId} OR job_id = ${job.id}
  `;
  const rate = decideAskRate({ jobAsks: Number(counts?.job_asks ?? 0), workerAsksLastHour: Number(counts?.worker_asks ?? 0) });
  if (!rate.ok) return refuse(rate.status, rate.error);

  const taskText = facadeTaskScope(job.payload);
  const taskId = taskText === "" ? null : taskText;
  const { question, context } = parsed.value;
  let id: string | null = null;
  let ticket = "";
  // 40 random bits: a clash is very unlikely, and the unique ticket makes a second draw safe.
  for (let i = 0; i < 3 && id === null; i++) {
    ticket = ticketFrom(randomBytes(5));
    const rows = await sql`
      INSERT INTO hermes_asks (ticket, job_id, worker_id, run_id, facade_task_id, question, context, status)
      VALUES (${ticket}, ${job.id}, ${job.workerId}, ${job.runId}::uuid, ${taskId}::uuid, ${question}, ${context}, 'queued')
      ON CONFLICT (ticket) DO NOTHING
      RETURNING id
    `;
    if (rows[0]) id = String(rows[0].id);
  }
  if (id === null) return refuse(500, "Could not store the question. Try again.");

  await addJobEvent(job.id, "info", askEventLine(ticket, question));
  await taskEvent(taskId, "task.hermes_asked", job.id, { ticket, question_chars: question.length });
  await audit({
    workerId: job.workerId,
    action: "muse_bridge.hermes-ask",
    target: job.id,
    detail: { runId: job.runId, taskId, ticket, questionChars: question.length, contextBytes: Buffer.byteLength(context, "utf8") },
  });
  inBackground(id);
  return { status: 200, body: askReceipt(ticket) };
}

/**
 * Asks Hermes for one ticket. Claims it first, so two pollers never ask twice: queued (and not waiting on busy_until),
 * or asking for longer than a whole ask can take (its processor is gone). Records the outcome everywhere the ask was.
 */
export async function processAsk(id: string): Promise<void> {
  const sql = db();
  const [claimed] = await sql`
    UPDATE hermes_asks SET status = 'asking', started_at = now(), attempts = attempts + 1
    WHERE id = ${id}
      AND ((status = 'queued' AND (busy_until IS NULL OR busy_until <= now()))
        OR (status = 'asking' AND started_at < now() - make_interval(secs => ${HERMES_ASK_LIMITS.staleAskingSec})))
    RETURNING id, ticket, job_id, worker_id, run_id, facade_task_id, question, context, attempts, mode, connector_key_id
  `;
  if (!claimed) return;
  // A read-only ask (connector, no task) has no job: no job event, no thread, no follow-up attempt.
  if (String(claimed.mode) === "read_only") {
    await processReadOnlyAsk(claimed);
    return;
  }
  const ticket = String(claimed.ticket);
  const jobId = String(claimed.job_id);
  const taskId = (claimed.facade_task_id as string | null) ?? null;
  const attempts = Number(claimed.attempts);
  const workerId = (claimed.worker_id as string | null) ?? null;
  const [jobRow] = await sql`SELECT payload FROM jobs WHERE id = ${jobId}`;
  const payload = asRecord(jobRow?.payload);
  const runId = (claimed.run_id as string | null) ?? null;
  const [run] = runId ? await sql`SELECT code FROM pipeline_runs WHERE id = ${runId}` : [];
  // The same task's earlier answers, newest first; earlierAsksForPrompt keeps what fits and puts them oldest first.
  const earlierRows = await sql`
    SELECT question, answer FROM hermes_asks
    WHERE id <> ${id} AND status = 'answered' AND answer IS NOT NULL
      AND created_at < (SELECT created_at FROM hermes_asks WHERE id = ${id})
      AND (job_id = ${jobId}
        OR (${taskId}::uuid IS NOT NULL AND facade_task_id = ${taskId}::uuid)
        OR (${runId}::uuid IS NOT NULL AND run_id = ${runId}::uuid))
    ORDER BY created_at DESC LIMIT ${ASK_THREAD_LIMITS.asks}
  `;
  const earlier = earlierAsksForPrompt(earlierRows.map((r) => ({ question: String(r.question), answer: String(r.answer) })));
  const messages = hermesAskMessages({
    earlier,
    question: String(claimed.question),
    context: String(claimed.context ?? ""),
    job: {
      id: jobId,
      runCode: run ? ((run.code as string | null) ?? null) : null,
      taskCode: typeof payload.facadeTaskCode === "string" ? payload.facadeTaskCode : null,
      stage: typeof payload.museStage === "string" ? payload.museStage : typeof payload.stage === "string" ? payload.stage : null,
    },
  });

  // hermesText answers failures as values; a throw (a bug, a lost database) is logged here and counts as unreachable.
  const result = await hermesText(messages, validateAskAnswer, { kind: HERMES_ASK_KIND, retries: HERMES_ASK_RETRIES }).catch((err: unknown) => {
    console.error("hermes ask call threw", err);
    return { ok: false as const, cause: "unreachable" as const, error: "threw" };
  });
  if (result.ok) {
    const answer = result.value;
    await sql`UPDATE hermes_asks SET status = 'answered', answer = ${answer}, error = NULL, busy_until = NULL, answered_at = now() WHERE id = ${id} AND status = 'asking'`;
    await addJobEvent(jobId, "info", `Hermes answered ${ticket} (${answer.length} characters)`);
    await taskEvent(taskId, "task.hermes_answered", jobId, { ticket, status: "answered", answer_chars: answer.length });
    await audit({ workerId, action: "muse_bridge.hermes-ask.answered", target: jobId, detail: { ticket, attempts, answerChars: answer.length, earlierAsks: earlier.length } });
    await settleAfterJob(jobId, ticket, taskId, "answered");
    return;
  }
  const slow = result.cause === "busy" && "slow" in result && result.slow !== undefined;
  if (result.cause === "busy" && busyOutcome(attempts, slow) === "queued") {
    const until = result.busyUntil ?? new Date(Date.now() + 60_000);
    await sql`UPDATE hermes_asks SET status = 'queued', busy_until = ${until}, error = NULL WHERE id = ${id} AND status = 'asking'`;
    await addJobEvent(jobId, "warn", `Hermes is busy; ${ticket} waits until ${clockUtc(until)}`);
    return;
  }
  const error = askFailureText(slow ? "slow" : result.cause);
  await sql`UPDATE hermes_asks SET status = 'failed', error = ${error}, busy_until = NULL, answered_at = now() WHERE id = ${id} AND status = 'asking'`;
  await addJobEvent(jobId, "warn", `Hermes could not answer ${ticket}: ${error}`);
  await taskEvent(taskId, "task.hermes_answered", jobId, { ticket, status: "failed", error });
  await audit({ workerId, action: "muse_bridge.hermes-ask.failed", target: jobId, detail: { ticket, attempts, cause: slow ? "slow" : result.cause } });
  await settleAfterJob(jobId, ticket, taskId, "failed");
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The refusal of a read-only ask (classifier, rate, context), audited with its code and answered with {ok:false, code, error}. */
export async function refuseReadOnly(i: { workerId: string; keyId: string; question: string; code: ReadOnlyCode; error: string }): Promise<Answer> {
  await audit({ workerId: i.workerId, action: "connector.hermes_ask.read_only", target: null, detail: refusalAuditDetail({ keyId: i.keyId, code: i.code, question: i.question }) }).catch((err) => {
    console.error("connector audit failed", err instanceof Error ? err.message : String(err));
  });
  return readOnlyFailureBody(i.code, i.error);
}

/**
 * A read-only ask from the connector, outside a task (tier 2). Rate limits are per key (an hour and a day); the context
 * is the pack the portal built from this worker's own recent jobs (never text from the caller). The ask is stored with
 * mode read_only and no job, then the call WAITS for Hermes up to READ_ONLY_ASK_LIMITS.waitSec: the relay (processAsk)
 * starts at once as a plain promise, not through after(), because after() runs once the response is sent and this
 * response waits for the answer. The stored ticket is polled; an answer in time is returned. Past the budget the ticket
 * is closed as timed_out (a late answer is dropped, processReadOnlyAsk only writes over a ticket still asking) and the
 * call returns code timeout. Everything is audited once, with the key id, the worker, the question and the status.
 */
export async function askReadOnly(i: { workerId: string; workerName: string; keyId: string; question: string; buildPack: () => Promise<string> }): Promise<Answer> {
  const sql = db();
  const [counts] = await sql`
    SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS key_hour,
           count(*)::int AS key_day
    FROM hermes_asks WHERE mode = 'read_only' AND connector_key_id = ${i.keyId} AND created_at > now() - interval '1 day'
  `;
  const rate = decideReadOnlyAskRate({ keyAsksLastHour: Number(counts?.key_hour ?? 0), keyAsksLastDay: Number(counts?.key_day ?? 0) });
  if (!rate.ok) return refuseReadOnly({ workerId: i.workerId, keyId: i.keyId, question: i.question, code: rate.code, error: rate.error });
  const pack = await i.buildPack();
  let id: string | null = null;
  let ticket = "";
  for (let n = 0; n < 3 && id === null; n++) {
    ticket = ticketFrom(randomBytes(5));
    const rows = await sql`
      INSERT INTO hermes_asks (ticket, job_id, worker_id, connector_key_id, mode, question, context, status)
      VALUES (${ticket}, NULL, ${i.workerId}, ${i.keyId}::uuid, 'read_only', ${i.question}, ${pack}, 'queued')
      ON CONFLICT (ticket) DO NOTHING
      RETURNING id
    `;
    if (rows[0]) id = String(rows[0].id);
  }
  if (id === null) return refuse(500, "Could not store the question. Try again.");

  const started = Date.now();
  void processAsk(id).catch((err) => console.error("hermes ask failed", err));
  let outcome: "answered" | "failed" | "timeout" = "failed";
  let row: Record<string, unknown> | undefined;
  try {
    for (;;) {
      [row] = await sql`SELECT status, answer, error FROM hermes_asks WHERE id = ${id}`;
      const d = decideReadOnlyWait({ status: row ? String(row.status) : "failed" }, Date.now() - started);
      if (d === "wait") {
        await sleep(READ_ONLY_ASK_LIMITS.pollMs);
        continue;
      }
      outcome = d;
      break;
    }
    if (outcome === "timeout" && String(row?.status) !== "timed_out") {
      // Close the ticket for good. Only a ticket still waiting is closed: an answer that just landed wins.
      const closed = await sql`
        UPDATE hermes_asks SET status = 'timed_out', error = ${READ_ONLY_TIMEOUT_MESSAGE}, busy_until = NULL, answered_at = now()
        WHERE id = ${id} AND status IN ('queued', 'asking') RETURNING id
      `;
      if (closed.length === 0) {
        [row] = await sql`SELECT status, answer, error FROM hermes_asks WHERE id = ${id}`;
        outcome = row && String(row.status) === "answered" ? "answered" : row && String(row.status) === "failed" ? "failed" : "timeout";
      }
    }
  } catch (err) {
    console.error("hermes read-only wait failed", err instanceof Error ? err.message : String(err));
    outcome = "failed";
  }

  const answer = outcome === "answered" && row && typeof row.answer === "string" ? row.answer : null;
  const detail: Record<string, unknown> = {
    keyId: i.keyId,
    mode: "read_only",
    ticket,
    status: outcome,
    question: i.question,
    questionChars: i.question.length,
    contextBytes: Buffer.byteLength(pack, "utf8"),
    waitedMs: Date.now() - started,
    ...(answer !== null ? { answerChars: answer.length, truncated: answerWasTruncated(answer), answerSummary: answerSummary(answer) } : {}),
    ...(outcome === "timeout" ? { code: "timeout" } : {}),
    ...(outcome === "failed" ? { code: "hermes_failed", error: row && typeof row.error === "string" ? row.error : undefined } : {}),
  };
  await audit({ workerId: i.workerId, action: "connector.hermes_ask.read_only", target: ticket, detail }).catch((err) => {
    console.error("connector audit failed", err instanceof Error ? err.message : String(err));
  });

  if (answer !== null) {
    return { status: 200, body: { ok: true, ticket, status: "answered", mode: "read_only", answer, truncated: answerWasTruncated(answer), untrusted: ANSWER_UNTRUSTED_NOTE } };
  }
  const failure = outcome === "timeout" ? readOnlyFailureBody("timeout", READ_ONLY_TIMEOUT_MESSAGE) : readOnlyFailureBody("hermes_failed", row && typeof row.error === "string" && row.error ? row.error : askFailureText("unreachable"));
  return { status: failure.status, body: { ...failure.body, ticket, status: outcome === "timeout" ? "timed_out" : "failed" } };
}

/**
 * Hermes's turn for a read-only ask: one call of at most waitSec, no retry, no requeue (the caller is waiting, so a busy
 * Hermes is a failure now, not a later try). The row is only written while it is still asking, so a ticket the wait
 * closed as timed_out is never overwritten. The request that waits records the audit row.
 */
async function processReadOnlyAsk(claimed: Record<string, unknown>): Promise<void> {
  const sql = db();
  const id = String(claimed.id);
  const workerId = (claimed.worker_id as string | null) ?? null;
  const [w] = workerId ? await sql`SELECT name FROM workers WHERE id = ${workerId}` : [];
  const messages = readOnlyAskMessages({ workerName: w ? String(w.name) : "unknown", question: String(claimed.question), contextPack: String(claimed.context ?? "") });
  const result = await hermesText(messages, validateAskAnswer, {
    kind: HERMES_ASK_KIND,
    retries: 0,
    timeoutMs: READ_ONLY_ASK_LIMITS.waitSec * 1000,
    queueTimeoutMs: 15_000,
  }).catch((err: unknown) => {
    console.error("hermes read-only ask call threw", err);
    return { ok: false as const, cause: "unreachable" as const, error: "threw" };
  });
  if (result.ok) {
    const capped = capAnswerChars(result.value);
    await sql`UPDATE hermes_asks SET status = 'answered', answer = ${capped.text}, error = NULL, busy_until = NULL, answered_at = now() WHERE id = ${id} AND status = 'asking'`;
    return;
  }
  const slow = result.cause === "busy" && "slow" in result && result.slow !== undefined;
  const error = askFailureText(slow ? "slow" : result.cause);
  await sql`UPDATE hermes_asks SET status = 'failed', error = ${error}, busy_until = NULL, answered_at = now() WHERE id = ${id} AND status = 'asking'`;
}

/**
 * hermes_answer for the connector: the ticket's state, for tickets THIS WORKER asked (a task ask or a read-only ask, from
 * any of its keys). Another worker's ticket is the same 404 as an unknown one. Starts a ticket nobody is working on.
 */
export async function hermesAnswerForWorker(workerId: string, args: unknown): Promise<Answer> {
  const parsed = parseAnswerArgs(args);
  if (!parsed.ok) return refuse(422, parsed.error);
  const [r] = await db()`
    SELECT id, ticket, status, answer, error, attempts, busy_until, created_at, started_at, answered_at, mode, worker_id
    FROM hermes_asks WHERE ticket = ${parsed.value.ticket}
  `;
  const access = decideTicketAccess(r ? { workerId: (r.worker_id as string | null) ?? null } : null, workerId);
  if (!r || !access.ok) return refuse(404, TICKET_NOT_FOUND);
  const row = toAskRow(r);
  const now = new Date();
  if (shouldKick(row, now)) inBackground(String(r.id));
  const truncated = String(r.mode) === "read_only" && row.status === "answered" ? { truncated: answerWasTruncated(row.answer) } : {};
  return { status: 200, body: { ok: true, mode: String(r.mode), ...answerView(row, now), ...truncated } };
}

/** hermes-answer: the ticket's state, for tickets of this job only. Starts a ticket again that nobody is working on. */
export async function hermesAnswer(job: BridgeJob, args: unknown): Promise<Answer> {
  const denied = await workerAccess(job);
  if (denied) return denied;
  const parsed = parseAnswerArgs(args);
  if (!parsed.ok) return refuse(422, parsed.error);
  const [r] = await db()`
    SELECT id, ticket, status, answer, error, attempts, busy_until, created_at, started_at, answered_at
    FROM hermes_asks WHERE ticket = ${parsed.value.ticket} AND job_id = ${job.id}
  `;
  if (!r) return refuse(404, "No such ticket for this task. Use the ticket hermes-ask printed.");
  const row = toAskRow(r);
  const now = new Date();
  if (shouldKick(row, now)) inBackground(String(r.id));
  return { status: 200, body: { ok: true, ...answerView(row, now) } };
}

/** The two ask tools of the bridge (dispatched from server/muse-bridge.ts runBridgeTool). */
export async function runHermesAskTool(job: BridgeJob, tool: HermesAskTool, args: unknown): Promise<Answer> {
  return tool === "hermes-ask" ? askHermes(job, args) : hermesAnswer(job, args);
}
