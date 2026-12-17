"use client";

import { useActionState } from "react";
import { Alert } from "@/components/ui.tsx";
import { SubmitButton } from "@/components/client.tsx";
import { decidePairing, type PairState } from "./actions.ts";

/**
 * Approve or deny one pairing. The code is in a hidden field because it is what the decision is about — it is not a
 * secret (the machine printed it), and the request travels inside the owner's own session.
 */
export function PairDecision({ code, name }: { code: string; name: string }) {
  const [state, action] = useActionState<PairState, FormData>(decidePairing, undefined);
  if (state?.approved) {
    return (
      <Alert tone="ok">
        Approved {state.approved}. The machine collects its token on its next poll — a few seconds — and then appears on
        the Workers page.
      </Alert>
    );
  }
  if (state?.denied) return <Alert tone="warn">{state.denied}</Alert>;
  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="code" value={code} />
      {state?.error ? <Alert tone="danger">{state.error}</Alert> : null}
      <p className="text-sm text-muted">
        Approving pairs <span className="font-medium text-fg">{name}</span> to this portal with a worker token. Only
        approve a machine you started a pairing on.
      </p>
      <div className="flex gap-2">
        <SubmitButton variant="primary" name="decision" value="approve">
          Approve
        </SubmitButton>
        <SubmitButton name="decision" value="deny">
          Deny
        </SubmitButton>
      </div>
    </form>
  );
}