import {join} from "node:path";
import {withWorker} from "@/lib/server/worker-api.ts";
import {privateSigningKey} from "@/lib/server/update-key.ts";
import {env} from "@/lib/server/env.ts";
import {assetResponse} from "@/lib/large-assets.ts";
export const dynamic="force-dynamic";
export function GET(req:Request){
  return withWorker(req,async worker=>worker.status!=="active" ? new Response(null,{status:403}) :
    assetResponse(join(env().ARTIFACT_DIR,"large-assets"),worker.id,new URL(req.url),privateSigningKey));
}
