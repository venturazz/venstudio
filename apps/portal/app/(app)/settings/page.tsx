import { requireUser } from "@/lib/server/auth.ts";
import { db } from "@/lib/server/db.ts";
import { Suspense } from "react";
import { GatewayPanel, GatewayPanelFallback } from "@/components/gateway-panel.tsx";
import { CapabilitiesPanel } from "@/components/capabilities-panel.tsx";
import { VoicePanel } from "@/components/voice-panel.tsx";
import { RouterImageNote } from "@/components/router-image-note.tsx";
import { ProviderTerms } from "@/components/provider-terms.tsx";
import { HermesPanel, HermesPanelFallback } from "@/components/hermes-panel.tsx";
import { hasRole } from "@/lib/server/auth.ts";
import { serverHealth } from "@/lib/server/diagnostics.ts";
import { Alert, Badge, Card, CardBody, CardHeader, PageHeader, timeAgo } from "@/components/ui.tsx";
import { ConfirmButton, SubmitButton } from "@/components/client.tsx";
import { listAgentKeys } from "@/lib/server/agent-keys.ts";
import { AddUserForm, AgentKeyForm, PasswordForm, TotpDisable, TotpSetup } from "./forms.tsx";
import { removeUser, revokeAgentKeyAction, setAgentKeyPublishSkillsAction, signOutOtherSessions } from "./actions.ts";
import { TestImageForm, TestRouterImageForm } from "./media-forms.tsx";

export const metadata = { title: "Settings" };

export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ welcome?: string }> }) {
  const user = await requireUser();
  const { welcome } = await searchParams;
  const sql = db();
  const isOwner = user.role === "owner";
  const [sessions, users, agentKeys] = await Promise.all([
    sql`SELECT id, ip, user_agent, created_at, last_seen_at FROM sessions
        WHERE user_id = ${user.id} AND expires_at > now() AND mfa_pending = false ORDER BY last_seen_at DESC`,
    sql`SELECT id, name, email, role, totp_enabled, created_at FROM users WHERE ${isOwner}::boolean ORDER BY created_at`,
    isOwner ? listAgentKeys() : Promise.resolve([]),
  ]);

  return (
    <>
      <PageHeader title="Settings" />
      {welcome && (
        <div className="mb-6">
          <Alert tone="ok">Owner account created. Next: turn on two-factor below, then remove SETUP_TOKEN from the server.</Alert>
        </div>
      )}
      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader title="Two-factor sign-in" />
          <CardBody>{user.totpEnabled ? <TotpDisable /> : <TotpSetup />}</CardBody>
        </Card>

        <Card>
          <CardHeader title="Password" />
          <CardBody>
            <PasswordForm />
          </CardBody>
        </Card>

        <Card>
          <CardHeader
            title="Signed-in devices"
            actions={
              sessions.length > 1 && (
                <form action={signOutOtherSessions}>
                  <SubmitButton className="min-h-8 text-xs">Sign out others</SubmitButton>
                </form>
              )
            }
          />
          <ul className="divide-y divide-border">
            {sessions.map((s) => (
              <li key={s.id} className="px-4 py-2.5 text-sm sm:px-5">
                <p className="truncate">
                  {s.user_agent || "Unknown device"}{" "}
                  {s.id === user.sessionId && <Badge tone="accent">This device</Badge>}
                </p>
                <p className="text-xs text-muted">
                  {s.ip} · active {timeAgo(s.last_seen_at)} · signed in {timeAgo(s.created_at)}
                </p>
              </li>
            ))}
          </ul>
        </Card>

        <Card>
          <CardHeader
            title="Brain (Hermes)"
            description="Runs your skills and workflows: research, scripts, storyboards, image workflows."
          />
          <CardBody>
            <Suspense fallback={<HermesPanelFallback />}>
              <HermesPanel detailed canRecheck={hasRole(user.role, "editor")} />
            </Suspense>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="AI gateway (9router)" description="Direct model calls: voice and quick formatting tasks." />
          <CardBody>
            <Suspense fallback={<GatewayPanelFallback />}>
              <GatewayPanel showModels canRecheck={hasRole(user.role, "editor")} />
            </Suspense>
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Voice" description="Narration. The studio finds a Kokoro voice through 9router and Hermes by itself. English first." />
          <CardBody>
            <Suspense fallback={<p className="text-sm text-muted">Checking…</p>}>
              <VoicePanel canTest={hasRole(user.role, "editor")} />
            </Suspense>
          </CardBody>
        </Card>

        {hasRole(user.role, "editor") && (
          <Card>
            <CardHeader
              title="Image providers (Hermes)"
              description="Hermes makes each shot image with its image_gen chain and picks the provider itself. A 9router image model is the next fallback, only once a real call proved it."
            />
            <CardBody className="space-y-4">
              <Suspense fallback={null}>
                <RouterImageNote />
              </Suspense>
              <TestImageForm />
              <TestRouterImageForm />
            </CardBody>
          </Card>
        )}

        <Card className="lg:col-span-2">
          <CardHeader
            title="Studio capabilities"
            description="What Hermes and 9router can do for each production stage, found by asking them. Nothing to configure here."
          />
          <Suspense fallback={<p className="px-4 py-3 text-sm text-muted sm:px-5">Loading…</p>}>
            <CapabilitiesPanel canScan={hasRole(user.role, "editor")} />
          </Suspense>
        </Card>

        {isOwner && (
          <Card className="lg:col-span-2">
            <CardHeader
              title="Asset providers"
              description="Confirm each provider's commercial-use terms after reading them. Until you do, anything made by that provider cannot publish."
            />
            <Suspense fallback={<p className="px-4 py-3 text-sm text-muted sm:px-5">Loading…</p>}>
              <ProviderTerms />
            </Suspense>
          </Card>
        )}

        {isOwner && (
          <Card>
            <CardHeader title="Server health" description="Helps tell a slow server from a slow app. Refresh to measure again." />
            <CardBody>
              <Suspense fallback={<p className="text-sm text-muted">Measuring…</p>}>
                <HealthPanel />
              </Suspense>
            </CardBody>
          </Card>
        )}

        {isOwner && (
          <Card className="lg:col-span-2">
            <CardHeader
              title="Agent keys"
              description="Let an outside agent (an MCP client) use the studio. Read looks, Generate also starts videos, Staff also decides. With no live key, agents are refused."
            />
            <ul className="divide-y divide-border">
              {agentKeys.length === 0 && <li className="px-4 py-2.5 text-sm text-muted sm:px-5">No keys yet.</li>}
              {agentKeys.map((k) => (
                <li key={k.id} className="flex items-center justify-between gap-3 px-4 py-2.5 sm:px-5">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">
                      {k.name} <span className="font-mono text-xs font-normal text-muted">{k.prefix}…</span>{" "}
                      {k.revokedAt && <Badge tone="danger">Revoked</Badge>}
                    </p>
                    <p className="text-xs text-muted">
                      {k.tier} · {k.lastUsedAt ? `used ${timeAgo(k.lastUsedAt)}` : "never used"} · made {timeAgo(k.createdAt)}
                    </p>
                    {!k.revokedAt && (k.tier === "staff" || k.canPublishSkills) && (
                      <p className="text-xs text-muted" data-testid="agent-key-publish-state">
                        May publish skills{k.tier === "staff" && !k.canPublishSkills ? " (staff)" : ""}
                      </p>
                    )}
                  </div>
                  {!k.revokedAt && (
                    <div className="flex shrink-0 items-center gap-1">
                      {k.tier !== "staff" && k.tier !== "read" && (
                        <form action={setAgentKeyPublishSkillsAction.bind(null, k.id, !k.canPublishSkills)} data-testid="agent-key-publish-skills">
                          <SubmitButton variant="ghost" className="min-h-8 text-xs" pendingLabel="Saving…">
                            {k.canPublishSkills ? "Stop skill publishing" : "May publish skills"}
                          </SubmitButton>
                        </form>
                      )}
                      <form action={revokeAgentKeyAction.bind(null, k.id)}>
                        <ConfirmButton variant="ghost" className="min-h-8 text-xs" message={`Revoke ${k.name}? Agents using it stop working.`}>
                          Revoke
                        </ConfirmButton>
                      </form>
                    </div>
                  )}
                </li>
              ))}
            </ul>
            <CardBody className="border-t border-border">
              <AgentKeyForm />
            </CardBody>
          </Card>
        )}

        {isOwner && (
          <Card className="lg:col-span-2">
            <CardHeader title="Team" description="People who can sign in to this portal." />
            <ul className="divide-y divide-border">
              {users.map((u) => (
                <li key={u.id} className="flex items-center justify-between gap-3 px-4 py-2.5 sm:px-5">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">
                      {u.name} <span className="text-xs font-normal text-muted">{u.email}</span>
                    </p>
                    <p className="text-xs text-muted">
                      {u.role} · {u.totp_enabled ? "2FA on" : "2FA off"}
                    </p>
                  </div>
                  {u.role !== "owner" && (
                    <form action={removeUser.bind(null, u.id)}>
                      <ConfirmButton variant="ghost" className="min-h-8 text-xs" message={`Remove ${u.email}?`}>
                        Remove
                      </ConfirmButton>
                    </form>
                  )}
                </li>
              ))}
            </ul>
            <CardBody className="border-t border-border">
              <AddUserForm />
            </CardBody>
          </Card>
        )}
      </div>
    </>
  );
}

async function HealthPanel() {
  const h = await serverHealth();
  const rows: Array<[string, string]> = [
    ["Database round trip", `${h.dbRoundTripMs} ms`],
    ["Simple query", `${h.dbQueryMs} ms`],
    ["CPU load (1 min)", `${h.load1} on ${h.cpus} cores`],
    ["Free RAM", `${h.memFreeGb} of ${h.memTotalGb} GB`],
    ["Portal memory", `${h.processRssMb} MB`],
    ["Video storage free", h.artifactsFreeGb === null ? "unknown" : `${h.artifactsFreeGb} of ${h.artifactsTotalGb} GB`],
    ["Server uptime", `${h.uptimeHours} h`],
    [
      "Private ports on public IP",
      h.exposureChecked === null ? "not checked" : h.exposed.length === 0 ? `closed (${h.exposureChecked})` : `${h.exposed.length} OPEN`,
    ],
  ];
  return (
    <div className="space-y-3 text-sm">
      {h.verdict.map((v) => (
        <Alert key={v.text} tone={v.tone}>
          {v.text}
        </Alert>
      ))}
      <dl className="space-y-1.5">
        {rows.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-3">
            <dt className="text-muted">{k}</dt>
            <dd className="text-right font-medium tabular-nums">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
