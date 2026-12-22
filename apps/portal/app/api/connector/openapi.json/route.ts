import { authenticateConnector } from "@/lib/server/muse-connector.ts";
import { portalUrl } from "@/lib/server/install-files.ts";
import { connectorOpenApi } from "@/lib/studio/muse-connector.ts";

/**
 * The OpenAPI document of the connector, generated from the tool registry (lib/studio/muse-connector.ts). It is
 * reachable only with the same worker key as the tools (Authorization: Bearer vsw_...), because Muse sends the key on
 * every request to the host, including this one.
 */
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const auth = await authenticateConnector(request);
  if (!auth.ok) return auth.response;
  return Response.json(connectorOpenApi(portalUrl()), { headers: { "cache-control": "no-store" } });
}
