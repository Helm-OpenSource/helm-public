import "server-only";

import { z } from "zod";
import { InvalidBody, readJson } from "@/lib/seat-device/device-routes";
import { readSeatDeviceTrustedProxyHops, resolveSeatDeviceTrustedSource } from "@/lib/seat-device/contract";
import { aiDeviceErrorStatus, aiDeviceNotFound } from "./device-routes";
import { AiDeviceError } from "./pairing";
import {
  bindUnifiedPairing, cancelUnifiedPairing, claimUnifiedPairing, lookupUnifiedPairing, rejectUnifiedPairing, requestUnifiedPairing,
} from "./unified";
import { readUnifiedLoginConfig, unifiedSchemas } from "./unified-contract";

function failure(error: unknown, headers: Headers) {
  const fault = error instanceof AiDeviceError ? error
    : error instanceof InvalidBody ? new AiDeviceError("invalid_input")
    : new AiDeviceError("unavailable", 1);
  if (fault.retryAfter !== undefined) headers.set("Retry-After", String(fault.retryAfter));
  return Response.json({ error: { code: fault.code } }, { status: aiDeviceErrorStatus[fault.code], headers });
}

// Terminal side: no website session; the poll secret is the only handle.
export async function handleUnifiedPairRequest(operation: "pair" | "claim" | "cancel", request: Request) {
  if (!readUnifiedLoginConfig()) return aiDeviceNotFound();
  const headers = new Headers({ "Cache-Control": "no-store" });
  try {
    const raw = await readJson(request);
    if (operation === "pair") {
      const input = unifiedSchemas.pair.safeParse(raw);
      if (!input.success) throw new AiDeviceError("invalid_input");
      const source = resolveSeatDeviceTrustedSource(request.headers.get("x-forwarded-for"), readSeatDeviceTrustedProxyHops());
      return Response.json(await requestUnifiedPairing({ ...input.data, source }), { headers });
    }
    if (operation === "cancel") {
      const input = unifiedSchemas.cancel.safeParse(raw);
      if (!input.success) throw new AiDeviceError("invalid_input");
      return Response.json(await cancelUnifiedPairing(input.data.pollSecret), { headers });
    }
    const input = unifiedSchemas.claim.safeParse(raw);
    if (!input.success) throw new AiDeviceError("invalid_input");
    return Response.json(await claimUnifiedPairing(input.data), { headers });
  } catch (error) {
    return failure(error, headers);
  }
}

const ref = z.string().min(3).max(191);
const fields = { workspaceId: ref, userCode: z.string().min(1).max(32) };
const websiteBody = z.discriminatedUnion("action", [
  // viaLink: the code came from the address the page was opened with.
  z.object({ action: z.literal("lookup"), ...fields, viaLink: z.boolean().optional() }).strict(),
  z.object({
    action: z.literal("bind"), ...fields, pairingId: ref,
    // Any short text: a wrong or malformed entry answers like an unknown code, and counts.
    matchCode: z.string().max(8),
    sharedConnectionId: ref.optional(), businessConnectionId: ref.optional(),
    password: z.string().min(1).max(256).optional(),
  }).strict(),
  z.object({ action: z.literal("reject"), ...fields, pairingId: ref }).strict(),
]);

type WebsiteSession = () => Promise<{ authSessionId: string; userId: string } | null>;

// Website side: same origin, cookie session; identity and workspace never come
// from the form alone (the session must be active in the named workspace).
export async function handleUnifiedWebsiteRequest(request: Request, session: WebsiteSession) {
  const config = readUnifiedLoginConfig();
  if (!config) return aiDeviceNotFound();
  const headers = new Headers({ "Cache-Control": "no-store" });
  try {
    if (request.headers.get("origin") !== config.issuer || request.headers.get("sec-fetch-site") !== "same-origin") {
      throw new AiDeviceError("forbidden");
    }
    const actor = await session();
    if (!actor) throw new AiDeviceError("reauthentication_required");
    const body = websiteBody.safeParse(await readJson(request));
    if (!body.success) throw new AiDeviceError("invalid_input");
    const source = resolveSeatDeviceTrustedSource(request.headers.get("x-forwarded-for"), readSeatDeviceTrustedProxyHops());
    const input = { ...actor, ...body.data, source };
    const result = input.action === "bind" ? await bindUnifiedPairing(input)
      : input.action === "reject" ? await rejectUnifiedPairing(input) : await lookupUnifiedPairing(input);
    return Response.json(result, { headers });
  } catch (error) {
    return failure(error, headers);
  }
}
