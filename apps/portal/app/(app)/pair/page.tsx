import Link from "next/link";
import { KeyRound } from "lucide-react";
import { Alert, Badge, Card, CardBody, CardHeader, EmptyState, Field, Input, PageHeader, timeAgo } from "@/components/ui.tsx";
import { requireUser } from "@/lib/server/auth.ts";
import { devicePairingByUserCode, devicePairingState, openDevicePairings } from "@/lib/server/device-pairing.ts";
import { PairDecision } from "./pair-decision.tsx";

export const dynamic = "force-dynamic";

const STATE_TONE = { pending: "warn", approved: "ok", claimed: "ok", denied: "danger", expired: "neutral" } as const;

/**
 * Approve a worker that asked to pair (`/pair?c=WDJB-MJHT`).
 *
 * This page is the security boundary of device approval: the machine holds a device code that buys nothing until a
 * signed-in owner approves here. The code in the URL is not a secret and not authority — Telegram and WhatsApp fetch
 * links for previews, and a preview fetching this page must not pair anything, so the page only shows a button.
 */
export default async function PairPage({ searchParams }: { searchParams: Promise<{ c?: string }> }) {
  await requireUser();
  const { c } = await searchParams;
  const code = (c ?? "").trim();
  const row = code ? await devicePairingByUserCode(code) : null;
  const state = row ? devicePairingState(row) : null;
  const open = await openDevicePairings();

  return (
    <div className="space-y-6">
      <PageHeader
        title="Pair a worker"
        description="A machine that asked to join this portal. Approving gives it a worker token; nothing happens until you do."
      />

      {code && !row ? (
        <Alert tone="danger">
          No pairing with that code. Codes live 15 minutes and work once — ask the machine to start a new pairing.
        </Alert>
      ) : null}

      {row ? (
        <Card>
          <CardHeader
            title={row.name}
            description={`${row.host} · worker ${row.version || "unknown"} · asked ${timeAgo(row.created_at)} from ${row.ip ?? "an unknown address"}`}
            actions={<Badge tone={STATE_TONE[state ?? "pending"]}>{state}</Badge>}
          />
          <CardBody className="space-y-4">
            <p className="font-mono text-sm text-muted">{row.name === "" ? "" : code.toUpperCase()}</p>
            {state === "pending" ? (
              <PairDecision code={code} name={row.name} />
            ) : state === "approved" ? (
              <Alert tone="ok">
                Approved. The worker collects its token on its next poll, within a few seconds, and then shows up on the
                Workers page.
              </Alert>
            ) : state === "claimed" ? (
              <Alert tone="ok">
                Finished — this machine is enrolled. It is on the Workers page, and this pairing link is spent.
              </Alert>
            ) : state === "denied" ? (
              <Alert tone="warn">Denied. The machine was told to stop and never received a token.</Alert>
            ) : (
              <Alert tone="warn">Expired {timeAgo(row.expires_at)}. Ask the machine for a new pairing.</Alert>
            )}
          </CardBody>
        </Card>
      ) : (
        <Card>
          <CardHeader title="Enter the code" description="Eight characters from the machine, e.g. WDJB-MJHT." />
          <CardBody>
            <form method="get" className="flex flex-wrap items-end gap-3">
              <div className="min-w-56 flex-1">
                <Field label="Pairing code" htmlFor="c">
                  <Input id="c" name="c" placeholder="WDJB-MJHT" autoComplete="off" autoFocus />
                </Field>
              </div>
              <button className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-accent-fg" type="submit">
                Look up
              </button>
            </form>
          </CardBody>
        </Card>
      )}

      <Card>
        <CardHeader
          title="Waiting for a decision"
          description={`${open.length} open · they expire 15 minutes after the machine asked`}
        />
        <CardBody>
          {open.length === 0 ? (
            <EmptyState
              icon={<KeyRound className="size-5" aria-hidden />}
              title="Nothing waiting"
              description="A worker that runs install.sh with --pair prints a code here within seconds."
            />
          ) : (
            <ul className="divide-y divide-border text-sm">
              {open.map((p) => (
                <li key={p.id} className="flex items-center justify-between gap-3 py-2">
                  <div className="min-w-0">
                    <p className="truncate font-medium">{p.name}</p>
                    <p className="truncate text-xs text-muted">
                      {p.host} · {p.ip ?? "unknown address"} · asked {timeAgo(p.created_at)}
                    </p>
                  </div>
                  <Link className="shrink-0 text-accent hover:underline" href={`/pair?c=${encodeURIComponent(p.user_code)}`}>
                    Review
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>
    </div>
  );
}