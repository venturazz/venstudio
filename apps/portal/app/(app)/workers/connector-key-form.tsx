"use client";

import { useActionState } from "react";
import { Alert, Input } from "@/components/ui.tsx";
import { CopyButton, SubmitButton } from "@/components/client.tsx";
import { createConnectorKey, type ConnectorKeyState } from "./actions.ts";

/**
 * Makes a connector key for one worker and shows the secret ONCE. The secret lives only in this component's state; the
 * server keeps just its hash, so a reload shows nothing. Never put the secret in a URL, a log or a chat.
 */
export function ConnectorKeyForm({ workerId, workerName }: { workerId: string; workerName: string }) {
  const [state, action] = useActionState(createConnectorKey.bind(null, workerId), undefined as ConnectorKeyState);

  if (state?.secret) {
    return (
      <div className="space-y-2" data-testid={`connector-secret-${workerId}`}>
        <Alert tone="warn">
          This key is shown once. Copy it now and paste it only on Muse&apos;s own secure key page. If it ever lands in a chat,
          revoke it here and make a new one.
        </Alert>
        <div className="break-all rounded-lg border border-border bg-surface-2 p-3 font-mono text-xs">{state.secret}</div>
        <CopyButton value={state.secret} label="Copy key" />
      </div>
    );
  }
  return (
    <form action={action} className="flex flex-col gap-2 sm:flex-row sm:items-end">
      <div className="min-w-0 flex-1">
        <label htmlFor={`connector-label-${workerId}`} className="block text-xs font-medium">
          Name for this key
        </label>
        <Input id={`connector-label-${workerId}`} name="label" maxLength={60} defaultValue={`${workerName} connector`} />
      </div>
      <SubmitButton pendingLabel="Creating…" data-testid={`connector-create-${workerId}`}>
        Create connector key
      </SubmitButton>
      {state?.error && <p className="text-xs text-danger">{state.error}</p>}
    </form>
  );
}
