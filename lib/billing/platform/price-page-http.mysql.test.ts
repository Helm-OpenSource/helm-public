import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isHelmReservedWorkspace } from "@/lib/workspace-identity";
import { grantPlatformFinanceRole } from "../bank-receipts/bank-receipts";
import { draftPlatformOperation, normalizePlatformOperation, reviewPlatformOperation, type PlatformOperationRequest } from "./platform-operations";
import type { PriceReauthentication } from "./price-page";
import { beijingDateToUtcIso } from "./price-page-format";
import { handlePricePageRequest, type PricePageDeps, type PricePageRoute, type PricePageSession } from "./price-page-http";

// The page's HTTP handler against a fully migrated, explicitly isolated database, with an injected session and password check
// (the app's cookie session and global client are never loaded). The session's `reserved` flag comes from the real workspace row.
const url = process.env.BILLING_MYSQL_DATABASE_URL;
if (process.env.BILLING_MYSQL_REQUIRED === "1" && !url) throw new Error("isolated_billing_database_required");

function assertIsolatedTarget(raw: string) {
  const parsed = new URL(raw);
  const socket = parsed.searchParams.get("socket");
  if (socket) {
    if (!/^\/private\/tmp\/helm-billing-mysql\.[A-Za-z0-9]+\/db\.sock$/.test(socket)) throw new Error("synthetic_socket_path_invalid");
    const file = lstatSync(socket), directory = statSync(dirname(socket));
    if (!file.isSocket() || file.uid !== process.getuid?.() || directory.uid !== process.getuid?.() ||
        (directory.mode & 0o077) !== 0 || realpathSync(socket) !== socket) throw new Error("synthetic_socket_identity_invalid");
    return join(dirname(socket), "data");
  }
  if (process.env.GITHUB_ACTIONS !== "true" || !/^[a-f0-9]{12,64}$/.test(process.env.BILLING_MYSQL_CI_CONTAINER ?? "") ||
      parsed.protocol !== "mysql:" || parsed.hostname !== "127.0.0.1" || parsed.port !== "3306" ||
      parsed.pathname !== "/helm_caio_p1d_ci") throw new Error("ephemeral_ci_target_invalid");
  return null;
}

describe.skipIf(!url)("approved price page routes against MySQL", () => {
  if (!url) { it.skip("requires an explicit synthetic target", () => {}); return; }
  const ORIGIN = "https://helm.example.invalid";
  const ENV = { HELM_BILLING_PLATFORM_PRICE_PAGE_ENABLED: "true", HELM_FINANCIAL_ACTIONS_ENABLED: "true" };
  const TYPED_ENTRY = "synthetic-Password-7";
  const run = randomUUID().replaceAll("-", "").slice(0, 16);
  const id = (name: string) => `pph-${name}-${run}`;
  const [admin, maker, maker2, checker, checker2, dual, plain] = ["admin", "maker", "maker2", "checker", "checker2", "dual", "plain"].map(id);
  const customerRoles = ["OWNER", "ADMIN", "BILLING_ADMIN", "MEMBER"] as const;
  const customerUsers = customerRoles.map(role => id(`c-${role.toLowerCase()}`));
  let a: PrismaClient, reserved: string, customerWs: string;
  let seq = 0;

  beforeAll(async () => {
    const datadir = assertIsolatedTarget(url);
    a = new PrismaClient({ datasources: { db: { url } } });
    if (datadir) {
      const [server] = await a.$queryRaw<Array<{ offline: bigint; directory: string }>>`SELECT @@skip_networking AS offline, @@datadir AS directory`;
      if (Number(server?.offline) !== 1 || realpathSync(server.directory) !== realpathSync(datadir)) throw new Error("synthetic_server_identity_invalid");
    }
    const existing = await a.workspace.findUnique({ where: { systemKey: "helm_reserved_primary" }, select: { id: true } });
    reserved = existing?.id ?? id("reserved");
    if (!existing) await a.$executeRaw`INSERT INTO Workspace (id,name,slug,workspaceClass,systemKey,updatedAt)
      VALUES (${reserved},'Synthetic reserved',${reserved},'HELM_RESERVED','helm_reserved_primary',NOW(3))`;
    customerWs = id("customer");
    await a.$executeRaw`INSERT INTO Workspace (id,name,slug,updatedAt) VALUES (${customerWs},'Synthetic customer',${customerWs},NOW(3))`;
    for (const u of [admin, maker, maker2, checker, checker2, dual, plain, ...customerUsers]) {
      await a.$executeRaw`INSERT INTO User (id,name,email,updatedAt) VALUES (${u},'Synthetic',${`${u}@example.invalid`},NOW(3))`;
    }
    for (const [u, role] of [[admin, "OWNER"], ...[maker, maker2, checker, checker2, dual, plain].map(u => [u, "MEMBER"])]) {
      await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt) VALUES (${`m-${reserved}-${u}`},${reserved},${u},${role},'ACTIVE',NOW(3))`;
    }
    for (const [index, role] of customerRoles.entries()) {
      const u = customerUsers[index];
      await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt) VALUES (${`m-${customerWs}-${u}`},${customerWs},${u},${role},'ACTIVE',NOW(3))`;
    }
    // A reserved-workspace checker who is also a customer member: the page refuses that session on the customer workspace.
    await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt) VALUES (${`m-${customerWs}-${checker}`},${customerWs},${checker},'OWNER','ACTIVE',NOW(3))`;
    const grant = (userId: string, role: "maker" | "checker") =>
      grantPlatformFinanceRole(a, { actorUserId: admin, userId, role, evidenceRef: "approval:finance-roster" });
    await grant(maker, "maker"); await grant(maker2, "maker"); await grant(checker, "checker"); await grant(checker2, "checker");
    await grant(dual, "maker"); await grant(dual, "checker");
  });
  afterAll(async () => { await a?.$disconnect(); });

  const DAY = 86_400_000, BASE = Date.now();
  const day = (offset: number) => new Date(BASE + 8 * 3_600_000 + offset * DAY).toISOString().slice(0, 10);
  const midnight = (offset: number) => beijingDateToUtcIso(day(offset))!;
  /** Version 1 through the operator path, as the first approved price of a product is recorded. */
  async function approvedProduct(until: string | null = midnight(20)) {
    const productCode = id(`p${(seq += 1)}`);
    const request = { kind: "price_publish", productCode, version: 1, priceLabel: "approved_billing_price", approvalRef: "pricing-basis:operator",
      billingEventRef: "event:synthetic-call", meterUnit: "minute", acceptanceRef: "acceptance:synthetic-connected",
      unitPriceFenNumerator: "9", unitPriceDenominator: "1", effectiveFrom: midnight(1), effectiveUntil: until } as PlatformOperationRequest;
    const evidenceRef = `operator-ruling:${randomUUID()}`;
    await draftPlatformOperation(a, { actorUserId: maker, evidenceRef, request });
    await reviewPlatformOperation(a, { actorUserId: checker, evidenceRef, request, decision: "approve", reviewEvidenceRef: "review:operator" });
    return productCode;
  }

  /** A session on a workspace the user belongs to; `reserved` is judged from the stored workspace row. */
  async function sessionOf(userId: string, workspaceId = reserved): Promise<PricePageSession> {
    const workspace = await a.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
    return { authSessionId: `as-${userId}`, userId, workspaceId, reserved: isHelmReservedWorkspace(workspace) && workspace.status !== "CANCELED" };
  }
  function call(session: PricePageSession | null, route: PricePageRoute, body?: object,
    reauth: PriceReauthentication = vi.fn<PriceReauthentication>(async () => "verified")) {
    const reauthenticator = vi.fn((_session: PricePageSession, password: string | null) =>
      (password === TYPED_ENTRY ? reauth : vi.fn<PriceReauthentication>(async () => "password_invalid")));
    const deps: PricePageDeps = { client: a, env: ENV, publicOrigin: () => ORIGIN, resolveSession: async () => session, reauthenticator };
    const request = body === undefined ? new Request(`${ORIGIN}/api/billing/v1/platform/price-operations`)
      : new Request(`${ORIGIN}/api/billing/v1/platform/price-operations`, { method: "POST", body: JSON.stringify(body),
        headers: { origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" } });
    return handlePricePageRequest(request, route, deps).then(async response => ({ response, text: await response.text(), reauthenticator }));
  }
  const submission = (productCode: string, extra: object = {}) => ({ productCode, version: 2, fenPerMinute: "12.5", effectiveFromDate: null,
    effectiveUntilDate: day(40), approvalRef: "pricing-basis:synthetic", clientRequestId: randomUUID(), ...extra });
  const submitAs = async (userId: string, body: object) => call(await sessionOf(userId), { kind: "submit" }, body);
  const decideAs = async (userId: string, operationId: string, body: object, reauth?: PriceReauthentication) =>
    call(await sessionOf(userId), { kind: "decide", id: operationId }, body, reauth);
  const rowOf = (operationId: string) => a.platformBillingOperation.findUniqueOrThrow({ where: { id: operationId } });
  const versions = async (productCode: string) => a.billingPriceVersion.count({
    where: { productId: (await a.billingProduct.findUniqueOrThrow({ where: { code: productCode } })).id } });
  async function pending(productCode: string) {
    const { response, text } = await submitAs(maker, submission(productCode));
    expect(response.status, text).toBe(201);
    return JSON.parse(text).operation as { id: string; contentHash: string };
  }

  it("answers a bare 404 to every customer-workspace session, including a reserved checker seated on a customer workspace", async () => {
    const code = await approvedProduct();
    const operation = await pending(code);
    for (const userId of [...customerUsers, checker]) {
      const session = await sessionOf(userId, customerWs);
      expect(session.reserved).toBe(false);
      for (const [route, body] of [[{ kind: "list" }, undefined], [{ kind: "submit" }, submission(code)], [{ kind: "read", id: operation.id }, undefined],
        [{ kind: "decide", id: operation.id }, { decision: "approve", contentHash: operation.contentHash, password: TYPED_ENTRY }]] as const) {
        const { response, text, reauthenticator } = await call(session, route, body);
        expect([response.status, text]).toEqual([404, ""]);
        expect(reauthenticator).not.toHaveBeenCalled();
      }
    }
    expect((await rowOf(operation.id)).state).toBe("drafted");
  });

  it("submits as the session user only, refuses forged actor fields with no row, and replays one row per request id", async () => {
    const code = await approvedProduct();
    // Scoped to this product: other test files write operation rows concurrently.
    const rowsOf = () => a.platformBillingOperation.count({ where: { request: { path: "$.productCode", equals: code } } });
    const before = await rowsOf();
    for (const forged of [{ actorUserId: dual }, { draftedByUserId: dual }, { evidenceRef: "web-draft:forged" }]) {
      const { response, text } = await submitAs(maker, { ...submission(code), ...forged });
      expect(response.status).toBe(400);
      expect(JSON.parse(text)).toEqual({ error: { code: "price_page_input_invalid" } });
      expect(text).not.toContain(dual);
    }
    expect(await rowsOf()).toBe(before);
    const body = submission(code);
    const first = await submitAs(maker, body);
    expect(first.response.status).toBe(201);
    expect(first.response.headers.get("cache-control")).toBe("no-store");
    const operation = JSON.parse(first.text).operation;
    expect(operation).toMatchObject({ state: "drafted", draftedByUserId: maker, mine: true, channel: "page" });
    const retry = await submitAs(maker, body);
    expect(retry.response.status).toBe(200);
    expect(JSON.parse(retry.text)).toMatchObject({ replayed: true, operation: { id: operation.id } });
    expect(await a.platformBillingOperation.count({ where: { evidenceRef: `web-draft:${body.clientRequestId}` } })).toBe(1);
    const changed = await submitAs(maker, { ...body, fenPerMinute: "13" });
    expect([changed.response.status, JSON.parse(changed.text)]).toEqual([409, { error: { code: "platform_operation_conflict" } }]);
    const again = await submitAs(dual, submission(code)); // another maker, same product and version
    expect([again.response.status, JSON.parse(again.text)]).toEqual([409, { error: { code: "price_page_pending_exists" } }]);
    // A window longer than 3 x 366 days cannot be shortened once approved: refused as an input problem, no row.
    const far = await submitAs(maker, submission(await approvedProduct(), { effectiveUntilDate: day(20 + 3 * 366 + 1) }));
    expect([far.response.status, JSON.parse(far.text)]).toEqual([422, { error: { code: "price_page_effective_until_too_far" } }]);
    for (const userId of [checker, plain]) {
      const refused = await submitAs(userId, submission(code));
      expect([refused.response.status, JSON.parse(refused.text)]).toEqual([403, { error: { code: "platform_operation_forbidden" } }]);
    }
  });

  it("refuses every read-only problem before asking for the password, and never reaches the core on a password refusal", async () => {
    const code = await approvedProduct();
    const operation = await pending(code);
    const approve = { decision: "approve", contentHash: operation.contentHash, password: TYPED_ENTRY };
    const cases: Array<[string, object, number, string]> = [
      [maker2, approve, 403, "platform_operation_forbidden"], // a maker who did not submit it
      [maker, approve, 403, "platform_operation_self_review_forbidden"],
      [plain, approve, 403, "platform_operation_forbidden"],
      [checker, { ...approve, contentHash: "0".repeat(64) }, 409, "price_page_content_mismatch"],
    ];
    for (const [userId, body, status, code_] of cases) {
      const reauth = vi.fn<PriceReauthentication>(async () => "verified");
      const { response, text } = await decideAs(userId, operation.id, body, reauth);
      expect([response.status, JSON.parse(text)], userId).toEqual([status, { error: { code: code_ } }]);
      expect(reauth).not.toHaveBeenCalled();
    }
    const missing = await decideAs(checker, id("missing"), approve);
    expect([missing.response.status, JSON.parse(missing.text)]).toEqual([404, { error: { code: "platform_operation_unavailable" } }]);
    // Self review by a person holding both roles: approval and rejection alike.
    const own = JSON.parse((await submitAs(dual, submission(await approvedProduct()))).text).operation;
    for (const body of [{ decision: "approve", contentHash: own.contentHash, password: TYPED_ENTRY },
      { decision: "reject", contentHash: own.contentHash, reasonCode: "wrong_price" }]) {
      const reauth = vi.fn<PriceReauthentication>(async () => "verified");
      const { response, text } = await decideAs(dual, own.id, body, reauth);
      expect([response.status, JSON.parse(text)]).toEqual([403, { error: { code: "platform_operation_self_review_forbidden" } }]);
      expect(reauth).not.toHaveBeenCalled();
    }
    // Password refusals: wrong password, a non-password session, the login lock. The draft stays pending, no price is written.
    const wrong = await decideAs(checker, operation.id, { ...approve, password: "not-the-password" });
    expect([wrong.response.status, JSON.parse(wrong.text)]).toEqual([400, { error: { code: "password_invalid" } }]);
    expect(wrong.text).not.toContain("not-the-password");
    const sso = await decideAs(checker, operation.id, approve, vi.fn<PriceReauthentication>(async () => "reauthentication_required"));
    expect([sso.response.status, JSON.parse(sso.text)]).toEqual([401, { error: { code: "reauthentication_required" } }]);
    const limited = await decideAs(checker, operation.id, approve, vi.fn<PriceReauthentication>(async () => "rate_limited"));
    expect([limited.response.status, JSON.parse(limited.text)]).toEqual([429, { error: { code: "rate_limited" } }]);
    expect(limited.response.headers.get("retry-after")).toBe("1");
    expect((await rowOf(operation.id)).state).toBe("drafted");
    expect(await versions(code)).toBe(1);
  });

  it("approves once with the password, replays to the same checker without asking again, and tells another checker it is taken", async () => {
    const code = await approvedProduct();
    const operation = await pending(code);
    const read = await call(await sessionOf(checker), { kind: "read", id: operation.id });
    expect(read.response.status).toBe(200);
    expect(JSON.parse(read.text)).toMatchObject({ id: operation.id, state: "drafted", mine: false, intact: true,
      examples: [{ quantity: "1", chargeFen: "13" }, { quantity: "60", chargeFen: "750" }, { quantity: "3600", chargeFen: "45000" }] });
    const approve = { decision: "approve", contentHash: operation.contentHash, password: TYPED_ENTRY };
    const reauth = vi.fn<PriceReauthentication>(async () => "verified");
    const done = await decideAs(checker, operation.id, approve, reauth);
    expect(done.response.status).toBe(200);
    expect(JSON.parse(done.text)).toMatchObject({ replayed: false, operation: { state: "applied", reviewedByUserId: checker,
      reviewEvidenceRef: `web-review:${operation.id}:approve` } });
    expect(done.text).not.toContain(TYPED_ENTRY);
    expect(reauth).toHaveBeenCalledTimes(1);
    expect(await versions(code)).toBe(2);
    const replay = await decideAs(checker, operation.id, approve, reauth);
    expect([replay.response.status, JSON.parse(replay.text).replayed]).toEqual([200, true]);
    expect(reauth).toHaveBeenCalledTimes(1);
    const stale = await decideAs(checker, operation.id, { ...approve, contentHash: "0".repeat(64) }, reauth);
    expect([stale.response.status, JSON.parse(stale.text)]).toEqual([409, { error: { code: "price_page_content_mismatch" } }]);
    expect(reauth).toHaveBeenCalledTimes(1);
    const other = await decideAs(checker2, operation.id, approve);
    expect([other.response.status, JSON.parse(other.text)]).toEqual([409, { error: { code: "platform_operation_not_pending" } }]);
    const list = JSON.parse((await call(await sessionOf(maker), { kind: "list" })).text);
    expect(list.roles).toEqual({ maker: true, checker: false });
    expect(list.operations.find((row: { id: string }) => row.id === operation.id)).toMatchObject({ state: "applied" });
  });

  it("rejects with a fixed reason without a password, and refuses approval of a draft with no end", async () => {
    const operation = await pending(await approvedProduct());
    const reauth = vi.fn<PriceReauthentication>(async () => "verified");
    const rejected = await decideAs(checker, operation.id, { decision: "reject", contentHash: operation.contentHash, reasonCode: "wrong_dates" }, reauth);
    expect(rejected.response.status).toBe(200);
    expect(JSON.parse(rejected.text)).toMatchObject({ operation: { state: "rejected", rejectReason: "wrong_dates" } });
    expect(reauth).not.toHaveBeenCalled();
    const late = await decideAs(checker, operation.id, { decision: "approve", contentHash: operation.contentHash, password: TYPED_ENTRY });
    expect([late.response.status, JSON.parse(late.text)]).toEqual([409, { error: { code: "platform_operation_not_pending" } }]);
    // A historical operator draft without an end time: approval refused before the password, rejection allowed.
    const productCode = await approvedProduct();
    const request = { kind: "price_publish", productCode, version: 2, priceLabel: "approved_billing_price", approvalRef: "pricing-basis:operator",
      billingEventRef: "event:synthetic-call", meterUnit: "minute", acceptanceRef: "acceptance:synthetic-connected",
      unitPriceFenNumerator: "11", unitPriceDenominator: "1", effectiveFrom: midnight(20), effectiveUntil: null } as PlatformOperationRequest;
    const open = await a.platformBillingOperation.create({ data: {
      ...normalizePlatformOperation(`operator-ruling:${randomUUID()}`, request),
      workspaceId: reserved, kind: request.kind, draftedByUserId: maker } });
    const refused = await decideAs(checker, open.id, { decision: "approve", contentHash: open.contentHash, password: TYPED_ENTRY }, reauth);
    expect([refused.response.status, JSON.parse(refused.text)]).toEqual([409, { error: { code: "price_page_until_required" } }]);
    expect(reauth).not.toHaveBeenCalled();
    const dropped = await decideAs(checker, open.id, { decision: "reject", contentHash: open.contentHash, reasonCode: "missing_end_date" });
    expect(JSON.parse(dropped.text)).toMatchObject({ operation: { state: "rejected", channel: "operator" } });
  });
});
