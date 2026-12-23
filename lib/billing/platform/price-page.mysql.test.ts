import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { grantPlatformFinanceRole, revokePlatformFinanceRole } from "../bank-receipts/bank-receipts";
import { publishPriceVersionInTransaction } from "../grants/price-grants";
import { readApprovedBillingPrice } from "./approved-price";
import { draftPlatformOperation, normalizePlatformOperation, reviewPlatformOperation, type PlatformOperationRequest } from "./platform-operations";
import { decidePriceOperation, listPriceOperations, readPriceOperation, submitPriceOperation, type PriceReauthentication } from "./price-page";
import { beijingDateToUtcIso, type PriceRejectReason } from "./price-page-format";

// Runs only against a fully migrated, explicitly isolated database; never DATABASE_URL or the app's connection.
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

describe.skipIf(!url)("approved price page service against MySQL", () => {
  if (!url) { it.skip("requires an explicit synthetic target", () => {}); return; }
  const run = randomUUID().replaceAll("-", "").slice(0, 16);
  const id = (name: string) => `ppg-${name}-${run}`;
  const [admin, maker, maker2, checker, dual, owner, customerAdmin, customerBilling, customerMember] =
    ["admin", "maker", "maker2", "checker", "dual", "owner", "cadmin", "cbilling", "cmember"].map(id);
  const [scoped, inactive, departed, revoked] = ["scoped", "inactive", "departed", "revoked"].map(id);
  const customers = [owner, customerAdmin, customerBilling, customerMember];
  let a: PrismaClient, b: PrismaClient, reserved: string, customerWs: string;
  let seq = 0;

  beforeAll(async () => {
    const datadir = assertIsolatedTarget(url);
    a = new PrismaClient({ datasources: { db: { url } } });
    b = new PrismaClient({ datasources: { db: { url } } });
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
    for (const u of [admin, maker, maker2, checker, dual, scoped, inactive, departed, revoked, ...customers]) {
      await a.$executeRaw`INSERT INTO User (id,name,email,updatedAt) VALUES (${u},'Synthetic',${`${u}@example.invalid`},NOW(3))`;
    }
    for (const [u, role] of [[admin, "OWNER"], ...[maker, maker2, checker, dual, scoped, inactive, departed, revoked].map(u => [u, "MEMBER"])]) {
      await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt) VALUES (${`m-${reserved}-${u}`},${reserved},${u},${role},'ACTIVE',NOW(3))`;
    }
    for (const [u, role] of [[owner, "OWNER"], [customerAdmin, "ADMIN"], [customerBilling, "BILLING_ADMIN"], [customerMember, "MEMBER"]]) {
      await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt) VALUES (${`m-${customerWs}-${u}`},${customerWs},${u},${role},'ACTIVE',NOW(3))`;
    }
    const grant = (userId: string, role: "maker" | "checker") => grantPlatformFinanceRole(a, { actorUserId: admin, userId, role, evidenceRef: "approval:finance-roster" });
    await grant(maker, "maker"); await grant(maker2, "maker"); await grant(checker, "checker");
    await grant(dual, "maker"); await grant(dual, "checker");
    for (const u of [scoped, inactive, departed, revoked]) { await grant(u, "maker"); await grant(u, "checker"); }
    await a.$executeRaw`UPDATE Membership SET accessScope = 'synthetic-scope' WHERE workspaceId = ${reserved} AND userId = ${scoped}`;
    await a.$executeRaw`UPDATE Membership SET status = 'INACTIVE' WHERE workspaceId = ${reserved} AND userId = ${inactive}`;
    await a.$executeRaw`DELETE FROM Membership WHERE workspaceId = ${reserved} AND userId = ${departed}`;
    for (const row of await a.platformFinanceGrant.findMany({ where: { userId: revoked, state: "active" } })) {
      await revokePlatformFinanceRole(a, { actorUserId: admin, grantId: row.id, expectedVersion: row.version, evidenceRef: "approval:finance-roster" });
    }
  });
  // Operation rows refuse DELETE by trigger; this synthetic database is discarded after the run.
  afterAll(async () => { await Promise.all([a?.$disconnect(), b?.$disconnect()]); });

  const DAY = 86_400_000;
  const BASE = Date.now(); // one reference instant, so a run that crosses Beijing midnight keeps its days consistent
  /** Beijing calendar day `offset` days from the reference instant, and its 00:00 instant. */
  const day = (offset: number) => new Date(BASE + 8 * 3_600_000 + offset * DAY).toISOString().slice(0, 10);
  const midnight = (offset: number) => beijingDateToUtcIso(day(offset))!;
  const product = () => id(`p${(seq += 1)}`);
  /** Version 1 through the operator path (maker and checker), as the first approved price of a product is recorded. */
  const operatorPrice = (productCode: string, version: number, from: string, until: string | null, extra: object = {}) => ({
    kind: "price_publish", productCode, version, priceLabel: "approved_billing_price", approvalRef: "pricing-basis:operator",
    billingEventRef: "event:synthetic-call", meterUnit: "minute", acceptanceRef: "acceptance:synthetic-connected",
    unitPriceFenNumerator: "9", unitPriceDenominator: "1", effectiveFrom: from, effectiveUntil: until, ...extra,
  }) as Extract<PlatformOperationRequest, { kind: "price_publish" }>;
  const operatorDraft = (request: PlatformOperationRequest, evidenceRef = `operator-ruling:${randomUUID()}`) =>
    draftPlatformOperation(a, { actorUserId: maker, evidenceRef, request }).then(({ operation }) => ({ operation, evidenceRef }));
  const operatorReview = (request: PlatformOperationRequest, evidenceRef: string, decision: "approve" | "reject" = "approve", client = a) =>
    reviewPlatformOperation(client, { actorUserId: checker, evidenceRef, request, decision, reviewEvidenceRef: "review:operator" });
  const approvedProduct = async (extra: object = {}) => {
    const code = product();
    const request = operatorPrice(code, 1, midnight(1), midnight(4), extra);
    const { evidenceRef } = await operatorDraft(request);
    await operatorReview(request, evidenceRef);
    return code;
  };
  // Reconstruct records from before the operator path required an end date.
  const historicalOpenProduct = async () => {
    const code = product();
    const request = operatorPrice(code, 1, midnight(1), null);
    const legacy = await a.platformBillingOperation.create({ data: {
      ...normalizePlatformOperation(`operator-ruling:${randomUUID()}`, request), workspaceId: reserved, kind: request.kind,
      draftedByUserId: maker, reviewedByUserId: checker, reviewedAt: new Date(), state: "applied",
      resultRef: randomUUID(), reviewEvidenceRef: "review:operator", version: 2 } });
    await a.$transaction(tx => publishPriceVersionInTransaction(tx, { ...request,
      actor: { type: "SYSTEM", ref: `platform-op:${legacy.id}` }, scopeKind: "workspace",
      unitPriceFenNumerator: BigInt(request.unitPriceFenNumerator), unitPriceDenominator: BigInt(request.unitPriceDenominator),
      effectiveFrom: new Date(request.effectiveFrom), effectiveUntil: null }, legacy));
    return code;
  };
  const submission = (productCode: string, extra: object = {}) => ({ productCode, version: 2, fenPerMinute: "12.5",
    effectiveFromDate: null, effectiveUntilDate: day(9), approvalRef: "pricing-basis:synthetic", clientRequestId: randomUUID(), ...extra });
  const submit = (actorUserId: string, body: object, client = a) => submitPriceOperation(client, { actorUserId, submission: body });
  const verified = () => vi.fn<PriceReauthentication>(async () => "verified");
  const decide = (actorUserId: string, operationId: string, contentHash: string, extra: { decision?: "approve" | "reject";
    reasonCode?: PriceRejectReason; client?: PrismaClient; reauthenticate?: PriceReauthentication } = {}) =>
    decidePriceOperation(extra.client ?? a, { actorUserId, operationId, contentHash, decision: extra.decision ?? "approve",
      reasonCode: extra.reasonCode, reauthenticate: extra.reauthenticate ?? verified() });
  const reject = (actorUserId: string, operationId: string, contentHash: string, reasonCode: PriceRejectReason = "wrong_price") =>
    decide(actorUserId, operationId, contentHash, { decision: "reject", reasonCode });
  const stateOf = async (operationId: string) => (await b.platformBillingOperation.findUniqueOrThrow({ where: { id: operationId } })).state;
  const auditCount = (operationId: string) => b.auditLog.count({ where: { targetId: operationId } });
  const versions = async (productCode: string) => b.billingPriceVersion.count({
    where: { productId: (await b.billingProduct.findUniqueOrThrow({ where: { code: productCode } })).id } });

  it("lists only approved-price operations of the reserved workspace, with the products that can take a next version", async () => {
    const code = await approvedProduct();
    const open = await historicalOpenProduct();
    const unsupported = await approvedProduct({ meterUnit: "document" });
    const page = (await submit(maker, submission(code))).operation;
    const estimateCode = product();
    const estimate = await operatorDraft({ ...operatorPrice(estimateCode, 1, midnight(1), midnight(4)), priceLabel: "planning_estimate_not_a_quote" });
    const onboard = await operatorDraft({ kind: "payer_onboard", workspaceId: customerWs, contractSubjectRef: "subject-price-page" });
    for (const actor of [maker, checker, dual]) {
      const list = await listPriceOperations(a, { actorUserId: actor });
      const ids = list.operations.map(row => row.id);
      expect(ids).toContain(page.id);
      expect(ids).not.toContain(estimate.operation.id);
      expect(ids).not.toContain(onboard.operation.id);
      expect(list.operations.every(row => row.request?.priceLabel === "approved_billing_price")).toBe(true);
      expect(list.roles).toEqual({ maker: actor !== checker, checker: actor !== maker });
    }
    const list = await listPriceOperations(a, { actorUserId: maker });
    expect(list.operations.find(row => row.id === page.id)).toMatchObject({ state: "drafted", channel: "page", mine: true, intact: true,
      contentHash: page.contentHash, request: { productCode: code, version: 2, unitPriceFenNumerator: "25", unitPriceDenominator: "2" } });
    const products = new Map(list.products.map(row => [row.productCode, row]));
    expect(products.get(code)).toMatchObject({ nextVersion: 2, meterUnit: "minute", supported: true, current: null,
      latest: { version: 1, unitPriceFenNumerator: "9", unitPriceDenominator: "1", effectiveFrom: midnight(1), effectiveUntil: midnight(4) } });
    expect(products.get(open)).toMatchObject({ latest: { effectiveUntil: null } });
    expect(products.get(unsupported)).toMatchObject({ meterUnit: "document", supported: false });
    expect([...products.keys()]).not.toContain(estimateCode);
    for (const actor of [...customers, scoped, inactive, departed, revoked, id("nobody")]) {
      await expect(listPriceOperations(a, { actorUserId: actor })).rejects.toThrow("platform_operation_forbidden");
      await expect(readPriceOperation(a, { actorUserId: actor, operationId: page.id })).rejects.toThrow("platform_operation_forbidden");
    }
    for (const other of [estimate.operation.id, onboard.operation.id, id("missing")]) {
      await expect(readPriceOperation(a, { actorUserId: checker, operationId: other })).rejects.toThrow("platform_operation_unavailable");
    }
  });

  it("submits as the session maker with derived fields, replays by request id and refuses changed content", async () => {
    const code = await approvedProduct({ meterUnit: "second" });
    const body = submission(code, { fenPerMinute: "6" });
    const first = await submit(maker, body);
    expect(first).toMatchObject({ replayed: false, operation: { state: "drafted", draftedByUserId: maker, mine: true, channel: "page" } });
    const row = await b.platformBillingOperation.findUniqueOrThrow({ where: { id: first.operation.id } });
    expect(row).toMatchObject({ draftedByUserId: maker, evidenceRef: `web-draft:${body.clientRequestId}`, workspaceId: reserved });
    expect(row.request).toEqual({ kind: "price_publish", productCode: code, version: 2, priceLabel: "approved_billing_price",
      billingEventRef: "event:synthetic-call", meterUnit: "second", acceptanceRef: "acceptance:synthetic-connected",
      approvalRef: "pricing-basis:synthetic", unitPriceFenNumerator: "1", unitPriceDenominator: "10",
      effectiveFrom: midnight(4), effectiveUntil: midnight(10) });
    await expect(submit(maker, body)).resolves.toMatchObject({ replayed: true, operation: { id: row.id, state: "drafted" } });
    await expect(submit(maker, { ...body, fenPerMinute: "6.0" })).resolves.toMatchObject({ replayed: true, operation: { id: row.id } });
    for (const change of [{ fenPerMinute: "7" }, { effectiveUntilDate: day(10) }, { approvalRef: "pricing-basis:other" },
      { effectiveFromDate: day(5) }]) {
      await expect(submit(maker, { ...body, ...change }), JSON.stringify(change)).rejects.toThrow("platform_operation_conflict");
    }
    await expect(submit(dual, body)).rejects.toThrow("platform_operation_conflict"); // another maker's request id
    // The same id from another maker, recorded between this maker's preflight and the core write: never returned as its own replay.
    const shared = submission(await approvedProduct());
    let raced = false;
    const racing = new Proxy(a, { get(target, key) {
      if (key !== "$transaction") return Reflect.get(target, key);
      return async (...args: Parameters<PrismaClient["$transaction"]>) => {
        const result = await target.$transaction(...args);
        if (!raced) { raced = true; await submit(maker2, shared, b); }
        return result;
      };
    } });
    await expect(submit(maker, shared, racing)).rejects.toThrow("platform_operation_conflict");
    expect(raced).toBe(true);
    // A chosen start then retried as "follow the previous end" is different content, not a replay.
    const chosen = submission(await approvedProduct(), { effectiveFromDate: day(5) });
    await submit(maker, chosen);
    await expect(submit(maker, { ...chosen, effectiveFromDate: null })).rejects.toThrow("platform_operation_conflict");
    await expect(submit(maker, chosen)).resolves.toMatchObject({ replayed: true });
    // The end must be after the start.
    await expect(submit(maker, submission(await approvedProduct(), { effectiveUntilDate: day(3) })))
      .rejects.toThrow("platform_operation_input_invalid");
    // An approved window cannot be withdrawn, so a mistyped far end must not occupy the product for good.
    const far = await approvedProduct();
    for (const effectiveUntilDate of ["9999-12-31", day(4 + 3 * 366)]) {
      await expect(submit(maker, submission(far, { effectiveUntilDate }))).rejects.toThrow("price_page_effective_until_too_far");
    }
    await expect(submit(maker, submission(far, { effectiveUntilDate: day(3 + 3 * 366) }))).resolves.toMatchObject({ replayed: false });
    expect(await b.platformBillingOperation.count({ where: { evidenceRef: row.evidenceRef } })).toBe(1);
    expect(await auditCount(row.id)).toBe(1);
  });

  it("refuses submissions the page cannot make: roles, request fields, products, units, versions, pending and past starts", async () => {
    const code = await approvedProduct();
    for (const actor of [checker, ...customers, scoped, inactive, departed, revoked]) {
      await expect(submit(actor, submission(code))).rejects.toThrow("platform_operation_forbidden");
    }
    for (const extra of ["actorUserId", "draftedByUserId", "evidenceRef", "reviewEvidenceRef", "unitPriceFenNumerator"]) {
      await expect(submit(maker, { ...submission(code), [extra]: checker })).rejects.toThrow("price_page_input_invalid");
    }
    const estimateOnly = product();
    const estimate = { ...operatorPrice(estimateOnly, 1, midnight(1), midnight(4)), priceLabel: "planning_estimate_not_a_quote" } as const;
    const drafted = await operatorDraft(estimate);
    await operatorReview(estimate, drafted.evidenceRef);
    for (const productCode of [estimateOnly, id("unknown")]) {
      await expect(submit(maker, submission(productCode))).rejects.toThrow("price_page_product_unavailable");
    }
    await expect(submit(maker, submission(await approvedProduct({ meterUnit: "document" })))).rejects.toThrow("price_page_meter_unsupported");
    for (const version of [1, 3]) await expect(submit(maker, submission(code, { version }))).rejects.toThrow("price_page_version_stale");
    for (const effectiveFromDate of [day(0), day(-1)]) {
      await expect(submit(maker, submission(code, { effectiveFromDate }))).rejects.toThrow("price_page_effective_from_invalid");
    }
    // An open-ended previous version has no end to follow.
    await expect(submit(maker, submission(await historicalOpenProduct()))).rejects.toThrow("price_page_effective_from_invalid");
    const pending = await submit(maker, submission(code));
    await expect(submit(dual, submission(code))).rejects.toThrow("price_page_pending_exists");
    await expect(submit(maker2, submission(code, { effectiveFromDate: day(6) }))).rejects.toThrow("price_page_pending_exists");
    expect(await b.platformBillingOperation.count({ where: { kind: "price_publish", request: { path: "$.productCode", equals: code } } })).toBe(2);
    expect(pending.operation.state).toBe("drafted");
  });

  it("approves after one reauthentication, replays the same decision without another and binds the receipt", async () => {
    const code = await approvedProduct();
    const { operation } = await submit(maker, submission(code));
    const detail = await readPriceOperation(a, { actorUserId: checker, operationId: operation.id });
    expect(detail).toMatchObject({ intact: true, mine: false, contentHash: operation.contentHash, firstPrice: false,
      examples: [{ quantity: "1", chargeFen: "13" }, { quantity: "60", chargeFen: "750" }, { quantity: "3600", chargeFen: "45000" }] });
    const reauthenticate = verified();
    const approved = await decide(checker, operation.id, detail.contentHash, { reauthenticate });
    expect(reauthenticate).toHaveBeenCalledTimes(1);
    expect(approved).toMatchObject({ replayed: false, operation: { state: "applied", reviewedByUserId: checker,
      reviewEvidenceRef: `web-review:${operation.id}:approve`, rejectReason: null } });
    const again = verified();
    await expect(decide(checker, operation.id, detail.contentHash, { reauthenticate: again }))
      .resolves.toMatchObject({ replayed: true, operation: { id: operation.id, state: "applied" } });
    expect(again).not.toHaveBeenCalled();
    expect(await auditCount(operation.id)).toBe(2);
    await expect(reject(checker, operation.id, detail.contentHash)).rejects.toThrow("platform_operation_not_pending");
    await expect(decide(dual, operation.id, detail.contentHash)).rejects.toThrow("platform_operation_not_pending");
    const price = await readApprovedBillingPrice(b, { productCode: code, billingEventRef: "event:synthetic-call", meterUnit: "minute",
      at: new Date(midnight(5)), quantity: BigInt(60) });
    expect(price).toMatchObject({ version: 2, operationId: operation.id, chargeFen: BigInt(750), effectiveUntil: new Date(midnight(10)) });
    expect(await versions(code)).toBe(2);
    // The submitter's retry reports what actually happened.
    const clientRequestId = (await b.platformBillingOperation.findUniqueOrThrow({ where: { id: operation.id } })).evidenceRef.slice("web-draft:".length);
    await expect(submit(maker, submission(code, { clientRequestId }))).resolves.toMatchObject({ replayed: true,
      operation: { id: operation.id, state: "applied" } });
  });

  it("refuses before reauthentication: wrong role, own draft, other workspaces' roles, removed checkers and a stale digest", async () => {
    const code = await approvedProduct();
    const own = (await submit(dual, submission(code))).operation;
    const calls = verified();
    await expect(decide(dual, own.id, own.contentHash, { reauthenticate: calls })).rejects.toThrow("platform_operation_self_review_forbidden");
    await expect(decide(dual, own.id, own.contentHash, { decision: "reject", reasonCode: "other", reauthenticate: calls }))
      .rejects.toThrow("platform_operation_self_review_forbidden");
    await expect(decide(maker, own.id, own.contentHash, { reauthenticate: calls })).rejects.toThrow("platform_operation_forbidden");
    for (const actor of [...customers, scoped, inactive, departed, revoked]) {
      await expect(decide(actor, own.id, own.contentHash, { reauthenticate: calls })).rejects.toThrow("platform_operation_forbidden");
    }
    await expect(decide(checker, own.id, "0".repeat(64), { reauthenticate: calls })).rejects.toThrow("price_page_content_mismatch");
    await expect(decide(checker, id("missing"), own.contentHash, { reauthenticate: calls })).rejects.toThrow("platform_operation_unavailable");
    await expect(decide(checker, own.id, own.contentHash, { decision: "reject", reauthenticate: calls }))
      .rejects.toThrow("price_page_input_invalid");
    await expect(decide(checker, own.id, own.contentHash, { reasonCode: "other", reauthenticate: calls })).rejects.toThrow("price_page_input_invalid");
    expect(calls).not.toHaveBeenCalled();
    expect([await stateOf(own.id), await auditCount(own.id), await versions(code)]).toEqual(["drafted", 1, 1]);
    // A failed or missing reauthentication never reaches the core.
    for (const result of ["password_invalid", "rate_limited", "reauthentication_required"] as const) {
      await expect(decide(checker, own.id, own.contentHash, { reauthenticate: async () => result })).rejects.toThrow(result);
    }
    await expect(decide(checker, own.id, own.contentHash, { reauthenticate: async () => { throw new Error("synthetic_reauth_failure"); } }))
      .rejects.toThrow("synthetic_reauth_failure");
    await expect(decidePriceOperation(a, { actorUserId: checker, operationId: own.id, decision: "approve", contentHash: own.contentHash }))
      .rejects.toThrow("reauthentication_required");
    expect([await stateOf(own.id), await auditCount(own.id), await versions(code)]).toEqual(["drafted", 1, 1]);
    const rejected = await reject(checker, own.id, own.contentHash, "duplicate_submission");
    expect(rejected.operation).toMatchObject({ state: "rejected", rejectReason: "duplicate_submission",
      reviewEvidenceRef: `web-review:${own.id}:reject:duplicate_submission` });
    await expect(reject(checker, own.id, own.contentHash, "duplicate_submission")).resolves.toMatchObject({ replayed: true });
    await expect(reject(checker, own.id, "0".repeat(64), "duplicate_submission")).rejects.toThrow("price_page_content_mismatch");
    await expect(reject(checker, own.id, own.contentHash, "other")).rejects.toThrow("platform_operation_not_pending");
    await expect(decide(checker, own.id, own.contentHash)).rejects.toThrow("platform_operation_not_pending");
  });

  it("refuses an approval once the start has passed, in preflight and in the core, and still returns an earlier receipt", async () => {
    const code = await approvedProduct();
    const { operation } = await submit(maker, submission(code));
    const stored = await b.platformBillingOperation.findUniqueOrThrow({ where: { id: operation.id } });
    // One private connection whose clock reads one hour after the start; other clients keep the current DB clock.
    const pastUrl = new URL(url);
    pastUrl.searchParams.set("connection_limit", "1");
    const late = new PrismaClient({ datasources: { db: { url: pastUrl.toString() } } });
    try {
      await late.$executeRaw`SET timestamp = ${Math.floor(Date.parse(midnight(4)) / 1000) + 3600}`;
      const calls = verified();
      await expect(decide(checker, operation.id, operation.contentHash, { client: late, reauthenticate: calls }))
        .rejects.toThrow("price_effective_time_passed");
      expect(calls).not.toHaveBeenCalled();
      await expect(reviewPlatformOperation(late, { actorUserId: checker, evidenceRef: stored.evidenceRef,
        request: stored.request as PlatformOperationRequest, decision: "approve",
        reviewEvidenceRef: `web-review:${operation.id}:approve`, requireFutureEffectiveFrom: true })).rejects.toThrow("price_effective_time_passed");
      expect([await stateOf(operation.id), await auditCount(operation.id), await versions(code)]).toEqual(["drafted", 1, 1]);
      await expect(reject(checker, operation.id, operation.contentHash, "effective_time_passed"))
        .resolves.toMatchObject({ operation: { state: "rejected", rejectReason: "effective_time_passed" } });

      const second = await approvedProduct();
      const pending = (await submit(maker, submission(second))).operation;
      await decide(checker, pending.id, pending.contentHash);
      const retry = verified();
      await expect(decide(checker, pending.id, pending.contentHash, { client: late, reauthenticate: retry }))
        .resolves.toMatchObject({ replayed: true, operation: { id: pending.id, state: "applied" } });
      expect(retry).not.toHaveBeenCalled();
      expect(await auditCount(pending.id)).toBe(2);
    } finally { await late.$disconnect(); }
  });

  it("only rejects an operator draft without an end time, and lets each channel review the other's draft", async () => {
    const code = await approvedProduct();
    const openEnded = operatorPrice(code, 2, midnight(4), null);
    const operation = await a.platformBillingOperation.create({ data: {
      ...normalizePlatformOperation(`operator-ruling:${randomUUID()}`, openEnded),
      workspaceId: reserved, kind: openEnded.kind, draftedByUserId: maker } });
    const listed = (await listPriceOperations(a, { actorUserId: checker })).operations.find(row => row.id === operation.id);
    expect(listed).toMatchObject({ channel: "operator", intact: true, request: { effectiveUntil: null } });
    const calls = verified();
    await expect(decide(checker, operation.id, operation.contentHash, { reauthenticate: calls })).rejects.toThrow("price_page_until_required");
    expect(calls).not.toHaveBeenCalled();
    await expect(reject(checker, operation.id, operation.contentHash, "missing_end_date")).resolves.toMatchObject({ operation: { state: "rejected" } });

    const bounded = operatorPrice(code, 2, midnight(4), midnight(8));
    const drafted = await operatorDraft(bounded);
    await expect(decide(checker, drafted.operation.id, drafted.operation.contentHash)).resolves.toMatchObject({ operation: { state: "applied" } });
    expect(await versions(code)).toBe(2);

    // An operator draft meets the page's window limit too, before any reauthentication; it stays pending and can still be rejected.
    const longCode = await approvedProduct();
    const long = await operatorDraft(operatorPrice(longCode, 2, midnight(4), midnight(5 + 3 * 366)));
    const unused = verified();
    await expect(decide(checker, long.operation.id, long.operation.contentHash, { reauthenticate: unused }))
      .rejects.toThrow("price_page_effective_until_too_far");
    expect(unused).not.toHaveBeenCalled();
    expect([await stateOf(long.operation.id), await auditCount(long.operation.id), await versions(longCode)]).toEqual(["drafted", 1, 1]);
    await expect(reject(checker, long.operation.id, long.operation.contentHash, "wrong_dates")).resolves.toMatchObject({ operation: { state: "rejected" } });

    // A product's first price is only drafted by the operator path, but a checker may approve it here, with a reauthentication.
    const firstCode = product();
    const first = await operatorDraft(operatorPrice(firstCode, 1, midnight(1), midnight(4)));
    const firstPrice = async () => (await readPriceOperation(a, { actorUserId: checker, operationId: first.operation.id })).firstPrice;
    expect(await firstPrice()).toBe(true);
    const reauthenticated = verified();
    await expect(decide(checker, first.operation.id, first.operation.contentHash, { reauthenticate: reauthenticated }))
      .resolves.toMatchObject({ operation: { state: "applied" } });
    expect(reauthenticated).toHaveBeenCalledTimes(1);
    expect(await versions(firstCode)).toBe(1);
    expect(await firstPrice()).toBe(true); // its own approved version is not an earlier one
    // A second draft left over for the same version is no longer the first price.
    const leftover = await operatorDraft(operatorPrice(firstCode, 1, midnight(1), midnight(4)));
    expect((await readPriceOperation(a, { actorUserId: checker, operationId: leftover.operation.id })).firstPrice).toBe(false);

    const other = await approvedProduct();
    const page = (await submit(maker, submission(other))).operation;
    const stored = await b.platformBillingOperation.findUniqueOrThrow({ where: { id: page.id } });
    await expect(operatorReview(stored.request as PlatformOperationRequest, stored.evidenceRef))
      .resolves.toMatchObject({ operation: { state: "applied", reviewEvidenceRef: "review:operator" } });
    expect(await versions(other)).toBe(2);
  });

  it("rolls back overlapping or superseded versions and lets exactly one of two concurrent checkers approve", async () => {
    const open = await historicalOpenProduct();
    const overlap = (await submit(maker, submission(open, { effectiveFromDate: day(6) }))).operation;
    await expect(decide(checker, overlap.id, overlap.contentHash)).rejects.toThrow("price_window_overlap");
    expect([await stateOf(overlap.id), await auditCount(overlap.id), await versions(open)]).toEqual(["drafted", 1, 1]);

    const code = await approvedProduct();
    const page = (await submit(maker, submission(code))).operation;
    const competing = operatorPrice(code, 2, midnight(4), midnight(6));
    const { evidenceRef } = await operatorDraft(competing);
    await operatorReview(competing, evidenceRef);
    await expect(decide(checker, page.id, page.contentHash)).rejects.toThrow("price_version_conflict");
    expect([await stateOf(page.id), await auditCount(page.id), await versions(code)]).toEqual(["drafted", 1, 2]);

    // One checker's double submission from two connections: one decision, one replay of it.
    const twice = await approvedProduct();
    const clicked = (await submit(maker, submission(twice))).operation;
    const both = await Promise.all([a, b].map(client => decide(checker, clicked.id, clicked.contentHash, { client })));
    expect(both.map(result => result.replayed).sort()).toEqual([false, true]);
    expect([await stateOf(clicked.id), await auditCount(clicked.id), await versions(twice)]).toEqual(["applied", 2, 2]);

    const raced = await approvedProduct();
    const pending = (await submit(maker, submission(raced))).operation;
    const results = await Promise.allSettled([[checker, a], [dual, b]].map(([user, client]) =>
      decide(user as string, pending.id, pending.contentHash, { client: client as PrismaClient })));
    expect(results.filter(r => r.status === "fulfilled" && !r.value.replayed)).toHaveLength(1);
    expect(results.filter(r => r.status === "rejected").map(r => (r as PromiseRejectedResult).reason.code)).toEqual(["platform_operation_not_pending"]);
    expect([await stateOf(pending.id), await auditCount(pending.id), await versions(raced)]).toEqual(["applied", 2, 2]);
  });
});
