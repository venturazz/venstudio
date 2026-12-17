import { z } from "zod";
import type { DevicePairStartResponse } from "@venstudio/protocol";
import { devicePairingQuotaOk, startDevicePairing } from "@/lib/server/device-pairing.ts";
import { portalUrl } from "@/lib/server/install-files.ts";
import { ipFromHeaders } from "@/lib/server/request.ts";
import { jsonError, parseJson } from "@/lib/server/worker-api.ts";

export const dynamic = "force-dynamic";

const schema = z.object({
  name: z.string().max(80).default(""),
  host: z.enum(["muse", "vps", "local"]).default("muse"),
  version: z.string().max(40),
});

/**
 * Starts a device approval. No token: this is the request a machine makes before it has one.
 *
 * The response is the only time the device code exists in a response body — the machine keeps it and the portal keeps a
 * hash. The user code in the same body is not a secret; it is what the owner approves.
 */
export async function POST(req: Request) {
  try {
    const input = await parseJson(req, schema);
    if (input instanceof Response) return input;
    const ip = ipFromHeaders(req.headers);
    if (!(await devicePairingQuotaOk(ip))) {
      return jsonError(429, "Too many pairing requests from here. Approve or deny the open ones in the portal first.");
    }
    const start = await startDevicePairing({
      name: input.name.trim() || "worker",
      host: input.host,
      version: input.version,
      ip,
      portalUrl: portalUrl(),
    });
    return Response.json(start satisfies DevicePairStartResponse, { headers: { "cache-control": "no-store" } });
  } catch (err) {
    console.error("pair/start error", err);
    return jsonError(500, "Internal error");
  }
}