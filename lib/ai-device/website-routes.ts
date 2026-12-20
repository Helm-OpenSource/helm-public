import "server-only";

import { z } from "zod";
import { isPathInExternalScope } from "@/lib/auth/external-member-scope";
import { InvalidBody, readJson } from "@/lib/seat-device/device-routes";
import { readSeatDeviceTrustedProxyHops, resolveSeatDeviceTrustedSource } from "@/lib/seat-device/contract";
import { bindAiDevicePairing, lookupAiDevicePairing, rejectAiDevicePairing, type BindingInput } from "./binding";
import { readBusinessActionConfig } from "./business-action-contract";
import { BusinessActionConfirmationError, decideBusinessActionConfirmation, decideQcDrawConfirmationForWebsite, type ConfirmationSurface, type QcDrawConfirmationQualification } from "./business-action-confirmation";
import { isBusinessActionConfirmationRef } from "./business-action-confirmation-paths";
import { bindBusinessActionPairing, lookupBusinessActionPairing, rejectBusinessActionPairing } from "./business-action-device";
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

type WebsiteSession = () => Promise<{ authSessionId: string; userId: string } | null>;

// The website step of one credential family; each family has its own switch.
type WebsiteFamily = {
  config: () => { issuer: string } | null;
  lookup: (input: BindingInput) => Promise<unknown>;
  bind: (input: BindingInput & { pairingId: string; password: string }) => Promise<unknown>;
  reject: (input: BindingInput & { pairingId: string }) => Promise<unknown>;
};

const SHARED_READ: WebsiteFamily = {
  config: readAiDeviceConfig, lookup: lookupAiDevicePairing, bind: bindAiDevicePairing, reject: rejectAiDevicePairing,
};
const BUSINESS_ACTION: WebsiteFamily = {
  config: readBusinessActionConfig, lookup: lookupBusinessActionPairing, bind: bindBusinessActionPairing, reject: rejectBusinessActionPairing,
};

export function handleAiDeviceWebsiteRequest(request: Request, session: WebsiteSession) {
  return handleDeviceWebsiteRequest(SHARED_READ, request, session);
}

export function handleBusinessActionWebsiteRequest(request: Request, session: WebsiteSession) {
  return handleDeviceWebsiteRequest(BUSINESS_ACTION, request, session);
}

async function handleDeviceWebsiteRequest(family: WebsiteFamily, request: Request, session: WebsiteSession) {
  const config = family.config();
  if (!config) return aiDeviceNotFound();
  const headers = new Headers({ "Cache-Control": "no-store" });
  try {
    if (!isSameOrigin(request, config.issuer)) {
      throw new AiDeviceError("forbidden");
    }
    const actor = await session();
    if (!actor) throw new AiDeviceError("reauthentication_required");
    const body = bodySchema.safeParse(await readJson(request));
    if (!body.success) throw new AiDeviceError("invalid_input");
    const source = resolveSeatDeviceTrustedSource(request.headers.get("x-forwarded-for"), readSeatDeviceTrustedProxyHops());
    const input = { ...actor, ...body.data, source };
    const result = input.action === "bind" ? await family.bind(input)
      : input.action === "reject" ? await family.reject(input) : await family.lookup(input);
    return Response.json(result, { headers });
  } catch (error) {
    const fault = error instanceof AiDeviceError ? error : error instanceof InvalidBody
      ? new AiDeviceError("invalid_input") : new AiDeviceError("unavailable", 1);
    if (fault.retryAfter !== undefined) headers.set("Retry-After", String(fault.retryAfter));
    return Response.json({ error: { code: fault.code } }, { status: aiDeviceErrorStatus[fault.code], headers });
  }
}

function isSameOrigin(request: Request, issuer: string) {
  return request.headers.get("origin") === issuer && request.headers.get("sec-fetch-site") === "same-origin";
}

const confirmationDecision = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("confirm"), password: z.string().min(1).max(256).optional() }).strict(),
  z.object({ kind: z.literal("reject") }).strict(),
]);
const confirmationStatuses: Partial<Record<BusinessActionConfirmationError["code"], number>> = {
  reauthentication_required: 401, password_invalid: 400, rate_limited: 429,
  confirmation_pending: 409, confirmation_confirmed: 409, confirmation_consumed: 409,
  confirmation_cancelled: 409, confirmation_rejected: 409, confirmation_expired: 410, state_conflict: 409,
};

// All identity, workspace and capability facts come from the cookie and
// the locked ticket. The form can send a decision and, when required, a password.
type WebsiteConfirmationSession = () => Promise<Parameters<typeof decideBusinessActionConfirmation>[0] | null>;
type WebsiteDecision = Parameters<typeof decideBusinessActionConfirmation>[2];

export function handleBusinessActionConfirmationWebsiteRequest(
  request: Request, ref: string, session: WebsiteConfirmationSession, surface?: ConfirmationSurface,
) {
  const path = new URL(request.url).pathname;
  if (surface && !isPathInExternalScope(surface.externalMemberSurface, path)) return aiDeviceNotFound();
  return confirmationWebsiteRequest(request, ref, session, !!surface, (actor, decision) =>
    decideBusinessActionConfirmation(actor, ref, decision, surface));
}

/** Mount on the authorized host. The URL and qualifier are server-selected. */
export function handleQcDrawConfirmationWebsiteRequest(
  request: Request, ref: string, session: WebsiteConfirmationSession, qualify: QcDrawConfirmationQualification,
) {
  const url = new URL(request.url);
  if (process.env.HELM_QC_DRAW_CONFIRMATION_ENABLED !== "true" || request.method !== "POST"
    || url.search || url.pathname !== `/api/settings/operator-device/confirmations/call-quality-draw/${ref}`) return aiDeviceNotFound();
  return confirmationWebsiteRequest(request, ref, session, true, (actor, decision) =>
    decideQcDrawConfirmationForWebsite(actor, ref, decision, qualify), true);
}

async function confirmationWebsiteRequest(
  request: Request, ref: string, session: WebsiteConfirmationSession, rejectAuthorization: boolean,
  decide: (actor: Parameters<typeof decideBusinessActionConfirmation>[0], decision: WebsiteDecision) => Promise<{ state: string }>,
  requireRequestOrigin = false,
) {
  const config = readBusinessActionConfig();
  if (!config || !isBusinessActionConfirmationRef(ref)) return aiDeviceNotFound();
  const headers = new Headers({ "Cache-Control": "no-store" });
  const failure = (code: string, status: number) => Response.json({ error: { code } }, { status, headers });
  const url = new URL(request.url);
  if (!isSameOrigin(request, config.issuer) || (rejectAuthorization && request.headers.has("authorization"))
    || (requireRequestOrigin && (url.protocol !== "https:" || url.origin !== config.issuer))) return failure("forbidden", 403);
  try {
    const actor = await session();
    if (!actor) return failure("reauthentication_required", 401);
    const decision = confirmationDecision.safeParse(await readJson(request));
    if (!decision.success) return failure("invalid_input", 400);
    const { state } = await decide(actor, decision.data);
    return Response.json({ state }, { headers });
  } catch (error) {
    if (error instanceof InvalidBody) return failure("invalid_input", 400);
    if (error instanceof BusinessActionConfirmationError) {
      if (error.code === "not_found") return aiDeviceNotFound();
      const status = confirmationStatuses[error.code];
      if (status) {
        if (status === 429) headers.set("Retry-After", String(error.retryAfter ?? 1));
        return failure(error.code, status);
      }
    }
    headers.set("Retry-After", "1");
    return failure("unavailable", 503);
  }
}
