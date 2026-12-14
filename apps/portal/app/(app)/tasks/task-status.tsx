import { Badge } from "@/components/ui.tsx";

const STATUS: Record<string, { tone: "neutral" | "ok" | "warn" | "danger" | "info"; label: string }> = {
  queued: { tone: "neutral", label: "Waiting for a worker" },
  claimed: { tone: "info", label: "Picked up" },
  working: { tone: "info", label: "Working" },
  verifying: { tone: "info", label: "Checking" },
  needs_input: { tone: "warn", label: "Needs your answer" },
  blocked: { tone: "warn", label: "Blocked" },
  done: { tone: "ok", label: "Done" },
  failed: { tone: "danger", label: "Failed" },
  timed_out: { tone: "danger", label: "Timed out" },
  cancel_requested: { tone: "warn", label: "Cancelling" },
  cancelled: { tone: "neutral", label: "Cancelled" },
  superseded: { tone: "neutral", label: "Replaced" },
};

export function TaskStatusBadge({ status }: { status: string }) {
  const s = STATUS[status] ?? { tone: "neutral" as const, label: status };
  return (
    <Badge tone={s.tone} dot>
      {s.label}
    </Badge>
  );
}
