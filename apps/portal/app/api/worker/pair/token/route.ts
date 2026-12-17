import { z } from "zod";
import type { DevicePairTokenResponse } from "@venstudio/protocol";
import { claimDeviceToken } from "@/lib/server/device-pairing.ts";
import { ipFromHeaders } from "@/lib/server/request.ts";
import { sanitizeCapabilities } from "@/lib/server/workers.ts";
import { jsonError, parseJson } from "@/lib/server/worker-api.ts";

export const dynamic = "force-dynamic";

const schema = z.object({
  deviceCode: z.string().min(20).max(200),
  // The machine's own capabilities, so the worker is created complete rather than only after its first claim.
  capabilities: z.array(z.string().max(80)).max(100).optional(),
});

/**
 * The waiting half of a device approval. Answers with where the request stands; the token comes exactly once, on the
 * first poll after the owner approves, and claiming it is one transaction.
 */
export async function POST(req: Request) {
  try {
    const input = await parseJson(req, schema);
    if (input instanceof Response) return input;
    const result = await claimDeviceToken({
      deviceCode: input.deviceCode,
      ip: ipFromHeaders(req.headers),
      capabilities: sanitizeCapabilities(input.capabilities ?? []),
    });
    return Response.json(result satisfies DevicePairTokenResponse, { headers: { "cache-control": "no-store" } });
  } catch (err) {
    console.error("pair/token error", err);
    return jsonError(500, "Internal error");
  }
}