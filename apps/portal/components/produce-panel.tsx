import { Card, CardBody, CardHeader } from "@/components/ui.tsx";
import { readProduce } from "@/lib/studio/produce.ts";
import { readVariety } from "@/lib/studio/variety.ts";

/**
 * What Muse decided before it built the video: the concepts it weighed, the one it chose, where it went against the
 * skills, what it criticised after looking, and how close the video is to the channel's last ones. Plain text only
 * (everything here is the agent's own words, rendered as text). Nothing renders for a run without a produce answer.
 */
export function ProducePanel({ output }: { output: Record<string, unknown> }) {
  const p = readProduce(output);
  if (!p) return null;
  const v = readVariety(output);
  const legacy = p.concepts.length === 0 && p.deviations.length === 0 && p.critique.length === 0;
  return (
    <Card>
      <CardHeader title="How Muse decided" description="Concepts, choice, deviations from skills, critique and how it compares with the last videos." />
      <div data-testid="produce-protocol">
      <CardBody className="space-y-3 text-sm">
        {legacy ? (
          <p className="text-muted">This video was made before the creative protocol, so it has no concepts or critique.</p>
        ) : (
          <>
            <section data-testid="produce-concepts">
              <h3 className="font-medium">Concepts ({p.concepts.length})</h3>
              <ul className="mt-1 space-y-1">
                {p.concepts.map((c, i) => (
                  <li key={i} className="break-words">
                    <span className={c.title === p.chosen.concept ? "font-medium" : ""}>
                      {c.title === p.chosen.concept ? "Chosen: " : ""}
                      {c.title}
                    </span>
                    : {c.angle} <span className="text-muted">{c.reason}</span>
                    {c.borrows.length > 0 && <span className="block text-xs text-muted">Borrows: {c.borrows.map((b) => `${b.skill} (${b.what})`).join("; ")}</span>}
                  </li>
                ))}
              </ul>
            </section>
            <p className="break-words" data-testid="produce-chosen">
              <span className="font-medium">Why this one:</span> {p.chosen.why}
            </p>
            <section data-testid="produce-deviations">
              <h3 className="font-medium">Deviations from skills ({p.deviations.length})</h3>
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {p.deviations.map((d, i) => (
                  <li key={i} className="break-words">
                    {d.skill}: {d.what} <span className="text-muted">{d.why}</span>
                  </li>
                ))}
              </ul>
            </section>
            <section data-testid="produce-critique">
              <h3 className="font-medium">Critique after looking ({p.critique.length})</h3>
              <ul className="mt-1 list-disc space-y-1 pl-5">
                {p.critique.map((c, i) => (
                  <li key={i} className="break-words">
                    {c.weakness} <span className="text-muted">Changed: {c.change}</span>
                  </li>
                ))}
              </ul>
            </section>
          </>
        )}
        {v && (
          <p className="break-words" data-testid="produce-variety" data-level={v.level}>
            <span className="font-medium">Variety:</span> {v.summary}
            {v.closest && (
              <span className="block text-xs text-muted">
                Palette {v.closest.parts.palette}, structure {v.closest.parts.structure}, words {v.closest.parts.text}, skills {v.closest.parts.skills}
              </span>
            )}
          </p>
        )}
      </CardBody>
      </div>
    </Card>
  );
}
