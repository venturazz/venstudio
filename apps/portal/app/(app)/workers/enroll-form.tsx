"use client";

import { useActionState } from "react";
import { Alert, Field, Input, Select } from "@/components/ui.tsx";
import { CopyButton, SubmitButton } from "@/components/client.tsx";
import { createEnrollment } from "./actions.ts";

export function EnrollForm({ channels }: { channels: Array<{ id: string; name: string }> }) {
  const [state, action] = useActionState(createEnrollment, undefined);

  if (state?.code) {
    return (
      <div className="space-y-4">
        <Alert tone="ok">
          Code created. It works once, for one worker, and expires at {new Date(state.expiresAt!).toLocaleTimeString()}.
          It is not written into the message or the command below: a code in a prompt ends up in chat logs and shell
          history.
        </Alert>
        <div
          data-testid="enrollment-code"
          className="rounded-lg border border-border bg-surface-2 p-3 text-center font-mono text-lg tracking-wider"
        >
          {state.code}
        </div>
        <div className="flex justify-center">
          <CopyButton value={state.code!} label="Copy code" />
        </div>
        <div className="rounded-lg border border-border p-3 text-xs text-muted">
          <p className="font-medium text-fg">Give it to the installer without typing it into a chat</p>
          <p className="mt-1">
            In a terminal on that machine: <code className="font-mono">bash install.sh --code-stdin …</code> and paste it
            at the hidden prompt. Or write it to a file the install reads and deletes:
          </p>
          <p className="mt-1 font-mono">install -m 600 /dev/null ~/.venstudio-code</p>
          <p className="mt-1">
            open that file, paste the code, save — then add{" "}
            <code className="font-mono">--code-file ~/.venstudio-code</code> to the install command. Either way the code
            is spent once and the installer removes the file.
          </p>
        </div>
        <div className="space-y-2">
          <p className="text-sm font-medium">For a Muse account</p>
          <p className="text-xs text-muted">
            Open the Muse account (browser profile, app or WhatsApp) and send this message as your own. It lists every
            command, so Muse can check them before running anything. Approve the network access Muse asks for. It tells
            Muse to use ~/.venstudio-code, so save the code there first.
          </p>
          <pre className="whitespace-pre-wrap break-words rounded-lg border border-border bg-surface-2 p-3 text-xs">{state.prompt}</pre>
          <CopyButton value={state.prompt!} label="Copy message" />
        </div>
        <div className="space-y-2">
          <p className="text-sm font-medium">For a VPS or your own PC</p>
          <pre className="whitespace-pre-wrap break-all rounded-lg border border-border bg-surface-2 p-3 text-xs">{state.command}</pre>
          <CopyButton value={state.command!} label="Copy command" />
          {state.installSha256 && (
            <p className="break-all text-xs text-muted">
              install.sh sha256: <code className="font-mono">{state.installSha256}</code>
            </p>
          )}
        </div>
        <a href="/workers" className="block text-center text-sm text-accent">
          Done
        </a>
      </div>
    );
  }

  return (
    <form action={action} className="space-y-4">
      {state?.error && <Alert tone="danger">{state.error}</Alert>}
      <Field label="Worker name" htmlFor="label">
        <Input id="label" name="label" placeholder="Muse 01" required maxLength={80} />
      </Field>
      <Field label="Runs on" htmlFor="host">
        <Select id="host" name="host" defaultValue="muse">
          <option value="muse">Muse VM (hourly wake)</option>
          <option value="vps">VPS / GPU server</option>
          <option value="local">My own computer</option>
        </Select>
      </Field>
      <label className="flex items-start gap-2 rounded-lg border border-border p-3 text-sm">
        <input type="checkbox" name="fullAgent" className="mt-0.5" />
        <span>Full Agent (Muse only) · Enable agent tasks, signed skills and renderer.
          Confirm the authorized venstudio-inbox hook on this VM before installation. Leave off for a standard renderer.</span>
      </label>
      <Field label="Home channel" htmlFor="channelId" hint="Optional. The channel this worker serves first.">
        <Select id="channelId" name="channelId" defaultValue="">
          <option value="">None</option>
          {channels.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </Select>
      </Field>
      <label className="flex items-start gap-2 rounded-lg border border-border bg-surface-2 p-3 text-sm">
        <input type="checkbox" name="withRemotion" defaultChecked className="mt-0.5 size-4 accent-[var(--vs-accent)]" />
        <span>
          <span className="font-medium">Install the Remotion renderer</span>
          <span className="block text-xs text-muted">
            The 3D and html looks (voxel-build, blocky-story, explainer-flat-vector) and every lab trial. About 400 MB.
            Without it the worker only takes the ffmpeg stills jobs.
          </span>
        </span>
      </label>
      <SubmitButton variant="primary" className="w-full" pendingLabel="Creating…">
        Create enrollment code
      </SubmitButton>
    </form>
  );
}
