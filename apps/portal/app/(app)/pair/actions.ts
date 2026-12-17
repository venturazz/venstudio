"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/server/auth.ts";
import { approveDevicePairing, denyDevicePairing } from "@/lib/server/device-pairing.ts";
import { requestMeta } from "@/lib/server/request.ts";

export type PairState = { error?: string; denied?: string; approved?: string } | undefined;

/**
 * The owner's decision on a pairing. Approving is the whole security boundary of device approval: the machine only ever
 * had a device code, and until this runs it buys nothing. Both branches record who decided, from where, for which name.
 */
export async function decidePairing(_prev: PairState, fd: FormData): Promise<PairState> {
  const user = await requireUser();
  const code = String(fd.get("code") ?? "").trim();
  const decision = String(fd.get("decision") ?? "");
  if (!code) return { error: "No pairing code." };
  const { ip } = await requestMeta();

  if (decision === "deny") {
    const done = await denyDevicePairing({ userCode: code, userId: user.id, ip });
    if (!done) return { error: "That pairing is already finished." };
    revalidatePath("/pair");
    return { denied: "Denied. The machine was told to stop and gets no token." };
  }

  const result = await approveDevicePairing({ userCode: code, userId: user.id, ip });
  if (!result.ok) {
    const why = {
      unknown: "No pairing with that code.",
      expired: "That pairing expired. Ask the machine for a new one.",
      denied: "That pairing was denied.",
      claimed: "That pairing is already finished — the worker collected its token.",
      approved: "That pairing is already approved; the worker is collecting its token.",
    }[result.reason];
    return { error: why };
  }
  revalidatePath("/pair");
  revalidatePath("/workers");
  return { approved: result.row.name };
}