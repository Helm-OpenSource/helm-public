import "server-only";

import { InvalidBody, readJson } from "@/lib/seat-device/device-routes";
import { personalKeySchemas, readPersonalKeyConfig } from "./personal-key-contract";
import {
  PersonalKeyError, exchangePersonalKey, generatePersonalKey, listPersonalKeys, personalKeyErrorStatus, revokePersonalKey,
  type PersonalKeyActor,
} from "./personal-key";

const notFound = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });

function failure(error: unknown, headers: Headers) {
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
    return failure(error, headers);
  }
}

// Public: a machine exchanges its key for one short access credential. Every
// unusable key gets the same answer.
export async function handlePersonalKeyExchangeRequest(request: Request) {
  if (!readPersonalKeyConfig()) return notFound();
  const headers = new Headers({ "Cache-Control": "no-store" });
  try {
    const input = personalKeySchemas.exchange.safeParse(await readJson(request));
    if (!input.success) throw new PersonalKeyError("invalid_input");
    const answer = await exchangePersonalKey(input.data);
    return answer ? Response.json(answer, { headers }) : Response.json({ error: { code: "unauthenticated" } }, { status: 401, headers });
  } catch (error) {
    return failure(error, headers);
  }
}
