"use client";

import { useActionState } from "react";
import { Alert, Field, Textarea } from "@/components/ui.tsx";
import { SubmitButton } from "@/components/client.tsx";
import { replyTaskAction } from "../actions.ts";

/** VEN's answer to a task that waits for input. A new request id per page render; a repeat of the same answer is one answer. */
export function ReplyForm({ code, requestId }: { code: string; requestId: string }) {
  const [state, action] = useActionState(replyTaskAction.bind(null, code), undefined);
  return (
    <form action={action} className="space-y-3" data-testid="task-reply-form">
      {state?.error && <Alert tone="danger">{state.error}</Alert>}
      {state?.ok && <Alert tone="ok">{state.ok}</Alert>}
      <input type="hidden" name="request_id" value={requestId} />
      <Field label="Your answer" htmlFor="message">
        <Textarea id="message" name="message" rows={4} required maxLength={4000} defaultValue={state?.values?.message ?? ""} />
      </Field>
      <SubmitButton variant="primary" pendingLabel="Sending…">
        Send answer
      </SubmitButton>
    </form>
  );
}
