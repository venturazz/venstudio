import { Badge } from "@/components/ui.tsx";
import { ConfirmButton, CopyButton } from "@/components/client.tsx";
import { timeAgo } from "@/components/ui.tsx";
import type { ConnectorKeyRow } from "@/lib/server/muse-connector.ts";
import { connectorChecklist, type ChecklistInput } from "@/lib/studio/connector-checklist.ts";
import { CONNECTOR_PATHS } from "@/lib/studio/muse-connector.ts";
import { ConnectorKeyForm } from "./connector-key-form.tsx";
import { revokeConnectorKeyAction } from "./actions.ts";

/**
 * "Muse connector" for one worker (docs/muse-connector.md): its status, the exact values to type into Muse's custom
 * connector form, the keys with a revoke button, and a plain checklist with one next action. Owner only.
 */
export function ConnectorSection({
  workerId,
  workerName,
  portalUrl,
  keys,
  check,
}: {
  workerId: string;
  workerName: string;
  portalUrl: string;
  keys: ConnectorKeyRow[];
  check: Omit<ChecklistInput, "liveKeys" | "now">;
}) {
  const live = keys.filter((k) => !k.revokedAt);
  const list = connectorChecklist({ ...check, liveKeys: live, now: new Date() });
  const host = new URL(portalUrl).host;
  const rows: Array<[string, string]> = [
    ["Server address (base URL)", portalUrl],
    ["Host", host],
    ["Authentication", "API key"],
    ["Where the key goes", "Authorization: Bearer"],
    ["Test endpoint", `GET ${portalUrl}${CONNECTOR_PATHS.me}`],
    ["MCP URL", `${portalUrl}${CONNECTOR_PATHS.mcp}`],
    ["OpenAPI URL (needs the same key)", `${portalUrl}${CONNECTOR_PATHS.openapi}`],
  ];
  return (
    <details className="text-sm" data-testid={`connector-${workerId}`}>
      <summary className="cursor-pointer">
        Muse connector · <span data-testid={`connector-status-${workerId}`}>{list.statusLabel}</span>
      </summary>
      <div className="mt-2 space-y-3 text-xs">
        <p className="font-medium" data-testid={`connector-next-${workerId}`}>
          Next: {list.nextAction}
        </p>
        <ul className="space-y-0.5">
          {list.items.map((it) => (
            <li key={it.label} className={it.done ? undefined : "text-warn"}>
              {it.done ? "Done" : "To do"}: {it.label}
            </li>
          ))}
        </ul>
        <p className="text-muted">
          One key belongs to one worker. Never use this key for another worker. Muse does not check a key when you save
          it, so the first whoami call is the proof.
        </p>
        <dl className="space-y-1.5">
          {rows.map(([label, value]) => (
            <div key={label} className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <dt className="w-52 shrink-0 text-muted">{label}</dt>
              <dd className="min-w-0 break-all font-mono">{value}</dd>
              {label !== "Authentication" && label !== "Where the key goes" && label !== "Host" && <CopyButton value={value.replace(/^GET /, "")} label="Copy" />}
            </div>
          ))}
        </dl>
        {keys.length > 0 && (
          <ul className="space-y-1.5">
            {keys.map((k) => (
              <li key={k.id} className="flex flex-wrap items-center gap-2" data-testid={`connector-key-${k.id}`}>
                <span className="font-mono">{k.prefix}…</span>
                <span>{k.label}</span>
                {k.revokedAt ? <Badge tone="danger">revoked</Badge> : k.lastUsedAt ? <Badge tone="ok">used {timeAgo(k.lastUsedAt)}</Badge> : <Badge tone="neutral">never used</Badge>}
                {!k.revokedAt && (
                  <form action={revokeConnectorKeyAction.bind(null, k.id)}>
                    <ConfirmButton variant="danger" message={`Revoke the key ${k.prefix}…? Muse can no longer use it, now.`}>
                      Revoke
                    </ConfirmButton>
                  </form>
                )}
              </li>
            ))}
          </ul>
        )}
        {check.workerStatus !== "revoked" && <ConnectorKeyForm workerId={workerId} workerName={workerName} />}
      </div>
    </details>
  );
}
