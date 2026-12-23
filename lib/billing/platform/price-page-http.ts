import "server-only";
import type { PrismaClient } from "@prisma/client";
import { NextResponse } from "next/server";
import { isDeploymentCapabilityEnabled } from "@/lib/runtime/deployment-capabilities";
import { SpendGrantRefusal } from "../grants/price-grants";
import { PlatformOperationRefusal } from "./platform-operations";
import { decidePriceOperation, listPriceOperations, PricePageRefusal, readPriceOperation, submitPriceOperation,
  type PriceReauthentication } from "./price-page";
import type { PriceRejectReason } from "./price-page-format";

/**
 * HTTP side of the approved-price page (/api/billing/v1/platform/price-operations). Order: deployment gate, then for writes the
 * same-origin JSON guard, then the session on the reserved workspace, then the closed body, then the service. Every refusal before
 * the reserved workspace is established is the same bare 404 a closed gate gives, so a customer workspace cannot tell the route
 * exists. The actor is only ever the session user. Dependencies are injected so the MySQL tests never load the app's client.
 */
type Env = Readonly<Record<string, string | undefined>>;
export type PricePageSession = { authSessionId: string; userId: string; workspaceId: string; reserved: boolean };
export type PricePageRoute = { kind: "list" } | { kind: "submit" } | { kind: "read"; id: string } | { kind: "decide"; id: string };
export type PricePageDeps = {
  client: PrismaClient;
  env?: Env;
  /** The canonical public origin; throws when misconfigured. */
  publicOrigin: () => string;
  resolveSession: () => Promise<PricePageSession | null>;
  /** Binds a reauthentication to the session user and the typed password (null on rejection, which never calls it).
   * `onRetryAfter` carries a lock's remaining seconds, which the four-valued result cannot. */
  reauthenticator: (session: PricePageSession, password: string | null, onRetryAfter: (seconds: number) => void) => PriceReauthentication;
};

export function pricePageGateOpen(env: Env = process.env) {
  return isDeploymentCapabilityEnabled("billing_platform_price_page", env) && isDeploymentCapabilityEnabled("financial_action", env);
}

export const PRICE_PAGE_STATUS: Record<string, number> = {
  price_page_input_invalid: 400, platform_operation_input_invalid: 400, price_input_invalid: 400, price_zero_refused: 400,
  price_page_effective_from_invalid: 400, password_invalid: 400, reauthentication_required: 401,
  platform_operation_forbidden: 403, platform_operation_self_review_forbidden: 403, platform_operation_unavailable: 404,
  price_page_product_unavailable: 409, platform_operation_not_pending: 409, platform_operation_conflict: 409,
  platform_write_conflict: 409, billing_write_conflict: 409, price_page_pending_exists: 409, price_page_version_stale: 409, price_version_conflict: 409,
  price_version_sequence_invalid: 409, price_window_overlap: 409, price_meter_mismatch: 409, price_version_not_effective: 409,
  price_effective_time_passed: 409, price_page_until_required: 409, price_page_content_mismatch: 409,
  price_page_meter_unsupported: 422, price_page_effective_until_too_far: 422, rate_limited: 429 };

const NO_STORE = { "Cache-Control": "no-store" } as const;
// The largest valid body is a submission with a 191-character pricing basis; anything near this bound is not one.
const MAX_BODY_BYTES = 4096;
const MAX_PASSWORD_CHARS = 256;
const DECISION_FIELDS = { approve: "contentHash,decision,password", reject: "contentHash,decision,reasonCode" } as const;
class InvalidBody extends Error {}

const bare404 = () => new Response(null, { status: 404, headers: NO_STORE });
const json = (body: object, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });
const log = (event: string, reason: string) => console.error("[billing-price-page]", JSON.stringify({ event, reason }));

export function pricePageErrorResponse(error: unknown, retryAfterSeconds: number | null = null): Response {
  const code = error instanceof PricePageRefusal || error instanceof PlatformOperationRefusal || error instanceof SpendGrantRefusal
    ? error.code : null;
  if (code === null || !Object.hasOwn(PRICE_PAGE_STATUS, code)) {
    log("request_failed", "unexpected_error"); // fixed text only: errors can carry row values
    return NextResponse.json({ error: { code: "price_page_unavailable" } }, { status: 503, headers: { ...NO_STORE, "Retry-After": "1" } });
  }
  const status = PRICE_PAGE_STATUS[code];
  const headers = status === 429 ? { ...NO_STORE, "Retry-After": String(Math.max(1, Math.ceil(retryAfterSeconds ?? 0))) } : NO_STORE;
  return NextResponse.json({ error: { code } }, { status, headers });
}

// Bounded like the seat-device routes: the declared length first, then the bytes as they stream.
async function readBody(request: Request): Promise<unknown> {
  if (!(Number(request.headers.get("content-length") ?? "0") <= MAX_BODY_BYTES)) throw new InvalidBody();
  const reader = request.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let chunk = await reader?.read(); chunk && !chunk.done; chunk = await reader?.read()) {
    size += chunk.value.byteLength;
    if (size > MAX_BODY_BYTES) { await reader?.cancel(); throw new InvalidBody(); }
    chunks.push(chunk.value);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw new InvalidBody(); }
}

/** Closed decision body. The password is taken out here; the service's own parser checks the rest again. */
function decisionBody(raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype) throw new InvalidBody();
  const body = raw as Record<string, unknown>;
  const decision: "approve" | "reject" | null = body.decision === "approve" || body.decision === "reject" ? body.decision : null;
  if (!decision || Object.keys(body).sort().join(",") !== DECISION_FIELDS[decision] || typeof body.contentHash !== "string") {
    throw new InvalidBody();
  }
  if (decision === "reject") return { decision, contentHash: body.contentHash, reasonCode: body.reasonCode, password: null as string | null };
  if (typeof body.password !== "string" || body.password.length < 1 || body.password.length > MAX_PASSWORD_CHARS) throw new InvalidBody();
  return { decision, contentHash: body.contentHash, reasonCode: undefined, password: body.password };
}

const mediaType = (request: Request) => request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();

export async function handlePricePageRequest(request: Request, route: PricePageRoute, deps: PricePageDeps): Promise<Response> {
  if (!pricePageGateOpen(deps.env)) return bare404();
  if (route.kind === "submit" || route.kind === "decide") {
    let origin: string;
    try { origin = deps.publicOrigin(); } catch { log("request_refused", "public_origin_invalid"); return bare404(); }
    // A cross-site page can post text/plain without a preflight, never application/json.
    if (request.headers.get("origin") !== origin || request.headers.get("sec-fetch-site") !== "same-origin" ||
        mediaType(request) !== "application/json") return bare404();
  }
  const session = await deps.resolveSession();
  if (!session || !session.reserved) return bare404();
  let retryAfter: number | null = null;
  try {
    const actorUserId = session.userId;
    if (route.kind === "list") return json(await listPriceOperations(deps.client, { actorUserId }));
    if (route.kind === "read") return json(await readPriceOperation(deps.client, { actorUserId, operationId: route.id }));
    const body = await readBody(request);
    if (route.kind === "submit") {
      const result = await submitPriceOperation(deps.client, { actorUserId, submission: body });
      return json(result, result.replayed ? 200 : 201);
    }
    const { password, ...decision } = decisionBody(body);
    const reauthenticate = deps.reauthenticator(session, password, seconds => { retryAfter = seconds; });
    return json(await decidePriceOperation(deps.client, { actorUserId, operationId: route.id, decision: decision.decision,
      contentHash: decision.contentHash, // The service's closed parser checks the reason against the fixed list.
      reasonCode: decision.reasonCode as PriceRejectReason | undefined, reauthenticate }));
  } catch (error) {
    return pricePageErrorResponse(error instanceof InvalidBody ? new PricePageRefusal("price_page_input_invalid") : error, retryAfter);
  }
}
