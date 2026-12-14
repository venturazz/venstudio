"use client";

import { useActionState } from "react";
import { Alert } from "@/components/ui.tsx";
import { SubmitButton } from "@/components/client.tsx";
import { cancelTaskAction } from "../actions.ts";

/** Cancels the task. A refusal shows here instead of leaving the page unchanged. */
export function CancelForm({ code }: { code: string }) {
  const [state, action] = useActionState(cancelTaskAction.bind(null, code), undefined);
  return (
    <form action={action} className="space-y-2">
      {state?.error && <Alert tone="danger">{state.error}</Alert>}
      <SubmitButton variant="danger" className="min-h-12 w-full" pendingLabel="Cancelling…">
        Cancel task
      </SubmitButton>
    </form>
  );
}
