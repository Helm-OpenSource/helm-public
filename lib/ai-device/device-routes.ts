import "server-only";

import { InvalidBody, readJson } from "@/lib/seat-device/device-routes";
import { readSeatDeviceTrustedProxyHops, resolveSeatDeviceTrustedSource } from "@/lib/seat-device/contract";
import { aiDeviceSchemas, readAiDeviceConfig } from "./device-contract";
import { AiDeviceError, cancelAiDevicePairing, requestAiDevicePairing } from "./pairing";
import { claimAiDevice, refreshAiDevice, revokeAiDevice } from "./grants";

export function aiDeviceNotFound() {
  return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
}

export const aiDeviceErrorStatus = {
  disabled: 404, invalid_input: 400, rate_limited: 429, state_conflict: 409, unavailable: 503,
  forbidden: 403, pairing_code_invalid: 400, password_invalid: 400, reauthentication_required: 401, password_required: 403,
} as const;

export async function handleAiDevicePairRequest(operation: "pair" | "cancel" | "claim" | "refresh" | "revoke", request: Request) {
  if (!readAiDeviceConfig() && !(operation === "revoke" && process.env.HELM_MEMBER_MCP_ENABLED === "true")) return aiDeviceNotFound();
  const headers = new Headers({ "Cache-Control": "no-store" });
  try {
    const raw = await readJson(request);
    if (operation === "pair") {
      const input = aiDeviceSchemas.pair.safeParse(raw);
      if (!input.success) throw new AiDeviceError("invalid_input");
      const source = resolveSeatDeviceTrustedSource(request.headers.get("x-forwarded-for"), readSeatDeviceTrustedProxyHops());
      return Response.json(await requestAiDevicePairing({ ...input.data, source }), { headers });
    }
    if (operation === "claim" || operation === "cancel") {
      const input = aiDeviceSchemas[operation].safeParse(raw);
      if (!input.success) throw new AiDeviceError("invalid_input");
      const result = operation === "claim" ? await claimAiDevice(input.data.pollSecret) : await cancelAiDevicePairing(input.data.pollSecret);
      return Response.json(result, { headers });
    }
    const input = aiDeviceSchemas[operation].safeParse(raw);
    if (!input.success) throw new AiDeviceError("invalid_input");
    if (operation === "revoke") {
      await revokeAiDevice(input.data.refreshToken);
      return Response.json({}, { headers });
    }
    const answer = await refreshAiDevice(input.data.refreshToken);
    return answer ? Response.json(answer, { headers }) : Response.json({ error: { code: "unauthenticated" } }, { status: 401, headers });
  } catch (error) {
    const fault = error instanceof AiDeviceError ? error
      : error instanceof InvalidBody ? new AiDeviceError("invalid_input")
      : new AiDeviceError("unavailable", 1);
    if (fault.retryAfter !== undefined) headers.set("Retry-After", String(fault.retryAfter));
    return Response.json({ error: { code: fault.code } }, { status: aiDeviceErrorStatus[fault.code], headers });
  }
}
