import Link from "next/link";
import { randomUUID } from "node:crypto";
import { notFound } from "next/navigation";
import { requireUser, hasRole } from "@/lib/server/auth.ts";
import { ownerTaskDetail } from "@/lib/server/muse-task-owner.ts";
import { Alert, Card, CardBody, CardHeader, LinkButton, PageHeader, timeAgo } from "@/components/ui.tsx";
import { SubmitButton } from "@/components/client.tsx";
import { AutoRefresh } from "@/components/auto-refresh.tsx";
import { parseTaskCode, parseQuestions, TERMINAL_STATES, type FacadeState } from "@/lib/studio/muse-facade.ts";
import { detailQuietText, eventLabel, formRequestId, sizeLabel, taskActions } from "@/lib/studio/muse-task-detail.ts";
import { cancelTaskAction } from "../actions.ts";
import { ReplyForm } from "./reply-form.tsx";
import { TaskStatusBadge } from "../task-status.tsx";

export const metadata = { title: "Task" };
export const dynamic = "force-dynamic";

function List({ title, items }: { title: string; items: readonly string[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <h3 className="text-xs font-medium uppercase tracking-wide text-muted">{title}</h3>
      <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm">
        {items.map((t, i) => (
          <li key={i} className="break-words">
            {t}
          </li>
        ))}
      </ul>
    </div>
  );
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export default async function TaskPage({ params }: { params: Promise<{ code: string }> }) {
  const user = await requireUser();
  const { code } = await params;
  if (!parseTaskCode(code)) notFound();
  const d = await ownerTaskDetail(code).catch((err) => {
    console.error("task page: could not load", err);
    return undefined;
  });
  if (d === undefined) {
    return (
      <>
        <PageHeader title="Task" actions={<LinkButton href="/tasks">All tasks</LinkButton>} />
        <Alert tone="danger">This task could not be loaded. Try again in a moment.</Alert>
      </>
    );
  }
  if (!d) return notFound();
  const status = d.task.status as FacadeState;
  const message = text(d.task.message);
  const questions = parseQuestions(d.task.questions);
  const actions = taskActions({ status, canEdit: hasRole(user.role, "editor") });
  const quiet = detailQuietText({ status, lastProgressAt: d.lastProgressAt });
  const live = !TERMINAL_STATES.has(status) && status !== "needs_input";
  const req = d.request;
  const result = d.task.result && typeof d.task.result === "object" ? (d.task.result as Record<string, unknown>) : null;
  const resultSummary = result ? text(result.summary) || text(result.message) : "";
  const perms = req.permissions;

  return (
    <>
      <AutoRefresh active={live} seconds={5} />
      <PageHeader
        title={`${d.task.code}`}
        description={`${req.type} · created by ${d.createdBy} · ${timeAgo(text(d.task.created_at))} · attempt ${d.task.attempt}`}
        actions={<LinkButton href="/tasks">All tasks</LinkButton>}
      />
      <div className="mb-4 flex flex-wrap items-center gap-2" data-testid="task-status">
        <TaskStatusBadge status={status} />
        {message && <span className="break-words text-sm text-muted">{message}</span>}
      </div>
      {quiet && (
        <div className="mb-4" data-testid="task-quiet">
          <Alert tone="warn">
            {quiet.text} <span className="block text-xs">{quiet.detail}</span>
          </Alert>
        </div>
      )}
      {text(d.task.error) && (
        <div className="mb-4">
          <Alert tone="danger">{text(d.task.error)}</Alert>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div className="space-y-6">
          <Card>
            <CardHeader title="What was asked" />
            <CardBody className="space-y-4">
              <p className="whitespace-pre-wrap break-words text-sm">{req.objective}</p>
              <List title="Limits" items={req.constraints} />
              <List title="What was wanted back" items={req.deliverables} />
              <List title="How it is judged" items={req.acceptanceCriteria} />
              <p className="text-xs text-muted" data-testid="task-permissions">
                Muse may read the run: {perms.readRun ? "yes" : "no"}. Write files: {perms.writeArtifacts ? "yes" : "no"}. Start a render: no. Act outside the studio: no.
              </p>
              {d.run && (
                <p className="text-sm">
                  Run:{" "}
                  <Link href={`/studio/runs/${d.run.id}`} className="text-accent underline-offset-2 hover:underline">
                    {d.run.code ? `${d.run.code} ` : ""}
                    {d.run.topic}
                  </Link>
                </p>
              )}
            </CardBody>
          </Card>

          {actions.reply && (
            <Card>
              <CardHeader title="Muse needs your answer" />
              <CardBody className="space-y-4">
                {questions.length > 0 && (
                  <ol className="list-decimal space-y-2 pl-5 text-sm" data-testid="task-questions">
                    {questions.map((q, i) => (
                      <li key={i} className="break-words">
                        {q.question}
                        {q.why && <span className="block text-xs text-muted">{q.why}</span>}
                        {q.options && q.options.length > 0 && <span className="block text-xs text-muted">Options: {q.options.join(", ")}</span>}
                      </li>
                    ))}
                  </ol>
                )}
                <ReplyForm code={d.task.code as string} requestId={formRequestId(randomUUID())} />
              </CardBody>
            </Card>
          )}

          {(result || resultSummary) && (
            <Card>
              <CardHeader title="Result" />
              <CardBody className="space-y-3">
                {resultSummary && <p className="whitespace-pre-wrap break-words text-sm">{resultSummary}</p>}
                {result && (
                  <details>
                    <summary className="min-h-8 cursor-pointer text-xs font-medium text-accent">Show full result</summary>
                    <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface-2 p-3 text-xs">{JSON.stringify(result, null, 2).slice(0, 20000)}</pre>
                  </details>
                )}
              </CardBody>
            </Card>
          )}

          {d.artifacts.length > 0 && (
            <Card>
              <CardHeader title="Files" />
              <ul className="divide-y divide-border" data-testid="task-files">
                {d.artifacts.map((a) => (
                  <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm sm:px-5">
                    <span className="break-words">
                      {a.name} <span className="text-xs text-muted">{sizeLabel(a.bytes)}</span>
                    </span>
                    <a href={`/api/artifacts/${a.id}?download=1`} className="inline-flex min-h-10 items-center text-accent underline-offset-2 hover:underline">
                      Download
                    </a>
                  </li>
                ))}
              </ul>
            </Card>
          )}

          {d.hermesAsks.length > 0 && (
            <Card>
              <CardHeader title="Questions Muse asked Hermes" />
              <ul className="divide-y divide-border" data-testid="task-hermes-asks">
                {d.hermesAsks.map((a) => (
                  <li key={a.ticket} className="space-y-1 px-4 py-3 text-sm sm:px-5">
                    <p className="text-xs text-muted">
                      {a.ticket} · {a.status}
                      {a.continuedAt ? " · Muse continued after this answer" : ""}
                    </p>
                    <p className="whitespace-pre-wrap break-words">Q: {a.question}</p>
                    {a.answer && <p className="whitespace-pre-wrap break-words">A: {a.answer}</p>}
                    {a.error && <p className="break-words text-danger">{a.error}</p>}
                  </li>
                ))}
              </ul>
            </Card>
          )}

          <Card>
            <CardHeader title="What happened" />
            <ol className="divide-y divide-border" data-testid="task-events">
              {d.events.map((e) => {
                const detail = e.detail && typeof e.detail === "object" ? (e.detail as Record<string, unknown>) : {};
                const note = text(detail.message) || text(detail.reason);
                return (
                  <li key={e.id} className="px-4 py-2 text-sm sm:px-5">
                    <span className="font-medium">{eventLabel(e.kind)}</span>
                    <span className="ml-2 text-xs text-muted">{timeAgo(e.at)}</span>
                    {note && <span className="block break-words text-xs text-muted">{note}</span>}
                  </li>
                );
              })}
              {d.events.length === 0 && <li className="px-4 py-4 text-sm text-muted">Nothing yet.</li>}
            </ol>
          </Card>
        </div>

        <div className="space-y-6">
          {actions.cancel && (
            <form action={cancelTaskAction.bind(null, d.task.code as string)}>
              <SubmitButton variant="danger" className="min-h-12 w-full" pendingLabel="Cancelling…">
                Cancel task
              </SubmitButton>
            </form>
          )}
          <Card>
            <CardHeader title="Thread" description="What Muse and VEN have settled so far." />
            <CardBody className="space-y-3">
              {d.thread.summary ? <p className="whitespace-pre-wrap break-words text-sm">{d.thread.summary}</p> : <p className="text-sm text-muted">No summary yet.</p>}
              <List title="Decisions" items={strings(d.thread.decisions)} />
              <List title="Open questions" items={strings(d.thread.openQuestions)} />
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Skills used" />
            <CardBody className="space-y-1 text-sm">
              {d.skillsUsed.length === 0 && d.skillCalls.length === 0 && <p className="text-muted">None recorded.</p>}
              {d.skillsUsed.map((s, i) => (
                <p key={`u${i}`} className="break-words">
                  {typeof s === "string" ? s : text((s as Record<string, unknown>)?.id) || JSON.stringify(s).slice(0, 200)}
                </p>
              ))}
              {d.skillCalls.map((c, i) => (
                <p key={`c${i}`} className="break-words text-xs text-muted">
                  {c.tool}
                  {c.skillId ? ` ${c.skillId}${c.version ? `@${c.version}` : ""}` : ""}
                </p>
              ))}
            </CardBody>
          </Card>
          <Card>
            <CardHeader title="Workspace snapshots" description="The working folder saved when an attempt ended." />
            <ul className="divide-y divide-border" data-testid="task-workspaces">
              {d.workspaces.map((w) => (
                <li key={w.artifactId} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs sm:px-5">
                  <span>
                    Attempt {w.attempt}, {w.stage}: {w.files} file{w.files === 1 ? "" : "s"}, {sizeLabel(w.bytes)}
                  </span>
                  <a href={`/api/artifacts/${w.artifactId}?download=1`} className="inline-flex min-h-10 items-center text-accent underline-offset-2 hover:underline">
                    Download
                  </a>
                </li>
              ))}
              {d.workspaces.length === 0 && <li className="px-4 py-3 text-sm text-muted">No snapshot yet.</li>}
            </ul>
          </Card>
        </div>
      </div>
    </>
  );
}
