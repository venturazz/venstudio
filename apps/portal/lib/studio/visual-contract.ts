// The digest is renderDigestOf(render/), not the hash of the pack manifest.
export const CELL = { pack: "blocky-story", version: "0.1.2", sha256: "3c59200116b8a9f7fff526ad95ca66b7efa6f896c5d7156dbf30a3091fb33a11", scene: "cell-v1", cast: 3 } as const;
export function requireVisualPin(value: unknown) {
  if (!value || typeof value !== "object" || Object.entries(CELL).some(([k,v])=> (value as Record<string,unknown>)[k] !== v))
    throw new Error("Unknown visual contract. Restore the pinned scene rather than substituting a different look.");
  return CELL;
}
