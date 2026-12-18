import { requireUser } from "@/lib/server/auth.ts";
import { Card, CardBody, PageHeader } from "@/components/ui.tsx";
import { listWorkerReadiness } from "@/lib/server/worker-ready.ts";
import { ChannelForm } from "../channel-form.tsx";
import { createChannel } from "../actions.ts";

export const metadata = { title: "New channel" };
export default async function NewChannelPage() {
  await requireUser("editor");
  // Only a ready agent is offered as a channel's home worker; the others are listed with the reason they are not.
  const workers = await listWorkerReadiness();
  return (
    <>
      <PageHeader title="New channel" />
      <Card>
        <CardBody>
          <ChannelForm
            action={createChannel}
            workers={workers.map((w) => ({ id: w.id, name: w.name, state: w.badge.state, reason: w.badge.reasons[0] ?? "" }))}
            submitLabel="Create channel"
          />
        </CardBody>
      </Card>
    </>
  );
}
