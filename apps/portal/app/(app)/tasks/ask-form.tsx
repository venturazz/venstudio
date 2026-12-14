"use client";

import { useActionState } from "react";
import { Alert, Field, Input, Select, Textarea } from "@/components/ui.tsx";
import { SubmitButton } from "@/components/client.tsx";
import { createTaskAction } from "./actions.ts";

/** The Ask Muse form. The hidden request id is made once per page load, so a double submit is one task. */
export function AskForm({ requestId, runs, defaultRun }: { requestId: string; runs: Array<{ id: string; label: string }>; defaultRun?: string }) {
  const [state, action] = useActionState(createTaskAction, undefined);
  const v = state?.values ?? {};
  return (
    <form action={action} className="space-y-4" data-testid="ask-muse-form">
      {state?.error && <Alert tone="danger">{state.error}</Alert>}
      <input type="hidden" name="request_id" value={requestId} />
      <Field label="Kind of task" htmlFor="type" hint="Research looks things up. Review checks work. Proposal suggests a plan.">
        <Select id="type" name="type" defaultValue={v.type ?? "general"}>
          <option value="general">General</option>
          <option value="research">Research</option>
          <option value="review">Review</option>
          <option value="proposal">Proposal</option>
        </Select>
      </Field>
      <Field label="What should Muse do?" htmlFor="objective">
        <Textarea id="objective" name="objective" rows={4} required maxLength={4000} defaultValue={v.objective ?? ""} />
      </Field>
      <Field label="About a recent run (optional)" htmlFor="run_id">
        <Select id="run_id" name="run_id" defaultValue={v.run_id ?? defaultRun ?? ""}>
          <option value="">No run</option>
          {runs.map((r) => (
            <option key={r.id} value={r.id}>
              {r.label}
            </option>
          ))}
        </Select>
      </Field>
      <label className="flex items-start gap-3 rounded-lg border border-border p-3 text-sm">
        <input type="checkbox" name="read_run" defaultChecked={v.read_run ? v.read_run === "on" : true} className="mt-0.5 size-4 accent-[var(--vs-accent)]" />
        <span>
          <span className="font-medium">Let Muse read the run</span>
          <span className="block text-xs text-muted">Only works when a run is chosen.</span>
        </span>
      </label>
      <Field label="Limits (optional)" htmlFor="constraints" hint="One per line.">
        <Textarea id="constraints" name="constraints" rows={2} defaultValue={v.constraints ?? ""} />
      </Field>
      <Field label="What you want back (optional)" htmlFor="deliverables" hint="One per line.">
        <Textarea id="deliverables" name="deliverables" rows={2} defaultValue={v.deliverables ?? ""} />
      </Field>
      <Field label="How you will judge it (optional)" htmlFor="acceptance" hint="One per line.">
        <Textarea id="acceptance" name="acceptance" rows={2} defaultValue={v.acceptance ?? ""} />
      </Field>
      <Field label="Priority" htmlFor="priority">
        <Select id="priority" name="priority" defaultValue={v.priority ?? "normal"}>
          <option value="low">Low</option>
          <option value="normal">Normal</option>
          <option value="high">High</option>
        </Select>
      </Field>
      <SubmitButton variant="primary" className="w-full" pendingLabel="Sending…">
        Ask Muse
      </SubmitButton>
    </form>
  );
}
