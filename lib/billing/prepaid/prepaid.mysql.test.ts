import { randomUUID } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { grantPlatformFinanceRole } from "../bank-receipts/bank-receipts";
import { changeCreditFacility, proposeCreditFacility } from "../credit/credit-facilities";
import { postFundsTransactionInTransaction, recomputeFundsProjection } from "../funds/funds-journal";
import { billingPeriodKeys, changeSpendGrant, createSpendGrant } from "../grants/price-grants";
import { bindScope, createPayerAccount, revokeBinding } from "../payer/payer-accounts";
import { draftPlatformOperation, reviewPlatformOperation } from "../platform/platform-operations";
import { readBillingReconciliation } from "../reconciliation";
import * as standard from "../reservations/reservations";
import {
  admitPrepaid, lookupPrepaid, markPrepaidUnknown, releasePrepaid, settlePrepaid,
  type PrepaidAuthority, type PrepaidBound, type PrepaidSubject,
} from "./index";

// Never fall back to the application URL. Check the ephemeral server before writing any fixtures.
const url = process.env.BILLING_MYSQL_DATABASE_URL;
if (process.env.BILLING_MYSQL_REQUIRED === "1" && !url) throw new Error("isolated_billing_database_required");
function isolatedTarget(raw: string) {
  const parsed = new URL(raw);
  const socket = parsed.searchParams.get("socket");
  if (parsed.protocol !== "mysql:" || parsed.searchParams.getAll("socket").length > 1) throw new Error("invalid_target");
  if (socket) {
    if (!/^\/private\/tmp\/helm-billing-mysql\.[A-Za-z0-9]+\/db\.sock$/.test(socket)) throw new Error("invalid_socket");
    const file = lstatSync(socket), directory = statSync(dirname(socket));
    if (!file.isSocket() || file.uid !== process.getuid?.() || directory.uid !== process.getuid?.() ||
        (directory.mode & 0o077) !== 0 || realpathSync(socket) !== socket) throw new Error("invalid_socket_owner");
    return join(dirname(socket), "data");
  }
  if (process.env.GITHUB_ACTIONS !== "true" || !/^[a-f0-9]{12,64}$/.test(process.env.BILLING_MYSQL_CI_CONTAINER ?? "") ||
      parsed.hostname !== "127.0.0.1" || parsed.port !== "3306" || parsed.pathname !== "/helm_caio_p1d_ci") throw new Error("invalid_ci_target");
  return null;
}

describe.skipIf(!url)("prepaid admission on isolated MySQL", () => {
  if (!url) { it.skip("requires an explicit synthetic target", () => {}); return; }
  const suffix = randomUUID().replaceAll("-", "").slice(0, 16);
  const id = (name: string) => `pp-${name}-${suffix}`;
  const [admin, maker, checker] = ["admin", "maker", "checker"].map(id);
  const productCode = id("product");
  const meter = { billingEventRef: "event:synthetic", meterUnit: "document" };
  const service = { type: "SYSTEM", ref: "synthetic-service" } as const;
  const instant = (days: number) => new Date(Date.now() + days * 86_400_000);
  const from = instant(-1), until = instant(5);
  const order = (name: string, quantityLimit = "3") => ({
    operationRef: `work:${name}`, idempotencyKey: `reserve:${name}`, ...meter, quantityLimit,
  });
  const close = (reservationId: string) => ({ reservationId, actionKey: `finish:${reservationId}`, evidenceRef: "proof:synthetic" });
  let db: PrismaClient, other: PrismaClient, priceVersionId: string, estimateId: string;
  let sequence = 0;

  async function user(userId: string, workspaceId: string, role: "OWNER" | "MEMBER") {
    await db.$executeRaw`INSERT INTO User (id,name,email,updatedAt)
      VALUES (${userId},'Synthetic',${`${userId}@example.invalid`},NOW(3))`;
    await db.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt)
      VALUES (${`m-${userId}`},${workspaceId},${userId},${role},'ACTIVE',NOW(3))`;
  }
  async function price(approved: boolean) {
    const request = { kind: "price_publish", productCode: approved ? productCode : id("estimate"), version: 1, ...meter,
      priceLabel: approved ? "approved_billing_price" : "planning_estimate_not_a_quote",
      approvalRef: "approval:synthetic", acceptanceRef: "acceptance:synthetic", unitPriceFenNumerator: "10",
      unitPriceDenominator: "1", effectiveFrom: from.toISOString(), effectiveUntil: until.toISOString() } as const;
    const evidenceRef = `evidence:${request.productCode}`;
    await draftPlatformOperation(db, { actorUserId: maker, evidenceRef, request });
    const { operation } = await reviewPlatformOperation(db, { actorUserId: checker, evidenceRef, request,
      decision: "approve", reviewEvidenceRef: "review:synthetic" });
    if (!operation.resultRef) throw new Error("price_missing");
    return operation.resultRef;
  }

  beforeAll(async () => {
    const directory = isolatedTarget(url);
    db = new PrismaClient({ datasources: { db: { url } } });
    other = new PrismaClient({ datasources: { db: { url } } });
    if (directory) {
      for (const client of [db, other]) {
        const [server] = await client.$queryRaw<Array<{ offline: bigint; dir: string }>>`SELECT @@skip_networking AS offline, @@datadir AS dir`;
        if (Number(server.offline) !== 1 || realpathSync(server.dir) !== realpathSync(directory)) throw new Error("invalid_server");
      }
    }
    const existing = await db.workspace.findUnique({ where: { systemKey: "helm_reserved_primary" } });
    const reserved = existing?.id ?? id("reserved");
    if (!existing) await db.$executeRaw`INSERT INTO Workspace (id,name,slug,workspaceClass,systemKey,updatedAt)
      VALUES (${reserved},'Synthetic reserved',${reserved},'HELM_RESERVED','helm_reserved_primary',NOW(3))`;
    await user(admin, reserved, "OWNER");
    for (const [userId, role] of [[maker, "maker"], [checker, "checker"]] as const) {
      await user(userId, reserved, "MEMBER");
      await grantPlatformFinanceRole(db, { actorUserId: admin, userId, role, evidenceRef: "roster:synthetic" });
    }
    priceVersionId = await price(true);
    estimateId = await price(false);
  });
  afterAll(async () => { await Promise.all([db?.$disconnect(), other?.$disconnect()]); });

  async function setup(wallet: number, limits = [100, 200, 300], estimate = false,
    previous?: { workspaceId: string; userId: string }) {
    const { workspaceId, userId } = previous ?? { workspaceId: id(`ws${++sequence}`), userId: id(`owner${sequence}`) };
    if (!previous) {
      await db.$executeRaw`INSERT INTO Workspace (id,name,slug,updatedAt) VALUES (${workspaceId},'Synthetic',${workspaceId},NOW(3))`;
      await user(userId, workspaceId, "OWNER");
    }
    // Core's enabled payer substrate is workspace-based. The personal policy below is synthetic.
    const { id: payerAccountId } = await createPayerAccount(db, { actorUserId: userId, workspaceId,
      kind: "enterprise_contract", contractSubjectRef: "subject:synthetic" });
    const { id: bindingId } = await bindScope(db, { actorUserId: userId, payerAccountId, expectedPayerVersion: 1,
      scopeKind: "workspace", scopeRef: workspaceId, evidenceRef: "consent:binding" });
    await db.$executeRaw`UPDATE PayerAccount SET billingMode = 'enforce' WHERE id = ${payerAccountId}`;
    if (wallet > 0) await topUp(payerAccountId, wallet);
    const [perChargeLimitFen, dailyLimitFen, monthlyLimitFen] = limits.map(BigInt);
    const { grant } = await createSpendGrant(db, { actorUserId: userId, payerAccountId,
      priceVersionId: estimate ? estimateId : priceVersionId, operationKey: "grant:synthetic", evidenceRef: "consent:grant",
      validFrom: from, validUntil: instant(6), limits: { perChargeLimitFen, dailyLimitFen, monthlyLimitFen } });
    await changeSpendGrant(db, { actorUserId: userId, grantId: grant.id, action: "activate",
      expectedVersion: 1, evidenceRef: "consent:on" });
    const who: PrepaidSubject = { policy: "personal_prepaid", userId, workspaceId, payerAccountId };
    const terms: PrepaidBound = { ...meter, productCode: estimate ? id("estimate") : productCode, quantityLimit: "3",
      triggerKind: "user_initiated", quantityScope: "bounded_operation", coverage: "fixed", priceThrough: instant(1), unreservedUsage: "none" };
    const authority: PrepaidAuthority = { authorize: async () => who, verifyBound: async () => terms };
    return { authority, who, terms, userId, payerAccountId, workspaceId, grantId: grant.id, bindingId };
  }
  async function topUp(payerAccountId: string, amount: number) {
    await db.$transaction(tx => postFundsTransactionInTransaction(tx, { payerAccountId, kind: "topup",
      operationKey: `topup:${randomUUID()}`, actor: service, evidenceRef: "received:synthetic",
      entries: [{ account: "topup_clearing", direction: "debit", amountFen: BigInt(amount) },
        { account: "customer_wallet_available", direction: "credit", amountFen: BigInt(amount) }] }));
  }
  const reject = (code: string) => ({ status: "rejected", code });
  async function hold(authority: PrepaidAuthority, name: string) {
    const result = await admitPrepaid(db, authority, order(name));
    if (result.status !== "admitted") throw new Error(JSON.stringify(result));
    return result.receipt;
  }
  async function conserved(payerAccountId: string, wallet: number) {
    const report = await db.$transaction(tx => recomputeFundsProjection(tx, payerAccountId));
    expect(report.consistent).toBe(true);
    expect(report.accounts.find(a => a.account === "customer_wallet_available")?.journalFen).toBe(BigInt(wallet));
    expect(await db.fundsTransaction.count({ where: { payerAccountId, kind: { in: ["credit_draw", "overdraft_draw"] } } })).toBe(0);
  }

  it("posts only used quantity, frees the remainder and replays the exact charge once", async () => {
    const { authority, payerAccountId, workspaceId, userId } = await setup(30);
    const receipt = await hold(authority, "first");
    expect(receipt).toMatchObject({ scope: "single_reservation", authorizesExecution: false,
      coveredQuantity: "3", capFen: "30", priceVersionId });
    const command = { ...order("first"), ...close(receipt.reservationId), quantityUsed: "2" };
    const paid = await settlePrepaid(db, authority, command);
    expect(paid).toMatchObject({ status: "recorded", state: "settled", charge: { quantityUsed: "2", chargeFen: "20" } });
    expect(await settlePrepaid(db, authority, command)).toEqual(paid);
    expect(await lookupPrepaid(db, authority, order("first"))).toEqual(paid);
    expect(await settlePrepaid(db, authority, { ...command, quantityUsed: "1" })).toEqual(reject("idempotency_conflict"));
    expect(await db.billingCharge.count({ where: { payerAccountId } })).toBe(1);
    expect(await db.budgetBucket.findMany({ where: { payerAccountId } })).toMatchObject(
      [1, 2].map(() => ({ reservedFen: BigInt(0), settledFen: BigInt(20) })));
    const { day } = billingPeriodKeys(new Date(receipt.reservedAt));
    expect(await readBillingReconciliation(db, { workspaceId, userId }, { workspaceId, fromDay: day, toDay: day,
      operationRef: receipt.operationRef })).toMatchObject({ ok: true, rows: [{ reservationId: receipt.reservationId,
        operationCount: 1, evidenceStatus: "posted", charge: { chargeFen: "20" } }] });
    await conserved(payerAccountId, 10);
  });

  it("requires authoritative personal identity, matching scope, and a server-enforceable price and bound", async () => {
    const { authority, who, terms, payerAccountId } = await setup(100);
    const req = order("bound");
    expect(await admitPrepaid(db, { ...authority, authorize: async () => null }, req)).toEqual(reject("prepaid_forbidden"));
    expect(await admitPrepaid(db, { ...authority, verifyBound: async () => null }, req)).toEqual(reject("bound_unverified"));
    for (const bad of [{ policy: "enterprise" }, { userId: maker }, { workspaceId: who.workspaceId.toUpperCase() }]) {
      const invalid = { ...authority, authorize: async () => ({ ...who, ...bad } as PrepaidSubject) };
      expect(await admitPrepaid(db, invalid, req)).toEqual(reject("prepaid_forbidden"));
    }
    for (const bad of [{ quantityLimit: "2" }, { unreservedUsage: "unknown" }, { unreservedUsage: "pending" },
      { quantityScope: undefined }, { quantityScope: "funding_window" }, { triggerKind: "scheduled" },
      { meterUnit: "page" }, { coverage: "estimate" }, { priceThrough: undefined }]) {
      const invalid = { ...authority, verifyBound: async () => ({ ...terms, ...bad } as PrepaidBound) };
      expect(await admitPrepaid(db, invalid, req)).toEqual(reject("bound_unverified"));
    }
    for (const priceThrough of [from, until]) {
      expect(await admitPrepaid(db, { ...authority, verifyBound: async () => ({ ...terms, priceThrough }) }, req))
        .toEqual(reject("price_unverified"));
    }
    const estimate = await setup(100, undefined, true);
    expect(await admitPrepaid(db, estimate.authority, req)).toEqual(reject("price_unverified"));
    expect(await db.billingReservation.count({ where: { payerAccountId: { in: [payerAccountId, estimate.payerAccountId] } } })).toBe(0);
    await conserved(payerAccountId, 100);
  });

  it("admits exactly the affordable bound and blocks partial execution without explicit support", async () => {
    const { authority, terms, payerAccountId } = await setup(29);
    const req = order("cash");
    expect(await admitPrepaid(db, authority, req)).toEqual(reject("insufficient_funds"));
    terms.coverage = "up_to";
    const receipt = await hold(authority, "cash");
    expect(receipt).toMatchObject({ coveredQuantity: "2", capFen: "20", quantityLimit: "3" });
    expect(await admitPrepaid(db, authority, { ...req, quantityLimit: "2" })).toEqual(reject("idempotency_conflict"));
    expect(await settlePrepaid(db, authority, { ...req, ...close(receipt.reservationId), quantityUsed: "3" }))
      .toEqual(reject("quantity_exceeds_reservation"));
    const cancel = { ...req, ...close(receipt.reservationId), reasonCode: "not_executed" as const };
    const released = await releasePrepaid(db, authority, cancel);
    expect(released).toMatchObject({ status: "recorded", state: "released", charge: null });
    expect(await releasePrepaid(db, authority, cancel)).toEqual(released);
    expect(await admitPrepaid(db, authority, req)).toEqual(released);
    await topUp(payerAccountId, 1);
    terms.coverage = "fixed";
    expect(await hold(authority, "next")).toMatchObject({ capFen: "30" });
    await conserved(payerAccountId, 30);
  });

  it("counts held and unknown across orders until evidenced resolution, never releasing on timeout", async () => {
    const { authority, payerAccountId } = await setup(59);
    const receipt = await hold(authority, "busy");
    expect(await admitPrepaid(db, authority, order("more"))).toEqual(reject("insufficient_funds"));
    const unresolved = { ...order("busy"), ...close(receipt.reservationId) };
    const pending = await markPrepaidUnknown(db, authority, unresolved);
    expect(pending).toMatchObject({ status: "recorded", state: "unknown" });
    expect(await markPrepaidUnknown(db, authority, unresolved)).toEqual(pending);
    expect(await lookupPrepaid(db, authority, order("busy"))).toEqual(pending);
    expect(await admitPrepaid(db, authority, order("busy"))).toEqual(pending);
    expect(await admitPrepaid(db, authority, order("more"))).toEqual(reject("insufficient_funds"));
    expect(await releasePrepaid(db, authority, { ...unresolved, reasonCode: "failed" })).toEqual(reject("reservation_state_conflict"));
    expect(await settlePrepaid(db, authority, { ...unresolved, quantityUsed: "2" })).toEqual(reject("reservation_state_conflict"));
    await topUp(payerAccountId, 1);
    expect(await hold(authority, "more")).toMatchObject({ capFen: "30" });
    await conserved(payerAccountId, 60);
  });

  it("keeps the unknown hold in both budgets even when cash covers another full order", async () => {
    const { authority, grantId, payerAccountId } = await setup(100, [30, 59, 100]);
    const { reservationId } = await hold(authority, "uncertain");
    expect(await markPrepaidUnknown(db, authority, { ...order("uncertain"), ...close(reservationId) }))
      .toMatchObject({ status: "recorded", state: "unknown" });
    expect(await admitPrepaid(db, authority, order("next"))).toEqual(reject("limit_exceeded"));
    const buckets = await db.budgetBucket.findMany({ where: { grantId } });
    expect(buckets.map(b => b.periodKind).sort()).toEqual(["day", "month"]);
    for (const bucket of buckets) expect(bucket).toMatchObject({ reservedFen: BigInt(30), settledFen: BigInt(0) });
    await conserved(payerAccountId, 100);
  });

  it("serializes competing orders and never returns two admission receipts for the same request", async () => {
    for (const duplicate of [false, true]) {
      const { authority, payerAccountId } = await setup(30);
      const results = await Promise.all([admitPrepaid(db, authority, order("winner")),
        admitPrepaid(other, authority, order(duplicate ? "winner" : "rival"))]);
      expect(results.map(r => r.status).sort()).toEqual(["admitted", duplicate ? "recorded" : "rejected"]);
      expect(results.filter(r => "receipt" in r)).toHaveLength(1);
      expect(await db.billingReservation.count({ where: { payerAccountId } })).toBe(1);
      await conserved(payerAccountId, 30);
    }
  });

  it("checks per-line, day and month caps including settled and outstanding rows", async () => {
    const line = await setup(100, [29, 90, 100]);
    expect(await admitPrepaid(db, line.authority, order("cap"))).toEqual(reject("limit_exceeded"));
    const day = await setup(100, [30, 59, 100]);
    const proof = await hold(day.authority, "day");
    expect(await admitPrepaid(db, day.authority, order("again"))).toEqual(reject("limit_exceeded"));
    await settlePrepaid(db, day.authority, { ...order("day"), ...close(proof.reservationId), quantityUsed: "3" });
    day.terms.coverage = "up_to";
    expect(await hold(day.authority, "again")).toMatchObject({ coveredQuantity: "2", capFen: "20" });
    await conserved(day.payerAccountId, 70);

    // Tick the database session to another day of the same month. Use a fresh single-connection
    // client so neither the fixed clock nor the previous day's budget leaks to another case.
    const month = await setup(100, [30, 30, 59]);
    const clock = new PrismaClient({ datasources: { db: { url: `${url}${url.includes("?") ? "&" : "?"}connection_limit=1` } } });
    try {
      // Pick two future days guaranteed to be in the same billing month.
      const next = +instant(1);
      const monthOf = (ms: number) => new Date(ms + 8 * 3600_000).getUTCMonth();
      const first = monthOf(next) === monthOf(next + 86_400_000) ? next : next + 86_400_000;
      month.terms.priceThrough = instant(4);
      await clock.$executeRaw`SET timestamp = ${Math.floor(first / 1000)}`;
      expect(await admitPrepaid(clock, month.authority, order("month"))).toMatchObject({ status: "admitted" });
      await clock.$executeRaw`SET timestamp = ${Math.floor(first / 1000) + 86_400}`;
      expect(await admitPrepaid(clock, month.authority, order("newday"))).toEqual(reject("limit_exceeded"));
    } finally { await clock.$disconnect(); }
  });

  it("prevents cross-workspace reading or resolution, even for the same business number", async () => {
    const a = await setup(30), b = await setup(30);
    const req = order("common");
    const one = await hold(a.authority, "common");
    expect(await lookupPrepaid(db, b.authority, req)).toEqual({ status: "unknown", code: "not_confirmed" });
    const two = await hold(b.authority, "common");
    expect(two.reservationId).not.toBe(one.reservationId);
    const stolen = { ...req, ...close(one.reservationId) };
    expect(await settlePrepaid(db, b.authority, { ...stolen, quantityUsed: "1" })).toEqual(reject("reservation_state_conflict"));
    expect(await releasePrepaid(db, b.authority, { ...stolen, reasonCode: "failed" })).toEqual(reject("reservation_state_conflict"));
    const swapped = { ...a.authority, authorize: async () => ({ ...a.who, payerAccountId: b.payerAccountId }) };
    expect(await admitPrepaid(db, swapped, order("bad"))).toEqual(reject("prepaid_forbidden"));
    await conserved(a.payerAccountId, 30);
    await conserved(b.payerAccountId, 30);
  });

  it("does not re-authorize on replay after revocation, preserving original resolution", async () => {
    const { authority, userId, grantId, bindingId, payerAccountId } = await setup(100);
    const receipt = await hold(authority, "before");
    await changeSpendGrant(db, { actorUserId: userId, grantId, action: "revoke", expectedVersion: 2, evidenceRef: "consent:off" });
    expect(await admitPrepaid(db, authority, order("after"))).toEqual(reject("grant_not_active"));
    await revokeBinding(db, { actorUserId: userId, bindingId, expectedVersion: 1, evidenceRef: "consent:off" });
    expect((await admitPrepaid(db, authority, order("after"))).status).toBe("rejected");
    expect(await admitPrepaid(db, authority, order("before"))).toMatchObject({ status: "recorded", state: "held" });
    expect(await admitPrepaid(db, authority, { ...order("before"), idempotencyKey: "changed-key" })).toEqual(reject("idempotency_conflict"));
    expect(await admitPrepaid(db, authority, { ...order("before"), operationRef: "another" })).toEqual(reject("idempotency_conflict"));
    expect(await settlePrepaid(db, authority, { ...order("before"), ...close(receipt.reservationId), quantityUsed: "1" }))
      .toMatchObject({ status: "recorded", state: "settled" });
    await db.$executeRaw`UPDATE Membership SET status = 'INACTIVE' WHERE userId = ${userId}`;
    expect(await lookupPrepaid(db, authority, order("before"))).toEqual(reject("prepaid_forbidden"));
    await conserved(payerAccountId, 90);
  });

  it("requires a real transaction and rejects mode or post-delivery overrides before writing", async () => {
    const { workspaceId, payerAccountId, grantId } = await setup(30);
    const request = { ...meter, operationRef: "work:invalid", idempotencyKey: "reserve:invalid",
      subjectScope: { kind: "workspace", workspaceId }, payerRef: payerAccountId, grantId, priceVersionId, quantity: "3" } as const;
    await expect(standard.reserveStandardInTransaction(db, service, request)).rejects.toMatchObject({ code: "request_invalid" });
    for (const override of [{ admission: "post_delivery" }, { expectedMode: "shadow" }]) {
      const invalid = { ...request, ...override };
      await expect(db.$transaction(tx => standard.reserveStandardInTransaction(tx, service, invalid),
        { isolationLevel: "ReadCommitted" })).rejects.toMatchObject({ code: "request_invalid" });
    }
    expect(await db.billingReservation.count({ where: { payerAccountId } })).toBe(0);
    expect(await db.budgetBucket.count({ where: { payerAccountId } })).toBe(0);
    await conserved(payerAccountId, 30);
  });

  it("rolls a completed standard hold and both buckets back if verification fails before commit", async () => {
    const { authority, payerAccountId } = await setup(30);
    const actual = standard.reserveStandardInTransaction;
    const original = vi.spyOn(standard, "reserveStandardInTransaction").mockImplementationOnce(async (...args) => {
      const row = await actual(...args);
      return { ...row, reservationId: "unexpected" };
    });
    try {
      expect(await admitPrepaid(db, authority, order("rollback"))).toEqual(reject("reservation_state_conflict"));
    } finally { original.mockRestore(); }
    expect(await db.billingReservation.count({ where: { payerAccountId } })).toBe(0);
    expect(await db.budgetBucket.count({ where: { payerAccountId } })).toBe(0);
    expect(await hold(authority, "rollback")).toMatchObject({ capFen: "30" });
    await conserved(payerAccountId, 30);
  });

  it("returns unknown on a lost commit acknowledgement and recovers only the original record", async () => {
    const { authority, payerAccountId } = await setup(60);
    const req = order("lost");
    const lost = new Proxy(db, { get(client, key, receiver) {
      if (key !== "$transaction") return Reflect.get(client, key, receiver);
      return async (...args: Parameters<typeof db.$transaction>) => {
        await client.$transaction(...args);
        throw new Error("synthetic_lost_response");
      };
    } });
    expect(await admitPrepaid(lost, authority, req)).toEqual({ status: "unknown", code: "core_unavailable" });
    const found = await lookupPrepaid(other, authority, req);
    if (found.status !== "recorded") throw new Error("missing_original_hold");
    expect(found.state).toBe("held");
    expect(await admitPrepaid(db, authority, req)).toEqual(found);
    const command = { ...req, ...close(found.reservationId), quantityUsed: "1" };
    expect(await settlePrepaid(lost, authority, command)).toEqual({ status: "unknown", code: "core_unavailable" });
    expect(await lookupPrepaid(other, authority, req)).toMatchObject({ status: "recorded", state: "settled", charge: { chargeFen: "10" } });
    expect(await db.billingReservation.count({ where: { payerAccountId } })).toBe(1);
    expect(await db.billingCharge.count({ where: { payerAccountId } })).toBe(1);
    await conserved(payerAccountId, 50);
  });

  async function credit(payerAccountId: string) {
    const { facility } = await proposeCreditFacility(db, { actorUserId: maker, payerAccountId, limitFen: BigInt(100),
      validUntil: null, operationKey: "credit:synthetic", evidenceRef: "approval:synthetic" });
    await changeCreditFacility(db, { actorUserId: checker, facilityId: facility.id, action: "approve",
      expectedVersion: 1, evidenceRef: "review:approve" });
    await changeCreditFacility(db, { actorUserId: maker, facilityId: facility.id, action: "activate",
      expectedVersion: 2, evidenceRef: "review:activate" });
  }

  it("keeps a corrected shortfall held even if credit becomes available, with no draw or charge", async () => {
    const { authority, payerAccountId } = await setup(30);
    const receipt = await hold(authority, "correct");
    await reduceWallet(payerAccountId, 1);
    const cmd = { ...order("correct"), ...close(receipt.reservationId), quantityUsed: "3" };
    expect(await settlePrepaid(db, authority, cmd)).toEqual(reject("insufficient_funds"));
    await credit(payerAccountId);
    expect(await settlePrepaid(db, authority, cmd)).toEqual(reject("credit_not_allowed"));
    expect(await admitPrepaid(db, authority, order("more"))).toEqual(reject("credit_not_allowed"));
    expect(await lookupPrepaid(db, authority, order("correct"))).toMatchObject({ status: "recorded", state: "held", charge: null });
    await conserved(payerAccountId, 29);
  });

  it("blocks post-delivery and caller-chosen funding, and leaves the existing enterprise path unchanged", async () => {
    const { authority, workspaceId, payerAccountId, grantId } = await setup(0);
    const req = order("delivered");
    for (const forged of [{ admission: "post_delivery" }, { payerRef: payerAccountId }, { grantId }, { priceVersionId },
      { userId: maker }, { mode: "shadow" }, { credit: true }, { quantityLimit: "unbounded" }, { quantityLimit: "0" }]) {
      expect(await admitPrepaid(db, authority, { ...req, ...forged })).toEqual(reject("request_invalid"));
    }
    expect(await admitPrepaid(db, authority, req)).toEqual(reject("insufficient_funds"));
    await credit(payerAccountId);
    expect(await admitPrepaid(db, authority, req)).toEqual(reject("credit_not_allowed"));
    await conserved(payerAccountId, 0);
    const enterprise = await standard.reserve(db, service, { ...meter, operationRef: req.operationRef, idempotencyKey: req.idempotencyKey,
      subjectScope: { kind: "workspace", workspaceId }, payerRef: payerAccountId, grantId, priceVersionId,
      expectedMode: "enforce", admission: "post_delivery", quantity: "11" });
    expect(enterprise).toMatchObject({ ok: false, code: "limit_exceeded" });
    const delivered = await standard.reserve(db, service, { ...meter, operationRef: req.operationRef, idempotencyKey: req.idempotencyKey,
      subjectScope: { kind: "workspace", workspaceId }, payerRef: payerAccountId, grantId, priceVersionId,
      expectedMode: "enforce", admission: "post_delivery", quantity: "3" });
    if (!delivered.ok) throw new Error(delivered.code);
    const cmd = { ...req, ...close(delivered.reservationId), quantityUsed: "3" };
    expect(await settlePrepaid(db, authority, cmd)).toEqual(reject("idempotency_conflict"));
    expect(await standard.settle(db, service, { ...cmd, idempotencyKey: cmd.actionKey })).toMatchObject({ ok: true, chargeFen: "30" });
    expect(await db.fundsTransaction.count({ where: { payerAccountId, kind: "credit_draw" } })).toBe(1);
  });

  it("rejects non-enforcing, shared and overdraft-enabled payer configurations", async () => {
    const { authority, payerAccountId, userId } = await setup(100);
    for (const mode of ["shadow", "off"]) {
      await db.$executeRaw`UPDATE PayerAccount SET billingMode = ${mode} WHERE id = ${payerAccountId}`;
      expect(await admitPrepaid(db, authority, order(mode))).toEqual(reject(mode === "off" ? "billing_mode_off" : "mode_mismatch"));
    }
    await db.$executeRaw`UPDATE PayerAccount SET billingMode = 'enforce', overdraftLimitFen = 1 WHERE id = ${payerAccountId}`;
    expect(await admitPrepaid(db, authority, order("overdraft"))).toEqual(reject("credit_not_allowed"));
    await db.$executeRaw`UPDATE PayerAccount SET overdraftLimitFen = 0 WHERE id = ${payerAccountId}`;
    const second = id("other-scope");
    await db.$executeRaw`INSERT INTO Workspace (id,name,slug,updatedAt) VALUES (${second},'Synthetic',${second},NOW(3))`;
    await db.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt)
      VALUES (${`m-${second}`},${second},${userId},'OWNER','ACTIVE',NOW(3))`;
    await bindScope(db, { actorUserId: userId, payerAccountId, expectedPayerVersion: 2,
      scopeKind: "workspace", scopeRef: second, evidenceRef: "consent:second" });
    expect(await admitPrepaid(db, authority, order("shared"))).toEqual(reject("prepaid_forbidden"));
    expect(await db.billingReservation.count({ where: { payerAccountId } })).toBe(0);
    await conserved(payerAccountId, 100);
  });

  it("serializes settle versus release, permitting exactly one terminal effect", async () => {
    const { authority, payerAccountId } = await setup(30);
    const receipt = await hold(authority, "race");
    const command = { ...order("race"), ...close(receipt.reservationId) };
    const results = await Promise.all([settlePrepaid(db, authority, { ...command, quantityUsed: "2" }),
      releasePrepaid(other, authority, { ...command, reasonCode: "failed" })]);
    expect(results.map(r => r.status).sort()).toEqual(["recorded", "rejected"]);
    const original = await lookupPrepaid(db, authority, order("race"));
    expect(original).toEqual(results.find(r => r.status === "recorded"));
    if (original.status !== "recorded") throw new Error("missing_resolution");
    expect(["settled", "released"]).toContain(original.state);
    await conserved(payerAccountId, original.state === "released" ? 30 : 10);
  });
  async function reduceWallet(payerAccountId: string, amount: number) {
    await db.$transaction(tx => postFundsTransactionInTransaction(tx, { payerAccountId, kind: "correction",
      operationKey: "correct:synthetic", actor: service, evidenceRef: "correction:synthetic", entries: [
        { account: "customer_wallet_available", direction: "debit", amountFen: BigInt(amount) },
        { account: "correction_suspense", direction: "credit", amountFen: BigInt(amount) }] }));
  }

  it("recovers a frozen payer after rebinding even when the new payer legitimately reuses a key", async () => {
    const a = await setup(30);
    const req = order("original");
    const first = await hold(a.authority, "original");
    await revokeBinding(db, { actorUserId: a.userId, bindingId: a.bindingId, expectedVersion: 1, evidenceRef: "consent:move" });
    const b = await setup(30, undefined, false, a);
    expect(await admitPrepaid(db, b.authority, req)).toEqual(reject("idempotency_conflict"));
    expect(await admitPrepaid(db, b.authority, { ...req, idempotencyKey: "different-key" })).toEqual(reject("idempotency_conflict"));
    expect(await admitPrepaid(db, b.authority, { ...req, operationRef: "other" })).toEqual(reject("idempotency_conflict"));
    const enterprise = await standard.reserve(db, service, { ...meter, operationRef: "unrelated", idempotencyKey: req.idempotencyKey,
      subjectScope: { kind: "workspace", workspaceId: a.workspaceId }, payerRef: b.payerAccountId, grantId: b.grantId,
      priceVersionId, expectedMode: "enforce", quantity: "1" });
    expect(enterprise.ok).toBe(true);
    const original = await lookupPrepaid(db, a.authority, req);
    expect(original).toMatchObject({ status: "recorded", state: "held", reservationId: first.reservationId });
    expect(await admitPrepaid(db, a.authority, req)).toEqual(original);
    expect(await settlePrepaid(db, a.authority, { ...req, ...close(first.reservationId), quantityUsed: "1" }))
      .toMatchObject({ status: "recorded", state: "settled", reservationId: first.reservationId });
    await conserved(a.payerAccountId, 20);
    await conserved(b.payerAccountId, 30);
  });
  it("protects other holds but accepts a partial charge covered after a cash correction", async () => {
    const a = await setup(30);
    const first = await hold(a.authority, "corrected");
    await reduceWallet(a.payerAccountId, 1);
    const cmd = { ...order("corrected"), ...close(first.reservationId), quantityUsed: "2" };
    expect(await settlePrepaid(db, a.authority, { ...cmd, quantityUsed: "3" })).toEqual(reject("insufficient_funds"));
    expect(await settlePrepaid(db, a.authority, cmd)).toMatchObject({ status: "recorded", charge: { chargeFen: "20" } });
    await conserved(a.payerAccountId, 9);

    const b = await setup(60);
    const current = await hold(b.authority, "partial");
    await hold(b.authority, "protected");
    await reduceWallet(b.payerAccountId, 11);
    const second = { ...order("partial"), ...close(current.reservationId), quantityUsed: "2" };
    expect(await settlePrepaid(db, b.authority, second)).toEqual(reject("insufficient_funds"));
    await topUp(b.payerAccountId, 1);
    expect(await settlePrepaid(db, b.authority, second)).toMatchObject({ status: "recorded", charge: { chargeFen: "20" } });
    expect(await lookupPrepaid(db, b.authority, order("protected"))).toMatchObject({ status: "recorded", state: "held" });
    await conserved(b.payerAccountId, 30);
  });

  it("withholds a mismatched charge summary even if the reservation id matches", async () => {
    const { authority } = await setup(30);
    const req = order("summary");
    const { reservationId } = await hold(authority, "summary");
    const cmd = { ...req, ...close(reservationId), quantityUsed: "2" };
    expect(await settlePrepaid(db, authority, cmd)).toMatchObject({ status: "recorded", state: "settled" });
    // Fault injection only on the read. The underlying immutable rows stay intact.
    for (const change of [{ payerAccountId: "other" }, { operationRef: "other" }, { priceVersionId: "other" },
      { grantId: "other" }, { quantity: BigInt(4) }, { chargeFen: BigInt(19) }]) {
      const mismatch = db.$extends({ query: { billingCharge: {
        async findUnique({ args, query }) {
          const actual = await query(args);
          return actual && { ...actual, ...change };
        },
      } } });
      expect(await lookupPrepaid(mismatch as unknown as PrismaClient, authority, req))
        .toEqual({ status: "unknown", code: "core_unavailable" });
    }
    expect(await lookupPrepaid(db, authority, req)).toMatchObject({ status: "recorded", charge: { chargeFen: "20" } });
  });
});
