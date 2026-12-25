import "server-only";

import { InvalidBody, readJson } from "@/lib/seat-device/device-routes";
import { readSeatDeviceTrustedProxyHops, resolveSeatDeviceTrustedSource } from "@/lib/seat-device/contract";
import { personalKeySchemas, readPersonalKeyConfig } from "./personal-key-contract";
import { listPersonalKeysForTerminal, revokePersonalKeyForTerminal } from "./personal-key-terminal";
import {
  PersonalKeyError, countPersonalKeyRefusal, exchangePersonalKey, generatePersonalKey, listPersonalKeys, personalKeyErrorStatus,
  personalKeyFailureKeys, revokePersonalKey, type PersonalKeyActor,
} from "./personal-key";

const notFound = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });

let sourceLimitWarned = false;
// Once per process: with the switch on and no trusted proxy hops, failed key presentations cannot be counted per
// source. A fixed operator signal with nothing from any request; it does not refuse anything.
export function warnWhenSourceLimitInactive() {
  if (sourceLimitWarned || readSeatDeviceTrustedProxyHops() > 0) return;
  sourceLimitWarned = true;
  console.warn("[personal-key]", JSON.stringify({
    event: "personal_key_source_limit_inactive",
    detail: "HELM_SEAT_DEVICE_TRUSTED_PROXY_HOPS is 0, so failed key presentations are not limited per source",
  }));
}

// Operator signal with fixed fields only: the class name and a driver code such
// as P2024, never the message (it can quote SQL parameters) nor the request.
function logUnexpected(surface: string, error: unknown) {
  const name = error instanceof Error && /^[A-Za-z]{1,64}$/.test(error.name) ? error.name : "unknown";
  const driverCode = (error as { code?: unknown } | null)?.code;
  const reason = typeof driverCode === "string" && /^[A-Z0-9_]{1,16}$/.test(driverCode) ? `${name}:${driverCode}` : name;
  console.error("[personal-key]", JSON.stringify({ event: "personal_key_endpoint_failed", surface, reason }));
}

function failure(error: unknown, headers: Headers, surface: string) {
  if (!(error instanceof PersonalKeyError) && !(error instanceof InvalidBody)) logUnexpected(surface, error);
  const fault = error instanceof PersonalKeyError ? error
    : error instanceof InvalidBody ? new PersonalKeyError("invalid_input") : new PersonalKeyError("unavailable", 1);
  if (fault.retryAfter !== undefined) headers.set("Retry-After", String(fault.retryAfter));
  return Response.json({ error: { code: fault.code } }, { status: personalKeyErrorStatus[fault.code], headers });
}

// Website: the member's own browser session, same origin only. Keys are
// generated here and nowhere else.
export async function handlePersonalKeyWebsiteRequest(request: Request, session: () => Promise<PersonalKeyActor | null>) {
  const config = readPersonalKeyConfig();
  if (!config) return notFound();
  warnWhenSourceLimitInactive();
  const headers = new Headers({ "Cache-Control": "no-store" });
  try {
    if (request.headers.get("origin") !== config.issuer || request.headers.get("sec-fetch-site") !== "same-origin") {
      throw new PersonalKeyError("forbidden");
    }
    const actor = await session();
    if (!actor) throw new PersonalKeyError("reauthentication_required");
    const body = personalKeySchemas.website.safeParse(await readJson(request));
    if (!body.success) throw new PersonalKeyError("invalid_input");
    const input = body.data;
    if (input.action === "list") return Response.json(await listPersonalKeys(actor), { headers });
    if (input.action === "revoke") return Response.json({ key: await revokePersonalKey({ ...actor, keyId: input.keyId }) }, { headers });
    return Response.json(await generatePersonalKey({ ...actor, ...input }), { headers });
  } catch (error) {
    return failure(error, headers, "website");
  }
}

const trustedSource = (request: Request) =>
  resolveSeatDeviceTrustedSource(request.headers.get("x-forwarded-for"), readSeatDeviceTrustedProxyHops());

// Public: a machine exchanges its key for one short access credential. Every
// unusable key gets the same answer. A JSON request that does not parse is a failed
// presentation too: it is counted per trusted source bucket before it is answered.
// Any other content type is refused uncounted: a page on another site can make its
// visitors' browsers send that without a preflight, and so could spend their count.
export async function handlePersonalKeyExchangeRequest(request: Request) {
  if (!readPersonalKeyConfig()) return notFound();
  warnWhenSourceLimitInactive();
  const headers = new Headers({ "Cache-Control": "no-store" });
  try {
    const source = trustedSource(request);
    const json = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "application/json";
    const body = await readJson(request).catch((error: unknown) => {
      if (error instanceof InvalidBody) return undefined;
      throw error;
    });
    const input = personalKeySchemas.exchange.safeParse(body);
    if (!input.success) {
      if (json) await countPersonalKeyRefusal(personalKeyFailureKeys("exchange", source));
      throw new PersonalKeyError("invalid_input");
    }
    const answer = await exchangePersonalKey({ ...input.data, source });
    return answer ? Response.json(answer, { headers }) : Response.json({ error: { code: "unauthenticated" } }, { status: 401, headers });
  } catch (error) {
    return failure(error, headers, "exchange");
  }
}

// Terminal: list and revoke one's own keys with a shared read access credential. The terminal confirms a revocation
// itself before it calls; this route still revokes only the caller's own key. Credentials that identify no one are
// counted per trusted source bucket, as for the exchange.
export async function handlePersonalKeyTerminalRequest(request: Request) {
  if (!readPersonalKeyConfig()) return notFound();
  warnWhenSourceLimitInactive();
  const headers = new Headers({ "Cache-Control": "no-store" });
  try {
    const source = trustedSource(request);
    const authorization = request.headers.get("authorization");
    const bearer = personalKeySchemas.terminalBearer.safeParse(authorization ?? "");
    if (!bearer.success) {
      // No header presents nothing, and a page on another site can make a browser send exactly that: not counted.
      if (authorization !== null) await countPersonalKeyRefusal(personalKeyFailureKeys("terminal", source));
      throw new PersonalKeyError("reauthentication_required");
    }
    const accessToken = bearer.data.slice("Bearer ".length);
    // Refused before the credential is looked up, so this answer says nothing about it and is not counted.
    const body = personalKeySchemas.terminal.safeParse(await readJson(request));
    if (!body.success) throw new PersonalKeyError("invalid_input");
    if (body.data.action === "list") return Response.json(await listPersonalKeysForTerminal({ accessToken, source }), { headers });
    return Response.json(await revokePersonalKeyForTerminal({ accessToken, keyId: body.data.keyId, source }), { headers });
  } catch (error) {
    return failure(error, headers, "terminal");
  }
}
