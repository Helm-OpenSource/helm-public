import "server-only";

import { InvalidBody, readJson } from "@/lib/seat-device/device-routes";
import { readSeatDeviceTrustedProxyHops, resolveSeatDeviceTrustedSource } from "@/lib/seat-device/contract";
import { businessActionDeviceSchemas, readBusinessActionConfig } from "./business-action-contract";
import {
  claimBusinessActionDevice, refreshBusinessActionDevice, requestBusinessActionPairing, revokeBusinessActionDevice,
} from "./business-action-device";
import { aiDeviceErrorStatus, aiDeviceNotFound } from "./device-routes";
import { AiDeviceError, cancelAiDevicePairing } from "./pairing";

export async function handleBusinessActionDeviceRequest(
  operation: "pair" | "cancel" | "claim" | "refresh" | "revoke", request: Request,
) {
  // A device can always log out while the connection surface exists.
  if (!readBusinessActionConfig() && !(operation === "revoke" && process.env.HELM_MEMBER_MCP_ENABLED === "true")) return aiDeviceNotFound();
  const headers = new Headers({ "Cache-Control": "no-store" });
  try {
    const raw = await readJson(request);
    if (operation === "pair") {
      const input = businessActionDeviceSchemas.pair.safeParse(raw);
      if (!input.success) throw new AiDeviceError("invalid_input");
      const source = resolveSeatDeviceTrustedSource(request.headers.get("x-forwarded-for"), readSeatDeviceTrustedProxyHops());
      return Response.json(await requestBusinessActionPairing({ deviceLabel: input.data.deviceLabel, storageClass: input.data.storageClass, source }), { headers });
    }
    if (operation === "claim" || operation === "cancel") {
      const input = businessActionDeviceSchemas[operation].safeParse(raw);
      if (!input.success) throw new AiDeviceError("invalid_input");
      // Cancel is by poll digest and family-neutral; the schema admits only this family's poll secret.
      const result = operation === "claim" ? await claimBusinessActionDevice(input.data.pollSecret) : await cancelAiDevicePairing(input.data.pollSecret);
      return Response.json(result, { headers });
    }
    const input = businessActionDeviceSchemas[operation].safeParse(raw);
    if (!input.success) throw new AiDeviceError("invalid_input");
    if (operation === "revoke") {
      await revokeBusinessActionDevice(input.data.refreshToken);
      return Response.json({}, { headers });
    }
    const answer = await refreshBusinessActionDevice(input.data.refreshToken);
    return answer ? Response.json(answer, { headers }) : Response.json({ error: { code: "unauthenticated" } }, { status: 401, headers });
  } catch (error) {
    const fault = error instanceof AiDeviceError ? error
      : error instanceof InvalidBody ? new AiDeviceError("invalid_input")
      : new AiDeviceError("unavailable", 1);
    if (fault.retryAfter !== undefined) headers.set("Retry-After", String(fault.retryAfter));
    return Response.json({ error: { code: fault.code } }, { status: aiDeviceErrorStatus[fault.code], headers });
  }
}
