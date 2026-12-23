import type { PrismaClient } from "@prisma/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpendGrantRefusal } from "../grants/price-grants";
import { PlatformOperationRefusal } from "./platform-operations";
import { PricePageRefusal } from "./price-page";
import { PRICE_PAGE_STATUS, handlePricePageRequest, pricePageErrorResponse, pricePageGateOpen, type PricePageDeps,
  type PricePageRoute, type PricePageSession } from "./price-page-http";

// Everything refused here is refused before the service touches the database: the client throws on any use.
const ORIGIN = "https://helm.example.invalid";
const ON = { HELM_BILLING_PLATFORM_PRICE_PAGE_ENABLED: "true", HELM_FINANCIAL_ACTIONS_ENABLED: "true" };
const untouchable = new Proxy({}, { get: () => { throw new Error("client_touched"); } }) as PrismaClient;
const member: PricePageSession = { authSessionId: "as-1", userId: "u-maker", workspaceId: "ws-reserved", reserved: true };
const SUBMISSION = { productCode: "synthetic.call", version: 2, fenPerMinute: "12.5", effectiveFromDate: null,
  effectiveUntilDate: "2031-01-31", approvalRef: "pricing-basis:synthetic", clientRequestId: "0b6f2d3e-4a51-4c1e-9d7a-2f0c8e1b5a90" };
const HASH = "a".repeat(64);

function deps(overrides: Partial<PricePageDeps> = {}) {
  const resolveSession = vi.fn(async () => member as PricePageSession | null);
  const reauthenticate = vi.fn(async () => "verified" as const);
  const reauthenticator = vi.fn(() => reauthenticate);
  return { resolveSession, reauthenticate, reauthenticator,
    value: { client: untouchable, env: ON, publicOrigin: () => ORIGIN, resolveSession, reauthenticator, ...overrides } as PricePageDeps };
}
function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request(`${ORIGIN}/api/billing/v1/platform/price-operations`, { method: "POST",
    headers: { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body) });
}
const get = () => new Request(`${ORIGIN}/api/billing/v1/platform/price-operations`);
const SUBMIT: PricePageRoute = { kind: "submit" }, DECIDE: PricePageRoute = { kind: "decide", id: "op-1" };
async function expectBare404(response: Response) {
  expect(response.status).toBe(404);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.text()).toBe("");
}
async function expectCode(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const text = await response.text();
  expect(JSON.parse(text)).toEqual({ error: { code } });
  return text;
}
afterEach(() => { vi.restoreAllMocks(); });

describe("approved-price page gate", () => {
  it("is closed by default, on an invalid value, and while financial actions are off", () => {
    expect(pricePageGateOpen({})).toBe(false);
    expect(pricePageGateOpen({ ...ON, HELM_BILLING_PLATFORM_PRICE_PAGE_ENABLED: "1" })).toBe(false);
    expect(pricePageGateOpen({ ...ON, HELM_FINANCIAL_ACTIONS_ENABLED: "false" })).toBe(false);
    expect(pricePageGateOpen(ON)).toBe(true);
  });

  it("answers a bare 404 before resolving the session while closed", async () => {
    for (const env of [{}, { ...ON, HELM_FINANCIAL_ACTIONS_ENABLED: "false" }]) {
      const d = deps({ env });
      for (const [request, route] of [[get(), { kind: "list" }], [post(SUBMISSION), SUBMIT], [get(), { kind: "read", id: "op-1" }],
        [post({ decision: "approve", contentHash: HASH, password: "x" }), DECIDE]] as const) {
        await expectBare404(await handlePricePageRequest(request, route, d.value));
      }
      expect(d.resolveSession).not.toHaveBeenCalled();
    }
  });
});

describe("approved-price page requests before the reserved workspace is established", () => {
  it("answers the same bare 404 for a cross-site write, a missing fetch-site header or a non-JSON body", async () => {
    const cases = [post(SUBMISSION, { origin: "https://elsewhere.example.invalid" }), post(SUBMISSION, { "sec-fetch-site": "cross-site" }),
      new Request(`${ORIGIN}/x`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: "{}" }),
      post(SUBMISSION, { "content-type": "text/plain" }), post(SUBMISSION, { "content-type": "application/x-www-form-urlencoded" })];
    for (const request of cases) {
      const d = deps();
      await expectBare404(await handlePricePageRequest(request, SUBMIT, d.value));
      expect(d.resolveSession).not.toHaveBeenCalled();
    }
  });

  it("answers a bare 404 when the public origin is misconfigured, logging a fixed line", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const d = deps({ publicOrigin: () => { throw new Error("public_origin_invalid"); } });
    await expectBare404(await handlePricePageRequest(post(SUBMISSION), SUBMIT, d.value));
    expect(log).toHaveBeenCalledWith("[billing-price-page]", JSON.stringify({ event: "request_refused", reason: "public_origin_invalid" }));
  });

  it("answers a bare 404 without a session or outside the reserved workspace, for every route", async () => {
    for (const session of [null, { ...member, workspaceId: "ws-customer", reserved: false }]) {
      for (const [request, route] of [[get(), { kind: "list" }], [post(SUBMISSION), SUBMIT], [get(), { kind: "read", id: "op-1" }],
        [post({ decision: "reject", contentHash: HASH, reasonCode: "wrong_price" }), DECIDE]] as const) {
        const d = deps({ resolveSession: async () => session });
        await expectBare404(await handlePricePageRequest(request, route, d.value));
        expect(d.reauthenticator).not.toHaveBeenCalled();
      }
    }
  });

  it("does not require an Origin header on reads (same-origin GET omits it)", async () => {
    const d = deps({ client: { $transaction: async () => { throw new PlatformOperationRefusal("platform_operation_forbidden"); } } as never });
    await expectCode(await handlePricePageRequest(get(), { kind: "list" }, d.value), 403, "platform_operation_forbidden");
    expect(d.resolveSession).toHaveBeenCalledTimes(1);
  });
});

describe("approved-price page bodies", () => {
  it("refuses a submission with any unregistered field, without echoing it", async () => {
    for (const extra of [{ actorUserId: "u-forged-actor" }, { draftedByUserId: "u-forged-actor" }, { evidenceRef: "web-draft:forged-actor" },
      { reviewEvidenceRef: "forged-actor" }, { unitPriceFenNumerator: "1" }]) {
      const text = await expectCode(await handlePricePageRequest(post({ ...SUBMISSION, ...extra }), SUBMIT, deps().value), 400,
        "price_page_input_invalid");
      expect(text).not.toContain("forged");
    }
  });

  it("refuses malformed JSON, a non-object and an oversized body", async () => {
    for (const body of ["{", "[]", "null", JSON.stringify({ ...SUBMISSION, approvalRef: "x".repeat(5000) })]) {
      await expectCode(await handlePricePageRequest(post(body), SUBMIT, deps().value), 400, "price_page_input_invalid");
    }
    const declared = post(SUBMISSION, { "content-length": "999999" });
    await expectCode(await handlePricePageRequest(declared, SUBMIT, deps().value), 400, "price_page_input_invalid");
  });

  it("takes a password only on approval and a reason only on rejection, never echoing the password", async () => {
    const typedEntry = "synthetic-Password-9";
    const bodies = [{ decision: "approve", contentHash: HASH }, { decision: "approve", contentHash: HASH, password: "" },
      { decision: "approve", contentHash: HASH, password: "p".repeat(257) }, { decision: "approve", contentHash: HASH, password: 12 },
      { decision: "approve", contentHash: HASH, password: typedEntry, actorUserId: "u-forged" },
      { decision: "approve", contentHash: HASH, password: typedEntry, reasonCode: "wrong_price" },
      { decision: "reject", contentHash: HASH, reasonCode: "wrong_price", password: typedEntry },
      { decision: "reject", contentHash: HASH, reasonCode: "free text" }, { decision: "reject", contentHash: HASH },
      { decision: "approve", contentHash: "abc", password: typedEntry }, { decision: "withdraw", contentHash: HASH }];
    for (const body of bodies) {
      const d = deps();
      const text = await expectCode(await handlePricePageRequest(post(body), DECIDE, d.value), 400, "price_page_input_invalid");
      expect(text).not.toContain(typedEntry);
      expect(d.reauthenticate).not.toHaveBeenCalled();
    }
  });
});

describe("approved-price page answers", () => {
  it("maps every refusal to its status", () => {
    const expected: Record<string, number> = {
      price_page_input_invalid: 400, platform_operation_input_invalid: 400, price_input_invalid: 400, price_zero_refused: 400,
      price_page_effective_from_invalid: 400, password_invalid: 400, reauthentication_required: 401,
      platform_operation_forbidden: 403, platform_operation_self_review_forbidden: 403, platform_operation_unavailable: 404,
      price_page_product_unavailable: 409, platform_operation_not_pending: 409, platform_operation_conflict: 409,
      platform_write_conflict: 409, price_page_pending_exists: 409, price_page_version_stale: 409, price_version_conflict: 409,
      price_version_sequence_invalid: 409, price_window_overlap: 409, price_meter_mismatch: 409, price_version_not_effective: 409,
      billing_write_conflict: 409, price_effective_time_passed: 409, price_page_until_required: 409, price_page_content_mismatch: 409,
      price_page_meter_unsupported: 422, price_page_effective_until_too_far: 422, rate_limited: 429 };
    expect(PRICE_PAGE_STATUS).toEqual(expected);
  });

  it("answers the three refusal families with their code, and Retry-After on 429", async () => {
    await expectCode(pricePageErrorResponse(new PricePageRefusal("price_page_content_mismatch")), 409, "price_page_content_mismatch");
    await expectCode(pricePageErrorResponse(new PlatformOperationRefusal("platform_operation_not_pending")), 409, "platform_operation_not_pending");
    await expectCode(pricePageErrorResponse(new SpendGrantRefusal("price_effective_time_passed")), 409, "price_effective_time_passed");
    const limited = pricePageErrorResponse(new PricePageRefusal("rate_limited"), 120);
    await expectCode(limited, 429, "rate_limited");
    expect(limited.headers.get("retry-after")).toBe("120");
    expect(pricePageErrorResponse(new PricePageRefusal("rate_limited")).headers.get("retry-after")).toBe("1");
  });

  it("answers anything else as a fixed 503 and logs a fixed line, never the error text", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = { $transaction: async () => { throw new Error("leaky detail u-maker"); } } as never;
    const response = await handlePricePageRequest(get(), { kind: "list" }, deps({ client: failing }).value);
    const text = await expectCode(response, 503, "price_page_unavailable");
    expect(response.headers.get("retry-after")).toBe("1");
    expect(text).not.toContain("leaky");
    expect(JSON.stringify(log.mock.calls)).not.toContain("leaky");
    // A refusal code that is not in the page's table is not passed through either.
    await expectCode(pricePageErrorResponse(new PlatformOperationRefusal("billing_mode_conflict")), 503, "price_page_unavailable");
  });
});
