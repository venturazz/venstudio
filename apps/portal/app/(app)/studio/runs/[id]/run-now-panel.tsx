import Link from "next/link";
import { Badge } from "@/components/ui.tsx";
import type { NowView } from "@/lib/studio/run-now.ts";

const BORDER: Record<NowView["tone"], string> = {
  info: "border-info/40",
  ok: "border-ok/40",
  warn: "border-warn/50",
  danger: "border-danger/50",
  neutral: "border-border",
};

/**
 * The top of a run page: what is happening, who is doing it, the latest note, anything in the way, and the one thing to
 * do next (studio/run-now.ts builds it). Plain server markup, no client state.
 */
export function RunNowPanel({ view, code }: { view: NowView; code: string }) {
  return (
    <section className={`mb-4 space-y-2 rounded-xl border-2 bg-surface p-4 ${BORDER[view.tone]}`} aria-label="What is happening now" data-testid="run-now" data-tone={view.tone}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold" data-testid="run-now-headline">
          {view.headline}
        </h2>
        {code && (
          <span className="text-xs text-muted" data-testid="run-code" title="Say this code when you talk about this video">
            {code}
          </span>
        )}
      </div>
      {view.who && (
        <p className="text-sm" data-testid="run-now-who">
          <span className="text-muted">Working on it: </span>
          {view.who}
        </p>
      )}
      {view.progress && (
        <p className="break-words text-sm" data-testid="run-now-progress">
          <span className="text-muted">Latest: </span>
          {view.progress}
        </p>
      )}
      {view.blockers.length > 0 && (
        <ul className="space-y-1" data-testid="run-now-blockers">
          {view.blockers.map((b) => (
            <li key={b.code} className="flex flex-wrap items-start gap-2 text-sm">
              <Badge tone="warn">Blocker: {b.code}</Badge>
              <span className="min-w-0 break-words">{b.message}</span>
            </li>
          ))}
        </ul>
      )}
      {view.warnings.map((w) => (
        <p key={w} className="break-words text-sm text-warn" data-testid="run-now-warning">
          {w}
        </p>
      ))}
      <p className="border-t border-border pt-2 text-sm" data-testid="run-now-next">
        <span className="font-medium">Next: </span>
        {view.next.href ? (
          <Link href={view.next.href} className="inline-flex min-h-11 items-center text-accent underline underline-offset-2">
            {view.next.text}
          </Link>
        ) : (
          view.next.text
        )}
      </p>
    </section>
  );
}
