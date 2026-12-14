import Link from "next/link";
import { randomUUID } from "node:crypto";
import { ListChecks } from "lucide-react";
import { requireUser, hasRole } from "@/lib/server/auth.ts";
import { listRuns } from "@/lib/server/runs.ts";
import { ownerListTasks } from "@/lib/server/muse-task-owner.ts";
import { Alert, Card, CardHeader, CardBody, EmptyState, PageHeader, cn, timeAgo } from "@/components/ui.tsx";
import { AutoRefresh } from "@/components/auto-refresh.tsx";
import { parseTaskFilter, TASK_FILTERS } from "@/lib/studio/muse-tasks-view.ts";
import { formRequestId } from "@/lib/studio/muse-task-detail.ts";
import { AskForm } from "./ask-form.tsx";
import { TaskStatusBadge } from "./task-status.tsx";

export const metadata = { title: "Tasks" };
export const dynamic = "force-dynamic";

const FILTER_LABEL: Record<(typeof TASK_FILTERS)[number], string> = {
  all: "All",
  active: "Active",
  needs_input: "Needs your answer",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

export default async function TasksPage({ searchParams }: { searchParams: Promise<{ status?: string; run?: string }> }) {
  const user = await requireUser();
  const sp = await searchParams;
  const filter = parseTaskFilter(sp.status);
  const canEdit = hasRole(user.role, "editor");
  let list: Awaited<ReturnType<typeof ownerListTasks>> | null = null;
  try {
    list = await ownerListTasks(filter);
  } catch (err) {
    console.error("tasks page: could not load", err);
  }
  const runs = canEdit ? await listRuns(20).catch(() => []) : [];
  const anyActive = list?.rows.some((r) => !["done", "failed", "timed_out", "cancelled", "needs_input"].includes(r.status)) ?? false;

  return (
    <>
      <AutoRefresh active={anyActive} seconds={6} />
      <PageHeader title="Tasks" description="Work Muse does for you and for agents: what was asked, where it stands, and what came back." />
      {list && list.waitingForYou > 0 && (
        <div className="mb-4">
          <Alert tone="warn">
            {list.waitingForYou} task{list.waitingForYou === 1 ? " is" : "s are"} waiting for your answer.
          </Alert>
        </div>
      )}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        <Card>
          <div className="flex gap-1 overflow-x-auto border-b border-border px-2 py-2" data-testid="task-filters">
            {TASK_FILTERS.map((f) => (
              <Link
                key={f}
                href={f === "all" ? "/tasks" : `/tasks?status=${f}`}
                className={cn("whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium", filter === f ? "bg-surface-2 text-fg" : "text-muted hover:text-fg")}
              >
                {FILTER_LABEL[f]}
              </Link>
            ))}
          </div>
          {!list ? (
            <CardBody>
              <Alert tone="danger">Tasks could not be loaded. Try again in a moment.</Alert>
            </CardBody>
          ) : list.rows.length === 0 ? (
            <EmptyState icon={<ListChecks className="size-8" aria-hidden />} title="No tasks here" description={filter === "all" ? "Ask Muse something on the right, or let an agent send a task." : "No task matches this filter."} />
          ) : (
            <ul className="divide-y divide-border" data-testid="task-list">
              {list.rows.map((t) => (
                <li key={t.code} className="space-y-1 px-4 py-3 sm:px-5" data-testid="task-row" data-status={t.status}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Link href={`/tasks/${t.code}`} className="inline-flex min-h-10 items-center break-words font-medium text-accent underline-offset-2 hover:underline">
                      {t.code}: {t.title}
                    </Link>
                    <TaskStatusBadge status={t.status} />
                  </div>
                  <p className="break-words text-xs text-muted">
                    {t.type} · {t.createdBy} · {timeAgo(t.createdAt)}
                    {t.runCode ? ` · run ${t.runCode}` : ""}
                    {t.attempt > 1 ? ` · attempt ${t.attempt}` : ""}
                  </p>
                  {t.message && <p className="break-words text-xs text-muted">{t.message}</p>}
                  {t.quiet && <p className="break-words text-xs text-warn">{t.quiet}</p>}
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card>
          <CardHeader title="Ask Muse" description="Muse works in its own chat and sends the result here." />
          <CardBody>
            {canEdit ? (
              <AskForm requestId={formRequestId(randomUUID())} runs={runs.map((r) => ({ id: r.id, label: `${r.code ? `${r.code} · ` : ""}${r.topic || "Waiting for an idea"}` }))} defaultRun={sp.run} />
            ) : (
              <p className="text-sm text-muted">Viewers can read tasks. Asking Muse needs an editor or owner.</p>
            )}
          </CardBody>
        </Card>
      </div>
    </>
  );
}
