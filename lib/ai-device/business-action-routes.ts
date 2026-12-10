import "server-only";

import { InvalidBody, readJson } from "@/lib/seat-device/device-routes";
import { readSeatDeviceTrustedProxyHops, resolveSeatDeviceTrustedSource } from "@/lib/seat-device/contract";
import { businessActionDeviceSchemas, readBusinessActionConfig } from "./business-action-contract";
import { claimBusinessActionDevice, requestBusinessActionPairing } from "./business-action-device";
import { aiDeviceErrorStatus, aiDeviceNotFound } from "./device-routes";
import { AiDeviceError, cancelAiDevicePairing } from "./pairing";

export async function handleBusinessActionDeviceRequest(operation: "pair" | "cancel" | "claim", request: Request) {
  if (!readBusinessActionConfig()) return aiDeviceNotFound();
  const headers = new Headers({ "Cache-Control": "no-store" });
  try {
    const raw = await readJson(request);
    if (operation === "pair") {
      const input = businessActionDeviceSchemas.pair.safeParse(raw);
      if (!input.success) throw new AiDeviceError("invalid_input");
      const source = resolveSeatDeviceTrustedSource(request.headers.get("x-forwarded-for"), readSeatDeviceTrustedProxyHops());
      return Response.json(await requestBusinessActionPairing({ deviceLabel: input.data.deviceLabel, source }), { headers });
    }
    const input = businessActionDeviceSchemas[operation].safeParse(raw);
    if (!input.success) throw new AiDeviceError("invalid_input");
    // Cancel is by poll digest and family-neutral; the schema admits only this family's poll secret.
    const result = operation === "claim" ? await claimBusinessActionDevice(input.data.pollSecret) : await cancelAiDevicePairing(input.data.pollSecret);
    return Response.json(result, { headers });
  } catch (error) {
    const fault = error instanceof AiDeviceError ? error
      : error instanceof InvalidBody ? new AiDeviceError("invalid_input")
      : new AiDeviceError("unavailable", 1);
    if (fault.retryAfter !== undefined) headers.set("Retry-After", String(fault.retryAfter));
    return Response.json({ error: { code: fault.code } }, { status: aiDeviceErrorStatus[fault.code], headers });
  }
}
