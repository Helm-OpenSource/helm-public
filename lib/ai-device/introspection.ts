import "server-only";

import { timingSafeEqual } from "node:crypto";
import { InvalidBody, readJson } from "@/lib/seat-device/device-routes";
import { aiDeviceSchemas, readAiDeviceConfig, readAiDeviceIntrospectionCredential } from "./device-contract";
import { readAiDeviceIdentity } from "./grants";

const HEADERS = { "Cache-Control": "no-store" };

export async function introspectAiDeviceRequest(request: Request) {
  const config = readAiDeviceConfig();
  if (!config) return new Response(null, { status: 404, headers: HEADERS });
  const key = readAiDeviceIntrospectionCredential();
  if (!key) {
    return new Response(null, { status: 503, headers: HEADERS });
  }
  const provided = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  if (!provided || !timingSafeEqual(Buffer.from(provided), Buffer.from(key))) {
    return new Response(null, { status: 401, headers: HEADERS });
  }
  try {
    const input = aiDeviceSchemas.introspect.safeParse(await readJson(request));
    if (!input.success) return new Response(null, { status: 400, headers: HEADERS });
    const identity = await readAiDeviceIdentity(input.data.token);
    if (!identity || identity.audience !== config.audience) return Response.json({ active: false }, { headers: HEADERS });
    return Response.json({
      active: true,
      iss: config.issuer,
      sub: identity.subjectId,
      membership: identity.membershipId,
      workspace: identity.workspaceId,
      connection: identity.connectionId,
      audience: identity.audience,
      scopes: identity.scopes,
      destinationPolicy: identity.destinationPolicyRef,
      exp: identity.exp,
    }, { headers: HEADERS });
  } catch (error) {
    return new Response(null, { status: error instanceof InvalidBody ? 400 : 503, headers: HEADERS });
  }
}
