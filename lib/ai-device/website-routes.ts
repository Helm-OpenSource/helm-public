import "server-only";

import { z } from "zod";
import { InvalidBody, readJson } from "@/lib/seat-device/device-routes";
import { readSeatDeviceTrustedProxyHops, resolveSeatDeviceTrustedSource } from "@/lib/seat-device/contract";
import { bindAiDevicePairing, lookupAiDevicePairing, rejectAiDevicePairing } from "./binding";
import { readAiDeviceConfig } from "./device-contract";
import { aiDeviceErrorStatus, aiDeviceNotFound } from "./device-routes";
import { AiDeviceError } from "./pairing";

const ref = z.string().min(3).max(191);
const fields = {
  workspaceId: ref,
  connectionId: ref,
  userCode: z.string().min(1).max(32),
};
const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("lookup"), ...fields }).strict(),
  z.object({ action: z.literal("bind"), ...fields, pairingId: ref, password: z.string().min(1).max(256) }).strict(),
  z.object({ action: z.literal("reject"), ...fields, pairingId: ref }).strict(),
]);

export async function handleAiDeviceWebsiteRequest(
  request: Request,
  session: () => Promise<{ authSessionId: string; userId: string } | null>,
) {
  const config = readAiDeviceConfig();
  if (!config) return aiDeviceNotFound();
  const headers = new Headers({ "Cache-Control": "no-store" });
  try {
    if (request.headers.get("origin") !== config.issuer || request.headers.get("sec-fetch-site") !== "same-origin") {
      throw new AiDeviceError("forbidden");
    }
    const actor = await session();
    if (!actor) throw new AiDeviceError("reauthentication_required");
    const body = bodySchema.safeParse(await readJson(request));
    if (!body.success) throw new AiDeviceError("invalid_input");
    const source = resolveSeatDeviceTrustedSource(request.headers.get("x-forwarded-for"), readSeatDeviceTrustedProxyHops());
    const input = { ...actor, ...body.data, source };
    const result = input.action === "bind" ? await bindAiDevicePairing(input)
      : input.action === "reject" ? await rejectAiDevicePairing(input) : await lookupAiDevicePairing(input);
    return Response.json(result, { headers });
  } catch (error) {
    const fault = error instanceof AiDeviceError ? error : error instanceof InvalidBody
      ? new AiDeviceError("invalid_input") : new AiDeviceError("unavailable", 1);
    if (fault.retryAfter !== undefined) headers.set("Retry-After", String(fault.retryAfter));
    return Response.json({ error: { code: fault.code } }, { status: aiDeviceErrorStatus[fault.code], headers });
  }
}
