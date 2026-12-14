"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/server/auth.ts";
import { ownerCancelTask, ownerCreateTask, ownerReplyTask } from "@/lib/server/muse-facade.ts";
import { ToolError } from "@/lib/studio/agent-mcp.ts";
import { createArgsFromForm } from "@/lib/studio/muse-task-detail.ts";
import { fail, str, type FormState } from "@/lib/form.ts";

/** A ToolError's plain text, with the issues or readiness reasons it carries. Anything else is logged and kept short. */
function errorText(err: unknown): string {
  if (err instanceof ToolError) return err.details && err.details.length > 0 ? err.details.join(" ") : err.message;
  console.error("muse task action failed", err);
  return "Something went wrong. Try again.";
}

/**
 * Ask Muse: the owner's task, through the same server function as the muse_create_task tool (validation, school-data
 * guard, idempotency on the hidden request id, readiness check). Owners and editors only. Opens the task on success.
 */
export async function createTaskAction(_prev: FormState, fd: FormData): Promise<FormState> {
  const user = await requireUser("editor");
  const args = createArgsFromForm({
    requestId: str(fd, "request_id", 128),
    type: str(fd, "type", 20),
    objective: str(fd, "objective", 4000),
    runId: str(fd, "run_id", 60),
    constraints: str(fd, "constraints", 10000),
    deliverables: str(fd, "deliverables", 10000),
    acceptance: str(fd, "acceptance", 10000),
    readRun: fd.get("read_run") === "on",
    priority: str(fd, "priority", 10),
  });
  let code = "";
  try {
    const out = await ownerCreateTask(user.id, args);
    code = String(out.code ?? "");
  } catch (err) {
    return fail(fd, errorText(err));
  }
  revalidatePath("/tasks");
  redirect(code ? `/tasks/${code}` : "/tasks");
}

/** VEN's answer to a task that waits for input (the muse_task_reply path). */
export async function replyTaskAction(code: string, _prev: FormState, fd: FormData): Promise<FormState> {
  const user = await requireUser("editor");
  try {
    await ownerReplyTask(user.id, { task_id: code, request_id: str(fd, "request_id", 128), message: str(fd, "message", 4000) });
  } catch (err) {
    return fail(fd, errorText(err));
  }
  revalidatePath(`/tasks/${code}`);
  return { ok: "Answer sent. Muse is continuing." };
}

/** Cancels a task (the muse_task_cancel path). A failure comes back as the form's error. */
export async function cancelTaskAction(code: string, _prev: FormState, _fd: FormData): Promise<FormState> {
  const user = await requireUser("editor");
  try {
    await ownerCancelTask(user.id, { task_id: code, reason: "Cancelled from the portal" });
  } catch (err) {
    return { error: errorText(err) };
  }
  revalidatePath(`/tasks/${code}`);
  revalidatePath("/tasks");
  return { ok: "Cancel requested." };
}
