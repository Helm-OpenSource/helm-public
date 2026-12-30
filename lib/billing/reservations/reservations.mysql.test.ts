import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { grantPlatformFinanceRole } from "../bank-receipts/bank-receipts";
import { changeCreditFacility, drawCreditShortfallInTransaction, proposeCreditFacility } from "../credit/credit-facilities";
import { postFundsTransactionInTransaction, postSettleChargeFundsInTransaction, recomputeFundsProjection,
  reverseFundsTransactionInTransaction } from "../funds/funds-journal";
import { changeSpendGrant, createSpendGrant, publishPriceVersion } from "../grants/price-grants";
import { bindScope, createPayerAccount, revokeBinding } from "../payer/payer-accounts";
import { readPayerBalanceSummaries } from "../balance/balance-status";
import { readSettlementMovement } from "../reconciliation/movement";
import { readBillingReconciliation, type BillingOwnershipResolver, type BillingReconciliationQuery } from "../reconciliation";
import { draftPlatformOperation, reviewPlatformOperation } from "../platform/platform-operations";
import { markUnknown as markUnknownSpend, quote as quoteSpend, release as releaseSpend, type ReleaseReasonCode, reserve as reserveSpend,
  resolveUnknown as resolveSpend, settleInTransaction, settle as settleSpend } from "./reservations";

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
      !["/helm_caio_p1d_ci", "/helm_billing_rollback_ci"].includes(parsed.pathname)) throw new Error("ephemeral_ci_target_invalid");
  return null;
}

describe.skipIf(!url)("budget buckets and reservations against MySQL", () => {
  if (!url) { it.skip("requires an explicit synthetic target", () => {}); return; }
  const run = randomUUID().replaceAll("-", "").slice(0, 16);
  const ws = `resv-ws-${run}`, qws = `resv-qws-${run}`, owner = `resv-owner-${run}`;
  const [admin, maker, checker] = ["admin", "maker", "checker"].map(role => `resv-${role}-${run}`);
  const fen = (value: number) => BigInt(value);
  const service = { type: "SYSTEM" as const, ref: "synthetic-metering" };
  // 2026-11-30 23:59:59.900 in Asia/Shanghai; the next instants below fall on 12-01.
  const lateNov = new Date("2026-11-30T15:59:59.900Z"), earlyDec = new Date("2026-11-30T16:00:00.100Z"), midNov = new Date("2026-11-20T04:00:00Z");
  let a: PrismaClient, priceId = "", cheapId = "", unitId = "";
  beforeAll(async () => {
    const datadir = assertIsolatedTarget(url);
    a = new PrismaClient({ datasources: { db: { url } } });
    if (datadir) {
      const [server] = await a.$queryRaw<Array<{ offline: bigint; directory: string }>>`SELECT @@skip_networking AS offline, @@datadir AS directory`;
      if (Number(server?.offline) !== 1 || realpathSync(server.directory) !== realpathSync(datadir)) throw new Error("synthetic_server_identity_invalid");
    }
    await a.$executeRaw`INSERT INTO Workspace (id,name,slug,updatedAt) VALUES (${ws},'Synthetic reservations',${ws},NOW(3))`;
    await a.$executeRaw`INSERT INTO User (id,name,email,updatedAt) VALUES (${owner},'Synthetic',${`${owner}@example.invalid`},NOW(3))`;
    await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt) VALUES (${`m-${owner}`},${ws},${owner},'OWNER','ACTIVE',NOW(3))`;
    await a.$executeRaw`INSERT INTO Workspace (id,name,slug,updatedAt) VALUES (${qws},'Synthetic quote',${qws},NOW(3))`;
    await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt) VALUES (${`mq-${owner}`},${qws},${owner},'OWNER','ACTIVE',NOW(3))`;
    // Platform finance maker and checker (S2-c / S3-e) for credit facilities, in the reserved workspace.
    const existing = await a.workspace.findUnique({ where: { systemKey: "helm_reserved_primary" }, select: { id: true } });
    const reserved = existing?.id ?? `resv-reserved-${run}`;
    if (!existing) await a.$executeRaw`INSERT INTO Workspace (id,name,slug,workspaceClass,systemKey,updatedAt)
      VALUES (${reserved},'Synthetic reserved',${reserved},'HELM_RESERVED','helm_reserved_primary',NOW(3))`;
    for (const [userId, role] of [[admin, "OWNER"], [maker, "MEMBER"], [checker, "MEMBER"]]) {
      await a.$executeRaw`INSERT INTO User (id,name,email,updatedAt) VALUES (${userId},'Synthetic',${`${userId}@example.invalid`},NOW(3))`;
      await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt) VALUES (${`m-${userId}`},${reserved},${userId},${role},'ACTIVE',NOW(3))`;
    }
    for (const [userId, role] of [[maker, "maker"], [checker, "checker"]] as const) {
      await grantPlatformFinanceRole(a, { actorUserId: admin, userId, role, evidenceRef: "approval:finance-roster" });
    }
    const publish = (code: string, numerator: number, denominator: number) => publishPriceVersion(a, {
      actor: { type: "SYSTEM", ref: "synthetic-catalog" }, productCode: `synthetic.${code}${run}`, version: 1, meterUnit: "document",
      billingEventRef: "service-billing-event-v1:synthetic", acceptanceRef: "acceptance:synthetic", scopeKind: "workspace",
      unitPriceFenNumerator: fen(numerator), unitPriceDenominator: fen(denominator), effectiveFrom: new Date("2026-11-01T00:00:00Z"),
      effectiveUntil: null, approvalRef: "approval:synthetic" });
    priceId = (await publish("r", 100, 1)).priceVersion.id; // 100 fen per document
    unitId = (await publish("u", 1, 1)).priceVersion.id;
    cheapId = (await publish("c", 1, 3)).priceVersion.id; // 1/3 fen per document
  });
  // Entry points run their own transactions; one-connection clients with a pinned session clock stand in for database time.
  const clocks = new Map<string, Promise<PrismaClient>>();
  const clocked = (at: Date, lane: number) => clocks.get(`${+at}:${lane}`) ?? clocks.set(`${+at}:${lane}`, (async () => {
    const client = new PrismaClient({ datasources: { db: { url: `${url}${url.includes("?") ? "&" : "?"}connection_limit=1` } } });
    await client.$executeRawUnsafe(`SET timestamp = ${(+at / 1000).toFixed(3)}`); return client; })()).get(`${+at}:${lane}`)!; // fixed dates
  afterAll(async () => { await Promise.all([a?.$disconnect(), ...[...clocks.values()].map(async c => (await c).$disconnect())]); });

  let workspaces = 0;
  const workspace = async () => {
    const id = `resv-sw-${run}-${++workspaces}`;
    await a.$executeRaw`INSERT INTO Workspace (id,name,slug,updatedAt) VALUES (${id},'Synthetic subject',${id},NOW(3))`;
    await a.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt) VALUES (${`m-${id}`},${id},${owner},'OWNER','ACTIVE',NOW(3))`;
    return id;
  };
  /** A payer governed by `ws` and bound to a fresh workspace of its own: reserve requires the subject's binding to name it. */
  async function setup(mode: "shadow" | "enforce", walletFen: number, limits = [500, 1000, 3000], price = () => priceId) {
    const workspaceId = await workspace();
    const account = await createPayerAccount(a, { actorUserId: owner, workspaceId: ws, kind: "enterprise_contract", contractSubjectRef: "subject-resv" });
    const binding = await bindScope(a, { actorUserId: owner, payerAccountId: account.id, expectedPayerVersion: 1, scopeKind: "workspace",
      scopeRef: workspaceId, evidenceRef: "consent:bind" });
    await a.$executeRaw`UPDATE PayerAccount SET billingMode = ${mode} WHERE id = ${account.id}`; // no mode API yet
    if (walletFen > 0) await a.$transaction(tx => postFundsTransactionInTransaction(tx, { payerAccountId: account.id, kind: "topup", operationKey: `topup:${account.id}`,
      actor: service, evidenceRef: "verified-payment:synthetic", entries: [{ account: "topup_clearing", direction: "debit", amountFen: fen(walletFen) },
        { account: "customer_wallet_available", direction: "credit", amountFen: fen(walletFen) }] }));
    const [per, day, month] = limits.map(fen);
    const { grant } = await createSpendGrant(a, { actorUserId: owner, payerAccountId: account.id, priceVersionId: price(),
      operationKey: "grant:resv", evidenceRef: "consent:synthetic", validFrom: new Date("2026-11-01T00:00:00Z"),
      validUntil: new Date("2027-02-01T00:00:00Z"), limits: { perChargeLimitFen: per, dailyLimitFen: day, monthlyLimitFen: month } });
    // Activated on the pinned clock: activation refuses at or after validUntil (2027-02-01), which the wall clock will pass.
    await changeSpendGrant(await clocked(midNov, 0), { actorUserId: owner, grantId: grant.id, expectedVersion: 1, action: "activate", evidenceRef: "consent:on" });
    return { payerAccountId: account.id, grantId: grant.id, workspaceId, bindingId: binding.id };
  }
  type Ids = Awaited<ReturnType<typeof setup>>;
  const reserve = async (ids: Pick<Ids, "payerAccountId" | "grantId" | "workspaceId">, key: string, quantity: number, lane = 0, at = lateNov,
    priceVersionId = priceId, operationRef = `ref:${key}`) =>
    reserveSpend(await clocked(at, lane), service, { idempotencyKey: `idem:${key}`, operationRef,
      subjectScope: { kind: "workspace", workspaceId: ids.workspaceId }, payerRef: ids.payerAccountId,
      grantId: ids.grantId, priceVersionId, billingEventRef: "service-billing-event-v1:synthetic", meterUnit: "document", quantity: String(quantity) });
  const held = async (ids: Ids, key: string, quantity: number, lane = 0, at = lateNov) => {
    const result = await reserve(ids, key, quantity, lane, at); if (!result.ok) throw new Error(JSON.stringify(result)); return result; };
  const refOf = async (id: string) => (await a.billingReservation.findUniqueOrThrow({ where: { id } })).operationRef;
  const release = async (reservationId: string, key: string, reasonCode: ReleaseReasonCode = "failed", evidenceRef = "claim:failed", lane = 0, operationRef?: string) =>
    releaseSpend(await clocked(earlyDec, lane), service, { idempotencyKey: `idem:${key}`, reservationId, operationRef: operationRef ?? await refOf(reservationId), reasonCode, evidenceRef });
  const unknown = async (reservationId: string, key: string, evidenceRef = "claim:timeout") =>
    markUnknownSpend(await clocked(earlyDec, 0), service, { idempotencyKey: `idem:${key}`, reservationId, evidenceRef, operationRef: await refOf(reservationId) });
  const rejected = (code: string) => ({ ok: false, code });
  const buckets = (ids: Ids, billingMode: "shadow" | "enforce" = "enforce") => a.budgetBucket.findMany({ where: { grantId: ids.grantId, billingMode }, orderBy: [{ periodKind: "asc" }, { periodKey: "asc" }],
    select: { periodKind: true, periodKey: true, reservedFen: true, settledFen: true } });
  const counted = (reserved: number) => [{ periodKind: "day", periodKey: "2026-11-30", reservedFen: fen(reserved), settledFen: fen(0) },
    { periodKind: "month", periodKey: "2026-11", reservedFen: fen(reserved), settledFen: fen(0) }];

  it("freezes database time, period keys, price and cap; replays the key and refuses other content", async () => {
    const ids = await setup("enforce", 1000);
    const price = await a.billingPriceVersion.findUniqueOrThrow({ where: { id: priceId } });
    const first = await held(ids, "op:1", 3);
    expect(first).toMatchObject({ ok: true, mode: "enforce", state: "held", capFen: "300", priceContentHash: price.contentHash,
      periodKeys: { day: "2026-11-30", month: "2026-11" } });
    const id = first.reservationId;
    expect(await a.billingReservation.findUniqueOrThrow({ where: { id } })).toMatchObject({ reservedAt: lateNov, quantity: fen(3),
      chargeFen: fen(300), grantVersion: 2, createdBy: "SYSTEM:synthetic-metering" });
    expect(await reserve(ids, "op:1", 3, 1, earlyDec)).toEqual(first); // replay on another day keeps the frozen keys
    expect(await reserve(ids, "op:1", 4)).toEqual(rejected("idempotency_conflict"));
    expect(await reserve(ids, "op:other", 3, 0, lateNov, priceId, "ref:op:1")).toEqual(rejected("idempotency_conflict")); // one per operationRef
    expect(await buckets(ids)).toEqual(counted(300));
    await expect(a.$executeRaw`UPDATE BillingReservation SET chargeFen = 1, state = 'released', releaseReason = 'failed', resolutionKey = 'x', resolutionEvidenceRef = 'x', resolvedBy = 'x', resolvedAt = NOW(3), version = version + 1 WHERE id = ${id}`).rejects.toThrow(/billing_reservation_snapshot_immutable/);
    await expect(a.$executeRaw`UPDATE BillingReservation SET dayKey = '2026-12-01', state = 'unknown', unknownKey = 'x', unknownEvidenceRef = 'x', unknownAt = NOW(3), version = version + 1 WHERE id = ${id}`).rejects.toThrow(/billing_reservation_snapshot_immutable/);
    await expect(a.$executeRaw`DELETE FROM BillingReservation WHERE id = ${id}`).rejects.toThrow(/billing_reservation_retained/);
    await expect(a.$executeRaw`UPDATE BudgetBucket SET reservedFen = 0 WHERE grantId = ${ids.grantId}`).rejects.toThrow(/budget_bucket_identity_immutable/);
    await expect(a.$executeRaw`DELETE FROM BudgetBucket WHERE grantId = ${ids.grantId}`).rejects.toThrow(/budget_bucket_retained/);
  });
  it("counts held fen against daily and monthly limits and fails closed with no partial write", async () => {
    const ids = await setup("enforce", 100000, [500, 800, 1000]);
    await held(ids, "op:a", 5);
    expect(await reserve(ids, "op:b", 4)).toEqual(rejected("limit_exceeded")); // 500 held + 400 > 800 daily
    await held(ids, "op:c", 3);
    expect(await reserve(ids, "op:d", 3, 0, midNov)).toEqual(rejected("limit_exceeded")); // other day, same month: 800 + 300 > 1000
    expect(await reserve(ids, "op:e", 6)).toEqual(rejected("limit_exceeded")); // per charge
    expect(await buckets(ids)).toEqual(counted(800));
    expect(await a.billingReservation.count({ where: { grantId: ids.grantId } })).toBe(2);
  });
  it("needs enforce wallet balance net of open holds; shadow runs the lifecycle without money; zero-fen and off refuse", async () => {
    const ids = await setup("enforce", 500);
    await held(ids, "op:1", 3);
    expect(await reserve(ids, "op:2", 3)).toEqual(rejected("insufficient_funds")); // 500 - 300 held < 300
    await held(ids, "op:2", 2); // a rejected request never consumes its idempotencyKey
    expect(await buckets(ids)).toEqual(counted(500));
    expect(await reserve(await setup("enforce", 0), "op:x", 1)).toEqual(rejected("insufficient_funds"));
    const shadow = await setup("shadow", 0);
    const price = await a.billingPriceVersion.findUniqueOrThrow({ where: { id: priceId } });
    const quoted = await held(shadow, "op:s", 4); // no wallet needed
    expect(quoted).toMatchObject({ ok: true, mode: "shadow", state: "held", capFen: "400", wouldChargeFen: "400", priceContentHash: price.contentHash });
    expect(await reserve(shadow, "op:s2", 6)).toEqual(rejected("limit_exceeded")); // shadow still evaluates the grant limits
    expect(await buckets(shadow, "shadow")).toEqual(counted(400));
    expect(await buckets(shadow)).toEqual([]); // shadow counters never consume enforce limits
    expect(await release(quoted.reservationId, "rel:s", "partial_unusable")).toEqual({ ok: true, state: "released" });
    expect(await buckets(shadow, "shadow")).toEqual(counted(0));
    expect(await a.fundsTransaction.count({ where: { payerAccountId: shadow.payerAccountId } })).toBe(0);
    expect(await reserve(await setup("shadow", 0, undefined, () => cheapId), "op:z", 1, 0, lateNov, cheapId)).toEqual(rejected("grant_charge_zero"));
    await a.$executeRaw`UPDATE PayerAccount SET billingMode = 'off' WHERE id = ${shadow.payerAccountId}`;
    expect(await reserve(shadow, "op:off", 1)).toEqual(rejected("billing_mode_off"));
    expect(await reserve(ids, "op:bad", 0)).toEqual(rejected("request_invalid"));
  });
  it("releases into the frozen periods only, replays, and keeps released terminal", async () => {
    const ids = await setup("enforce", 1000, [1000, 1000, 3000]);
    const { reservationId } = await held(ids, "op:1", 3);
    expect(await release(reservationId, "rel:1")).toEqual({ ok: true, state: "released" }); // runs on 12-01 Shanghai time
    expect(await a.billingReservation.findUniqueOrThrow({ where: { id: reservationId } })).toMatchObject({ state: "released",
      releaseReason: "failed", resolvedAt: earlyDec, resolvedBy: "SYSTEM:synthetic-metering" });
    expect(await buckets(ids)).toEqual(counted(0)); // no 12-01 bucket was touched or created
    expect(await release(reservationId, "rel:1")).toEqual({ ok: true, state: "released" });
    expect(await release(reservationId, "rel:1", "not_executed")).toEqual(rejected("idempotency_conflict"));
    expect(await release(reservationId, "rel:2", "not_executed")).toEqual(rejected("reservation_state_conflict"));
    expect(await unknown(reservationId, "unk:1")).toEqual(rejected("reservation_state_conflict"));
    expect(await release(reservationId, "rel:3", "failed", "e", 0, "ref:wrong")).toEqual(rejected("idempotency_conflict"));
    expect(await release("missing-reservation", "rel:4", "failed", "e", 0, "ref:x")).toEqual(rejected("reservation_state_conflict"));
    await expect(a.$executeRaw`UPDATE BillingReservation SET state = 'held', releaseReason = NULL, resolutionKey = NULL, resolutionEvidenceRef = NULL, resolvedBy = NULL, resolvedAt = NULL, version = version + 1 WHERE id = ${reservationId}`).rejects.toThrow(/billing_reservation_snapshot_immutable/);
    const second = await held(ids, "op:2", 10); // the released 300 no longer counts: 1000 wallet covers 1000
    expect(await release(second.reservationId, "rel:1")).toEqual(rejected("idempotency_conflict")); // key used by another reservation
  });
  it("keeps an unknown outcome reserved and counted; business release cannot free it", async () => {
    const ids = await setup("enforce", 600);
    const { reservationId } = await held(ids, "op:1", 5);
    expect(await unknown(reservationId, "unk:1")).toEqual({ ok: true, state: "unknown" });
    expect(await unknown(reservationId, "unk:1")).toEqual({ ok: true, state: "unknown" });
    expect(await unknown(reservationId, "unk:1", "claim:other")).toEqual(rejected("idempotency_conflict"));
    expect(await unknown(reservationId, "unk:2")).toEqual(rejected("reservation_state_conflict"));
    expect(await buckets(ids)).toEqual(counted(500));
    expect(await reserve(ids, "op:2", 2)).toEqual(rejected("insufficient_funds")); // the unknown hold still blocks funds
    expect(await release(reservationId, "rel:1", "not_executed", "claim:void-proof")).toEqual(rejected("reservation_state_conflict"));
    await expect(a.$executeRaw`UPDATE BillingReservation SET state = 'released', releaseReason = 'failed', resolutionKey = 'k', resolutionEvidenceRef = 'e', resolvedBy = 'x', resolvedAt = NOW(3), version = version + 1 WHERE id = ${reservationId}`).rejects.toThrow(/billing_reservation_snapshot_immutable/);
    expect(await buckets(ids)).toEqual(counted(500)); // only resolveUnknown (S3-b2, reason unknown_released) frees it
    expect(await unknown((await held(ids, "op:3", 1)).reservationId, "unk:1")).toEqual(rejected("idempotency_conflict")); // same payer
    expect(await unknown((await held(await setup("enforce", 600), "op:1", 1)).reservationId, "unk:1")).toEqual({ ok: true, state: "unknown" });
  });
  it("never deadlocks first reserves across 16 payers on 8 connections", async () => {
    const payers = [];
    for (let i = 0; i < 16; i++) payers.push(await setup("enforce", 100000, [1000, 100000, 100000]));
    for (let round = 0; round < 4; round++) { // 8 one-connection lanes
      const results = await Promise.all(payers.map((ids, i) => reserve(ids, `op:m${i}-${round}`, 1, (i + round) % 8)));
      expect(results.filter(result => !result.ok)).toEqual([]);
    }
  });
  it("admits exactly the in-limit share of concurrent reserves on two connections", async () => {
    const ids = await setup("enforce", 100000, [100, 700, 3000]);
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => reserve(ids, `op:c${i}`, 1, i % 2)));
    expect(results.filter(result => result.ok)).toHaveLength(7);
    expect(results.filter(result => !result.ok)).toEqual(Array.from({ length: 5 }, () => rejected("limit_exceeded")));
    expect(await buckets(ids)).toEqual(counted(700));
  });
  it("lets one of two concurrent releases win and creates one row for a racing key", async () => {
    const ids = await setup("enforce", 1000);
    const twin = await Promise.all([held(ids, "op:twin", 2, 0), held(ids, "op:twin", 2, 1)]);
    expect(twin[0]).toEqual(twin[1]);
    expect(await a.billingReservation.count({ where: { payerAccountId: ids.payerAccountId } })).toBe(1);
    const id = twin[0].reservationId;
    await expect(a.$executeRaw`UPDATE BillingReservation SET state = 'released', releaseReason = 'unknown_released', resolutionKey = 'k', resolutionEvidenceRef = 'e', resolvedBy = 'x', resolvedAt = NOW(3), version = version + 1 WHERE id = ${id}`).rejects.toThrow(/billing_reservation_snapshot_immutable/);
    const pair = await Promise.all([release(id, "rel:a", "not_executed", "e1", 0, "ref:op:twin"), release(id, "rel:b", "failed", "e2", 1, "ref:op:twin")]);
    expect(pair).toEqual(expect.arrayContaining([{ ok: true, state: "released" }, rejected("reservation_state_conflict")]));
    expect(await buckets(ids)).toEqual(counted(0));
  });

  const settle = async (reservationId: string, key: string, quantityUsed: string, evidenceRef = "acceptance:usable", lane = 0, operationRef?: string) =>
    settleSpend(await clocked(earlyDec, lane), service, { idempotencyKey: `idem:${key}`, reservationId,
      operationRef: operationRef ?? await refOf(reservationId), quantityUsed, evidenceRef });
  const balances = async (payerAccountId: string) => Object.fromEntries((await a.fundsAccountProjection.findMany({ where: { payerAccountId } }))
    .map(row => [row.account, row.balanceFen]));
  const settledBuckets = (reserved: number, settled: number) => counted(reserved).map(bucket => ({ ...bucket, settledFen: fen(settled) }));
  const window = (workspaceId: string) => ({ workspaceId, fromDay: "2026-11-30", toDay: "2026-11-30" });
  const reconcile = (workspaceId: string, filters: Partial<BillingReconciliationQuery> = {}, userId = owner, client = a,
    resolveExpectedOwnership?: BillingOwnershipResolver) =>
    readBillingReconciliation(client, { workspaceId, userId }, { ...window(workspaceId), ...filters }, resolveExpectedOwnership);

  it("settles exactly once into the journal, repriced for the used quantity, in the frozen periods", async () => {
    const ids = await setup("enforce", 1000);
    const { reservationId } = await held(ids, "op:1", 3); // 2026-11-30 Shanghai, cap 300
    const first = await settle(reservationId, "set:1", "2"); // settled on 2026-12-01 Shanghai
    expect(first).toMatchObject({ ok: true, state: "settled", chargeFen: "200" });
    const chargeId = first.ok ? first.chargeId : "";
    expect(await settle(reservationId, "set:1", "2")).toEqual(first);
    expect(await settle(reservationId, "set:1", "3")).toEqual(rejected("idempotency_conflict"));
    expect(await settle(reservationId, "set:2", "2")).toEqual(rejected("reservation_state_conflict"));
    expect(await release(reservationId, "rel:1")).toEqual(rejected("reservation_state_conflict"));
    expect(await balances(ids.payerAccountId)).toMatchObject({ customer_wallet_available: fen(800), charge_revenue: fen(200), topup_clearing: fen(1000) });
    expect(await buckets(ids)).toEqual(settledBuckets(0, 200)); // no 12-01 / 2026-12 bucket
    const charge = await a.billingCharge.findUniqueOrThrow({ where: { id: chargeId } });
    expect(charge).toMatchObject({ reservationId, quantity: fen(2), chargeFen: fen(200), capFen: fen(300), dayKey: "2026-11-30", monthKey: "2026-11" });
    const { fundsTransactionId } = charge;
    if (!fundsTransactionId) throw new Error("missing_charge_posting");
    expect(await a.fundsTransaction.findUniqueOrThrow({ where: { id: fundsTransactionId } })).toMatchObject({ kind: "charge", operationKey: `charge:${reservationId}` });
    expect(await reconcile(ids.workspaceId)).toMatchObject({ ok: true, rows: [{ reservationId, evidenceStatus: "posted",
      charge: { chargeId, fundsTransactionId }, funds: [{ transactionId: fundsTransactionId, kind: "charge" }] }] });
    expect(await a.billingOutbox.count({ where: { OR: [{ aggregateId: chargeId, eventType: "billing.charge.settled" },
      { aggregateId: fundsTransactionId, eventType: "funds.posted" }] } })).toBe(2);
    expect((await a.$transaction(tx => recomputeFundsProjection(tx, ids.payerAccountId))).consistent).toBe(true);
    await expect(a.$transaction(tx => reverseFundsTransactionInTransaction(tx, { payerAccountId: ids.payerAccountId, originalTransactionId: fundsTransactionId,
      operationKey: "rev:charge", actor: service, evidenceRef: "e" }))).rejects.toThrow("funds_reversal_invalid");
    await expect(a.$executeRaw`UPDATE BillingCharge SET chargeFen = 1 WHERE id = ${chargeId}`).rejects.toThrow(/billing_charge_immutable/);
    await expect(a.$executeRaw`DELETE FROM BillingCharge WHERE id = ${chargeId}`).rejects.toThrow(/billing_charge_immutable/);
    expect(await settle((await held(ids, "op:2", 1)).reservationId, "set:1", "1")).toEqual(rejected("idempotency_conflict")); // key reuse
  });
  it("refuses over-quantity and malformed settles, never settles unknown on the business path, and settles 0 fen without funds", async () => {
    const ids = await setup("enforce", 1000);
    const { reservationId } = await held(ids, "op:1", 3);
    expect(await settle(reservationId, "set:x", "4")).toEqual(rejected("quantity_exceeds_reservation"));
    expect(await settle(reservationId, "set:x", "0")).toEqual(rejected("request_invalid"));
    expect(await settle(reservationId, "set:x", "3", "e", 0, "ref:wrong")).toEqual(rejected("idempotency_conflict"));
    expect(await unknown(reservationId, "unk:1")).toEqual({ ok: true, state: "unknown" });
    expect(await settle(reservationId, "set:1", "3", "acceptance:late-proof")).toEqual(rejected("reservation_state_conflict"));
    expect(await resolve(reservationId, "res:1", "settled", "3")).toMatchObject({ ok: true, chargeFen: "300" }); // reconciliation only
    expect(await buckets(ids)).toEqual(settledBuckets(0, 300));
    const cheap = await setup("enforce", 1000, undefined, () => cheapId);
    const big = await reserve(cheap, "op:c", 3, 0, lateNov, cheapId); // 3 x 1/3 fen = 1 fen cap
    const cheapReservation = big.ok && big.mode === "enforce" ? big.reservationId : "";
    const zero = await settle(cheapReservation, "set:c", "1"); // 1/3 fen rounds to 0: settled at 0 (v3.5), nothing posted
    expect(zero).toMatchObject({ ok: true, state: "settled", chargeFen: "0" });
    expect(await a.billingCharge.findUniqueOrThrow({ where: { reservationId: cheapReservation } })).toMatchObject({ chargeFen: fen(0), fundsTransactionId: null });
    expect(await reconcile(cheap.workspaceId)).toMatchObject({ ok: true, rows: [{ reservationId: cheapReservation,
      evidenceStatus: "none", billingMode: "enforce", charge: { chargeFen: "0", fundsTransactionId: null }, funds: [] }] });
    expect(await a.fundsTransaction.count({ where: { payerAccountId: cheap.payerAccountId, kind: "charge" } })).toBe(0);
    expect(await readSettlementMovement(a, await movementGrant(cheap, "ref:op:c"),
      { workspaceId: cheap.workspaceId, operationRef: "ref:op:c" })).toEqual(rejected("movement_unavailable"));
    expect(await buckets(cheap)).toEqual(settledBuckets(0, 0)); // the 1-fen hold left; nothing settled
    expect(await a.billingOutbox.count({ where: { aggregateId: zero.ok ? zero.chargeId : "", eventType: "billing.charge.settled" } })).toBe(1);
  });
  it("refuses an unpayable settle as retryable and still settles held work after suspension or off", async () => {
    const ids = await setup("enforce", 300);
    const { reservationId } = await held(ids, "op:1", 3);
    await a.$transaction(tx => postFundsTransactionInTransaction(tx, { payerAccountId: ids.payerAccountId, kind: "correction", operationKey: "corr:1",
      actor: service, evidenceRef: "correction:synthetic", entries: [{ account: "customer_wallet_available", direction: "debit", amountFen: fen(100) },
        { account: "correction_suspense", direction: "credit", amountFen: fen(100) }] }));
    expect(await settle(reservationId, "set:1", "3")).toEqual(rejected("insufficient_funds"));
    expect(await a.billingReservation.findUniqueOrThrow({ where: { id: reservationId } })).toMatchObject({ state: "held", resolutionKey: null });
    await a.$executeRaw`UPDATE PayerAccount SET billingMode = 'off', status = 'suspended' WHERE id = ${ids.payerAccountId}`;
    expect(await reserve(ids, "op:new", 1)).toEqual(rejected("grant_not_active")); // new work is blocked ...
    expect(await settle(reservationId, "set:1", "2")).toMatchObject({ ok: true, chargeFen: "200" }); // ... delivered work settles (R05)
    expect(await balances(ids.payerAccountId)).toMatchObject({ customer_wallet_available: fen(0), charge_revenue: fen(200) });
    const other = await setup("enforce", 500); // a charge posting not backed by a held reservation is not exempt
    await a.$executeRaw`UPDATE PayerAccount SET status = 'suspended' WHERE id = ${other.payerAccountId}`;
    await expect(a.$transaction(tx => postFundsTransactionInTransaction(tx, { payerAccountId: other.payerAccountId, kind: "charge",
      operationKey: `charge:${reservationId}`, actor: service, evidenceRef: "e", entries: [{ account: "customer_wallet_available",
        direction: "debit", amountFen: fen(1) }, { account: "charge_revenue", direction: "credit", amountFen: fen(1) }] }))).rejects.toThrow("payer_account_unavailable");
    expect(await buckets(ids)).toEqual(settledBuckets(0, 200));
  });
  it("charges once under a concurrent double settle and lets settle or release win, never both", async () => {
    const ids = await setup("enforce", 1000);
    const { reservationId } = await held(ids, "op:d", 3);
    const pair = await Promise.all([settle(reservationId, "set:a", "3", "e", 0, "ref:op:d"), settle(reservationId, "set:b", "3", "e", 1, "ref:op:d")]);
    expect(pair.filter(result => result.ok)).toHaveLength(1);
    expect(pair).toContainEqual(rejected("reservation_state_conflict"));
    expect(await a.fundsTransaction.count({ where: { payerAccountId: ids.payerAccountId, kind: "charge" } })).toBe(1);
    expect(await balances(ids.payerAccountId)).toMatchObject({ customer_wallet_available: fen(700), charge_revenue: fen(300) });
    const race = await held(ids, "op:r", 2);
    const outcome = await Promise.all([settle(race.reservationId, "set:r", "2", "e", 0, "ref:op:r"), release(race.reservationId, "rel:r", "failed", "e", 1, "ref:op:r")]);
    expect(outcome.filter(result => result.ok)).toHaveLength(1);
    const settledWon = outcome[0].ok;
    expect(await a.billingCharge.count({ where: { reservationId: race.reservationId } })).toBe(settledWon ? 1 : 0);
    expect(await balances(ids.payerAccountId)).toMatchObject({ customer_wallet_available: fen(settledWon ? 500 : 700) });
    expect(await buckets(ids)).toEqual(settledBuckets(0, settledWon ? 500 : 300));
  });
  const resolve = async (reservationId: string, key: string, outcome: "settled" | "released", quantityUsed?: string) =>
    resolveSpend(await clocked(earlyDec, 0), service, { idempotencyKey: `idem:${key}`, reservationId, operationRef: await refOf(reservationId),
      outcome, quantityUsed, evidenceRef: "reconciliation:synthetic" });
  it("settles shadow reservations as shadow charges only, never touching funds", async () => {
    const ids = await setup("shadow", 0);
    const { reservationId } = await held(ids, "op:s", 3);
    const result = await settle(reservationId, "set:s", "3");
    expect(result).toMatchObject({ ok: true, state: "settled", chargeFen: "300" });
    expect(await a.billingCharge.findUniqueOrThrow({ where: { reservationId } })).toMatchObject({ billingMode: "shadow", fundsTransactionId: null });
    expect(await a.fundsTransaction.count({ where: { payerAccountId: ids.payerAccountId } })).toBe(0);
    expect(await a.fundsAccountProjection.count({ where: { payerAccountId: ids.payerAccountId } })).toBe(0);
    expect(await buckets(ids, "shadow")).toEqual(settledBuckets(0, 300));
    expect(await a.billingOutbox.count({ where: { aggregateId: result.ok ? result.chargeId : "", eventType: "billing.charge.shadow_settled" } })).toBe(1);
  });
  it("resolves only unknown reservations through the reconciliation channel, on evidence", async () => {
    const ids = await setup("enforce", 1000);
    const one = await held(ids, "op:u1", 3), two = await held(ids, "op:u2", 3);
    expect(await resolve(one.reservationId, "res:1", "released")).toEqual(rejected("unknown_resolution_conflict")); // still held
    await unknown(one.reservationId, "unk:1"); await unknown(two.reservationId, "unk:2");
    expect(await resolve(one.reservationId, "res:1", "settled")).toEqual(rejected("request_invalid")); // quantityUsed required
    expect(await resolve(one.reservationId, "res:1", "released", "1")).toEqual(rejected("request_invalid"));
    expect(await resolve(one.reservationId, "res:1", "released")).toEqual({ ok: true, state: "released" });
    expect(await resolve(one.reservationId, "res:1", "released")).toEqual({ ok: true, state: "released" }); // replay
    expect(await resolve(one.reservationId, "res:9", "settled", "1")).toEqual(rejected("unknown_resolution_conflict"));
    expect(await a.billingReservation.findUniqueOrThrow({ where: { id: one.reservationId } })).toMatchObject({ releaseReason: "unknown_released" });
    expect(await unknown(one.reservationId, "unk:1")).toEqual({ ok: true, state: "released" }); // markUnknown replay: current state
    await a.$executeRaw`UPDATE PayerAccount SET status = 'suspended' WHERE id = ${ids.payerAccountId}`; // reconciliation still settles
    expect(await resolve(two.reservationId, "res:2", "settled", "2")).toMatchObject({ ok: true, state: "settled", chargeFen: "200" });
    expect(await balances(ids.payerAccountId)).toMatchObject({ customer_wallet_available: fen(800) });
    expect(await buckets(ids)).toEqual(settledBuckets(0, 200));
  });
  it("quotes payer, grant and price version from the workspace binding and fails closed otherwise", async () => {
    const ids = await setup("enforce", 1000);
    const q = async (meterUnit = "document") => quoteSpend(await clocked(midNov, 0), service, {
      subjectScope: { kind: "workspace", workspaceId: qws }, billingEventRef: "service-billing-event-v1:synthetic", meterUnit, quantity: "1" });
    expect(await q()).toEqual(rejected("billing_mode_off")); // unbound workspace: not billed (status quo)
    await bindScope(a, { actorUserId: owner, payerAccountId: ids.payerAccountId, expectedPayerVersion: 2, scopeKind: "workspace",
      scopeRef: qws, evidenceRef: "consent:bind" });
    expect(await q()).toEqual({ ok: true, payerRef: ids.payerAccountId, grantId: ids.grantId, priceVersionId: priceId, mode: "enforce" });
    expect(await q("page")).toEqual(rejected("grant_not_active"));
    await a.$executeRaw`UPDATE PayerAccount SET status = 'suspended' WHERE id = ${ids.payerAccountId}`;
    expect(await q()).toEqual(rejected("grant_not_active"));
    expect(await reserve(ids, "op:susp", 1)).toEqual(rejected("grant_not_active")); // suspended never runs unbilled
  });
  // S3-w: an active facility; reserve counts its remaining line, settle borrows only the wallet shortfall.
  // Activated on the pinned clock before every hold (lateNov): settle draws on the facility drawable at reservedAt, so a wall-clock
  // activatedAt would fall after the holds once real time passes lateNov.
  async function credit(payerAccountId: string, limit: number) {
    const before = await clocked(midNov, 0);
    const { facility } = await proposeCreditFacility(before, { actorUserId: maker, payerAccountId, limitFen: fen(limit), validUntil: null,
      operationKey: `credit:${payerAccountId}`, evidenceRef: "owner-ruling:synthetic" });
    await changeCreditFacility(before, { actorUserId: checker, facilityId: facility.id, action: "approve", expectedVersion: 1, evidenceRef: "review:approve" });
    return changeCreditFacility(before, { actorUserId: maker, facilityId: facility.id, action: "activate", expectedVersion: 2, evidenceRef: "review:activate" });
  }
  const draws = (payerAccountId: string) => a.fundsTransaction.count({ where: { payerAccountId, kind: "credit_draw" } });
  const usedFen = async (payerAccountId: string) => (await a.creditFacility.findFirstOrThrow({ where: { payerAccountId } })).usedFen;
  const topup = (payerAccountId: string, amount: number, key: string) => a.$transaction(tx => postFundsTransactionInTransaction(tx, {
    payerAccountId, kind: "topup", operationKey: key, actor: service, evidenceRef: "verified-payment:synthetic",
    entries: [{ account: "topup_clearing", direction: "debit", amountFen: fen(amount) }, { account: "customer_wallet_available", direction: "credit", amountFen: fen(amount) }] }));

  it("reserves against wallet plus remaining credit net of holds and borrows only the settle shortfall, once", async () => {
    const ids = await setup("enforce", 100);
    await credit(ids.payerAccountId, 300);
    const big = await held(ids, "op:1", 3); // 100 wallet + 300 credit covers 300
    expect(await reserve(ids, "op:2", 2)).toEqual(rejected("insufficient_funds")); // 400 - 300 held < 200
    const small = await held(ids, "op:3", 1);
    const first = await settle(big.reservationId, "set:1", "3");
    expect(first).toMatchObject({ ok: true, state: "settled", chargeFen: "300" });
    expect(await draws(ids.payerAccountId)).toBe(1); // exactly the 200 shortfall; the wallet nets to 0
    expect(await balances(ids.payerAccountId)).toMatchObject({ customer_wallet_available: fen(0), credit_receivable: fen(200), charge_revenue: fen(300) });
    expect(await usedFen(ids.payerAccountId)).toBe(fen(200));
    const drawn = await a.fundsTransaction.findFirstOrThrow({ where: { payerAccountId: ids.payerAccountId, kind: "credit_draw" } });
    expect(drawn).toMatchObject({ operationKey: `credit-draw:reservation:${big.reservationId}`, createdBy: "SYSTEM:synthetic-metering" });
    expect(await reconcile(ids.workspaceId, { operationRef: "ref:op:1" })).toMatchObject({ ok: true, rows: [{
      evidenceStatus: "posted", funds: [{ kind: "charge" }, { kind: "credit_draw", transactionId: drawn.id }],
    }] });
    await topup(ids.payerAccountId, 500, "topup:later"); // the wallet changes before a replay
    expect(await settle(big.reservationId, "set:1", "3")).toEqual(first);
    expect(await draws(ids.payerAccountId)).toBe(1);
    expect(await settle(small.reservationId, "set:3", "1")).toMatchObject({ ok: true, chargeFen: "100" }); // wallet covers: no draw
    expect(await draws(ids.payerAccountId)).toBe(1);
    expect(await balances(ids.payerAccountId)).toMatchObject({ customer_wallet_available: fen(400), credit_receivable: fen(200), charge_revenue: fen(400) });
    expect((await a.$transaction(tx => recomputeFundsProjection(tx, ids.payerAccountId))).consistent).toBe(true);
  });
  it("settles holds taken before a reduce or revoke within the approved limit; new reserves see the tightened line", async () => {
    const ids = await setup("enforce", 0);
    const facility = await credit(ids.payerAccountId, 500);
    const one = await held(ids, "op:1", 3), two = await held(ids, "op:2", 2);
    const later = await clocked(earlyDec, 5); // finance acts after reservedAt
    await changeCreditFacility(later, { actorUserId: checker, facilityId: facility.id, action: "reduce", expectedVersion: 3, limitFen: fen(0), evidenceRef: "review:reduce" });
    expect(await settle(one.reservationId, "set:1", "3")).toMatchObject({ ok: true, chargeFen: "300" });
    await changeCreditFacility(later, { actorUserId: checker, facilityId: facility.id, action: "revoke", expectedVersion: 4, evidenceRef: "review:revoke" });
    expect(await settle(two.reservationId, "set:2", "2")).toMatchObject({ ok: true, chargeFen: "200" });
    expect(await a.creditFacility.findUniqueOrThrow({ where: { id: facility.id } })).toMatchObject({ state: "revoked", limitFen: fen(0),
      approvedLimitFen: fen(500), usedFen: fen(500) });
    expect(await balances(ids.payerAccountId)).toMatchObject({ customer_wallet_available: fen(0), credit_receivable: fen(500) });
    expect(await reserve(ids, "op:3", 1, 0, earlyDec)).toEqual(rejected("insufficient_funds"));
  });
  it("never draws for a 0-fen or a shadow settle", async () => {
    const cheap = await setup("enforce", 0, undefined, () => cheapId);
    await credit(cheap.payerAccountId, 100);
    const tiny = await reserve(cheap, "op:c", 3, 0, lateNov, cheapId); // 1 fen cap, covered by credit
    expect(await settle(tiny.ok ? tiny.reservationId : "", "set:c", "1")).toMatchObject({ ok: true, chargeFen: "0" });
    const shadow = await setup("shadow", 0);
    await credit(shadow.payerAccountId, 1000);
    expect(await settle((await held(shadow, "op:s", 3)).reservationId, "set:s", "3")).toMatchObject({ ok: true, chargeFen: "300" });
    for (const ids of [cheap, shadow]) {
      expect(await a.fundsTransaction.count({ where: { payerAccountId: ids.payerAccountId } })).toBe(0);
      expect(await usedFen(ids.payerAccountId)).toBe(fen(0));
    }
  });
  it("settles held and unknown work of a suspended, off payer with its shortfall; other draws stay refused", async () => {
    const ids = await setup("enforce", 0);
    await credit(ids.payerAccountId, 1000);
    const one = await held(ids, "op:1", 3), two = await held(ids, "op:2", 2), kept = await held(ids, "op:3", 1);
    await unknown(two.reservationId, "unk:2");
    await a.$executeRaw`UPDATE PayerAccount SET billingMode = 'off', status = 'suspended' WHERE id = ${ids.payerAccountId}`;
    expect(await reserve(ids, "op:new", 1)).toEqual(rejected("grant_not_active"));
    expect(await settle(one.reservationId, "set:1", "3")).toMatchObject({ ok: true, chargeFen: "300" });
    expect(await resolve(two.reservationId, "res:2", "settled", "2")).toMatchObject({ ok: true, chargeFen: "200" });
    expect(await balances(ids.payerAccountId)).toMatchObject({ customer_wallet_available: fen(0), credit_receivable: fen(500), charge_revenue: fen(500) });
    const foreign = await held(await setup("enforce", 1000), "op:f", 1); // another payer's open reservation
    const draw = async (sourceRef: string, reservedAt = lateNov, chargeFen = fen(1)) => (await clocked(earlyDec, 0)).$transaction(tx =>
      drawCreditShortfallInTransaction(tx, { payerAccountId: ids.payerAccountId, chargeFen, sourceRef, actor: service, reservedAt }));
    await expect(draw("manual:topup-gap")).rejects.toThrow("payer_account_unavailable"); // free-standing
    await expect(draw(`reservation:${one.reservationId}`)).rejects.toThrow("credit_input_invalid"); // no longer open
    await expect(draw(`reservation:${kept.reservationId}`, earlyDec)).rejects.toThrow("credit_input_invalid"); // not its reservedAt
    await expect(draw(`reservation:${kept.reservationId}`, lateNov, fen(101))).rejects.toThrow("credit_input_invalid"); // above its cap
    await expect(draw(`reservation:${foreign.reservationId}`)).rejects.toThrow("credit_input_invalid");
    expect(await draws(ids.payerAccountId)).toBe(2);
    expect(await settle(kept.reservationId, "set:3", "1")).toMatchObject({ ok: true, chargeFen: "100" });
    expect(await usedFen(ids.payerAccountId)).toBe(fen(600));
  });
  it("lets only the in-line share of two concurrent settles borrow", async () => {
    const ids = await setup("enforce", 100);
    await credit(ids.payerAccountId, 100);
    const one = await held(ids, "op:1", 1), two = await held(ids, "op:2", 1); // 100 wallet + 100 credit covers both
    await a.$transaction(tx => postFundsTransactionInTransaction(tx, { payerAccountId: ids.payerAccountId, kind: "correction", operationKey: "corr:all",
      actor: service, evidenceRef: "correction:synthetic", entries: [{ account: "customer_wallet_available", direction: "debit", amountFen: fen(100) },
        { account: "correction_suspense", direction: "credit", amountFen: fen(100) }] }));
    const pair = await Promise.all([settle(one.reservationId, "set:1", "1", "e", 0), settle(two.reservationId, "set:2", "1", "e", 1)]);
    expect(pair.filter(result => result.ok)).toHaveLength(1);
    expect(pair).toContainEqual(rejected("insufficient_funds"));
    expect(await draws(ids.payerAccountId)).toBe(1);
    expect(await usedFen(ids.payerAccountId)).toBe(fen(100));
    expect(await balances(ids.payerAccountId)).toMatchObject({ customer_wallet_available: fen(0), credit_receivable: fen(100), charge_revenue: fen(100) });
    expect(await a.billingReservation.count({ where: { payerAccountId: ids.payerAccountId, state: "held" } })).toBe(1); // retryable
  });
  it("never deadlocks settles across 16 payers on 8 connections, half of them borrowing every charge", async () => {
    const payers = [];
    for (let i = 0; i < 16; i++) {
      const ids = await setup("enforce", i % 2 ? 0 : 100000, [1000, 100000, 100000]);
      if (i % 2) await credit(ids.payerAccountId, 100000);
      payers.push(ids);
    }
    let open: string[] = [];
    for (let round = 0; round < 8; round++) { // each payer reserves a new hold while its previous one settles
      const reserving = Promise.all(payers.map((ids, i) => reserve(ids, `op:x${i}-${round}`, 1, (i + round) % 8)));
      const settling = Promise.all(open.map((reservationId, i) => settle(reservationId, `set:x${i}-${round}`, "1", "e", (i + round + 3) % 8)));
      const [reserved, settled] = await Promise.all([reserving, settling]);
      expect([...reserved, ...settled].filter(result => !result.ok)).toEqual([]);
      open = reserved.map(result => (result.ok ? result.reservationId : ""));
    }
    for (const [i, ids] of payers.entries()) { // 7 settles of 100 fen each: borrowed in full, or paid from the wallet
      expect(await draws(ids.payerAccountId)).toBe(i % 2 ? 7 : 0);
      expect(await balances(ids.payerAccountId)).toMatchObject(i % 2 ? { charge_revenue: fen(700), credit_receivable: fen(700) }
        : { charge_revenue: fen(700), customer_wallet_available: fen(100000 - 700) });
    }
  });
  // C-OD: a post-delivery settle tail beyond wallet and credit is recorded as overdraft; the maker/checker soft limit (0 = not
  // configured) only sizes overdraft room and overLimit.
  const overdrafts = (payerAccountId: string) => a.fundsTransaction.count({ where: { payerAccountId, kind: "overdraft_draw" } });
  const correct = (payerAccountId: string, amount: number, key: string) => a.$transaction(tx => postFundsTransactionInTransaction(tx, {
    payerAccountId, kind: "correction", operationKey: key, actor: service, evidenceRef: "correction:synthetic",
    entries: [{ account: "customer_wallet_available", direction: "debit", amountFen: fen(amount) },
      { account: "correction_suspense", direction: "credit", amountFen: fen(amount) }] }));
  async function overdraftLimit(workspaceId: string, from: number, to: number) {
    const request = { kind: "overdraft_limit" as const, workspaceId, fromLimitFen: String(from), toLimitFen: String(to) };
    const evidenceRef = `owner-ruling:overdraft-${workspaceId}-${to}`;
    await draftPlatformOperation(a, { actorUserId: maker, evidenceRef, request });
    await expect(reviewPlatformOperation(a, { actorUserId: maker, evidenceRef, request, decision: "approve", reviewEvidenceRef: "review:self" }))
      .rejects.toThrow("platform_operation_forbidden"); // the maker can never approve it
    return reviewPlatformOperation(a, { actorUserId: checker, evidenceRef, request, decision: "approve", reviewEvidenceRef: "review:limit" });
  }
  /** Holds the payer row on a third connection until every settle in `start` waits on it, so they really contend (bounded). */
  async function contended<T>(payerAccountId: string, start: () => Array<Promise<T>>) {
    let pending: Array<Promise<T>> = [];
    await a.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM PayerAccount WHERE id = ${payerAccountId} FOR UPDATE`;
      pending = start();
      for (const deadline = Date.now() + 10_000; ;) {
        const [row] = await a.$queryRaw<Array<{ n: bigint }>>`SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits`;
        if (Number(row.n) >= pending.length) break;
        if (Date.now() > deadline) throw new Error("settle_rendezvous_timeout");
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }, { timeout: 15_000 });
    return Promise.all(pending);
  }

  /** A post_delivery reservation: delivered work, reserved without the funds check; only it may overdraw. Reserved at lateNov like
   * `reserve`: settle (earlyDec) refuses a reservedAt later than its own database time. */
  const deliver = async (ids: Pick<Ids, "payerAccountId" | "grantId" | "workspaceId">, key: string, quantity: number) => reserveSpend(await clocked(lateNov, 0), service, {
    idempotencyKey: `idem:${key}`, operationRef: `ref:${key}`, subjectScope: { kind: "workspace", workspaceId: ids.workspaceId },
    payerRef: ids.payerAccountId, grantId: ids.grantId, priceVersionId: priceId, billingEventRef: "service-billing-event-v1:synthetic",
    meterUnit: "document", quantity: String(quantity), admission: "post_delivery" });
  const delivered = async (ids: Pick<Ids, "payerAccountId" | "grantId" | "workspaceId">, key: string, quantity: number) => {
    const result = await deliver(ids, key, quantity); if (!result.ok) throw new Error(result.code); return result; };
  const summaryOf = async (workspaceId: string) => (await readPayerBalanceSummaries(a, [workspaceId])).get(workspaceId)!;

  async function movementGrant(ids: Ids, operationRef: string, userId = owner) {
    const { workspaceId, payerAccountId } = ids;
    const id = randomUUID();
    await a.$executeRaw`INSERT INTO BillingMovementReadGrant
      (id, userId, workspaceId, payerAccountId, operationRef, approvalRef, validFrom, validUntil)
      VALUES (${id}, ${userId}, ${workspaceId}, ${payerAccountId}, ${operationRef}, 'approval:synthetic',
        UTC_TIMESTAMP(3) - INTERVAL 1 HOUR, UTC_TIMESTAMP(3) + INTERVAL 1 HOUR)`;
    return { userId, workspaceId, grantId: id };
  }

  describe("original settlement movement", () => {
    it.each([205, 20, 0])("recovers a lost receipt and independently verifies a 70 fen posting with wallet %i", async wallet => {
      const ids = await setup("enforce", wallet, undefined, () => unitId);
      const { workspaceId, payerAccountId } = ids;
      const operationRef = "ref:movement", query = { workspaceId, operationRef };
      const actor = await movementGrant(ids, operationRef);
      const read = () => readSettlementMovement(a, actor, query);
      await credit(payerAccountId, 200);
      const hold = await reserve(ids, "movement", 70, 0, lateNov, unitId);
      if (!hold.ok) throw new Error(hold.code);
      const { reservationId } = hold;
      expect(await read()).toEqual(rejected("movement_unavailable"));
      // Discard the settle response entirely. The query starts only with the original workspace and operation.
      await settle(reservationId, "pay:movement", "70");
      const result = await read();
      if (!result.ok) throw new Error(result.code);
      const borrowed = Math.max(0, 70 - wallet);
      const transactions = await a.fundsTransaction.findMany({ where: { payerAccountId, kind: { in: ["charge", "credit_draw"] } },
        include: { entries: true } });
      const payment = transactions.find(t => t.kind === "charge")!;
      const draw = transactions.find(t => t.kind === "credit_draw");
      expect(transactions).toHaveLength(borrowed ? 2 : 1);
      for (const t of transactions) {
        expect(t.entries).toHaveLength(2);
        const amount = t.kind === "charge" ? 70 : borrowed;
        expect(t.entries.find(e => e.direction === "debit")?.amountFen).toBe(fen(amount));
        expect(t.entries.find(e => e.direction === "credit")?.amountFen).toBe(fen(amount));
      }
      const charge = await a.billingCharge.findUniqueOrThrow({ where: { reservationId } });
      expect(result).toEqual({ ok: true, version: "billing-settlement-movement/v1", basis: "settlement_transaction",
        evidenceRef: expect.stringMatching(/^movement:[0-9a-f-]{36}$/), workspaceId, operationRef,
        billingEventRef: "service-billing-event-v1:synthetic", payerAccountId, reservationId, chargeId: charge.id,
        transactionIds: draw ? [draw.id, payment.id] : [payment.id], overdraftDrawFen: "0",
        walletBeforeFen: String(wallet), walletAfterFen: String(Math.max(0, wallet - 70)),
        creditUsedBeforeFen: "0", creditUsedAfterFen: String(borrowed) });
      expect(result.evidenceRef).not.toBe(charge.evidenceRef);
      expect(await usedFen(payerAccountId)).toBe(fen(borrowed));
      expect((await a.$transaction(tx => recomputeFundsProjection(tx, payerAccountId))).consistent).toBe(true);
      const page = await reconcile(workspaceId, { operationRef });
      expect(page).toMatchObject({ version: "billing-reconciliation/v1", rows: [{ evidenceStatus: "posted" }] });
      expect(JSON.stringify(page)).not.toMatch(/payerAccountId|walletBeforeFen|creditUsed|movement:|evidenceRef/);
      await topup(payerAccountId, 500, "topup:after");
      expect(await settle(reservationId, "pay:movement", "70")).toEqual({
        ok: true, state: "settled", chargeFen: "70", chargeId: charge.id });
      expect(await settle(reservationId, "pay:movement", "69")).toEqual(rejected("idempotency_conflict"));
      expect(await read()).toEqual(result);
      await expect(a.$executeRaw`UPDATE BillingSettlementMovement SET walletBeforeFen = 888 WHERE reservationId = ${reservationId}`)
        .rejects.toThrow(/billing_movement_immutable/);
      await expect(a.$executeRaw`DELETE FROM BillingSettlementMovement WHERE reservationId = ${reservationId}`)
        .rejects.toThrow(/billing_movement_immutable/);
    });

    it("serializes same-payer settlements and concurrent retries without interleaving snapshots", async () => {
      const ids = await setup("enforce", 150);
      await credit(ids.payerAccountId, 200);
      const first = await held(ids, "serial-A", 1), second = await held(ids, "serial-B", 1);
      const [one, retry, two] = await Promise.all([settle(first.reservationId, "serial-A", "1", "proof", 0),
        settle(first.reservationId, "serial-A", "1", "proof", 1), settle(second.reservationId, "serial-B", "1", "proof", 2)]);
      expect(one).toEqual(retry);
      expect(one.ok && two.ok).toBe(true);
      const records = await a.billingSettlementMovement.findMany({ where: { payerAccountId: ids.payerAccountId },
        orderBy: { walletBeforeFen: "desc" } });
      expect(records.map(m => [m.walletBeforeFen, m.walletAfterFen, m.creditUsedBeforeFen, m.creditUsedAfterFen]))
        .toEqual([[150, 50, 0, 0].map(fen), [50, 0, 0, 50].map(fen)]);
      expect(await draws(ids.payerAccountId)).toBe(1);
      const next = await held(ids, "serial-C", 1);
      await unknown(next.reservationId, "unknown-C");
      expect(await resolve(next.reservationId, "resolve-C", "settled", "1")).toMatchObject({ ok: true });
      expect(await a.billingSettlementMovement.findUnique({ where: { reservationId: next.reservationId } }))
        .toMatchObject({ creditUsedBeforeFen: fen(50), creditUsedAfterFen: fen(150) });
    });

    it("rolls back a failure after inserting evidence, including credit, journal, charge and buckets", async () => {
      const ids = await setup("enforce", 20);
      const { payerAccountId } = ids;
      await credit(payerAccountId, 200);
      const { reservationId } = await held(ids, "abort", 1);
      const before = await buckets(ids), outbox = await a.billingOutbox.count();
      await expect((await clocked(earlyDec, 0)).$transaction(async tx => {
        await settleInTransaction(tx, service, { reservationId, idempotencyKey: "idem:abort", operationRef: "ref:abort",
          quantityUsed: "1", evidenceRef: "proof:abort" });
        expect(await tx.billingSettlementMovement.count({ where: { reservationId } })).toBe(1);
        throw new Error("synthetic_abort");
      }, { isolationLevel: "ReadCommitted" })).rejects.toThrow("synthetic_abort");
      expect(await a.billingSettlementMovement.count({ where: { reservationId } })).toBe(0);
      expect(await a.billingCharge.count({ where: { reservationId } })).toBe(0);
      expect(await a.billingOutbox.count()).toBe(outbox);
      expect(await buckets(ids)).toEqual(before);
      expect(await usedFen(payerAccountId)).toBe(fen(0));
      expect(await balances(payerAccountId)).toEqual({ customer_wallet_available: fen(20), topup_clearing: fen(20) });
      expect(await settle(reservationId, "abort", "1", "proof:abort")).toMatchObject({ ok: true });
    });

    it("refuses a draw committed separately under a reservation key and never certifies it retrospectively", async () => {
      const ids = await setup("enforce", 0);
      await credit(ids.payerAccountId, 200);
      const { reservationId } = await held(ids, "outside", 1);
      const prior = await (await clocked(earlyDec, 0)).$transaction(tx => drawCreditShortfallInTransaction(tx, {
        payerAccountId: ids.payerAccountId, chargeFen: fen(100), sourceRef: `reservation:${reservationId}`,
        actor: service, reservedAt: lateNov,
      }), { isolationLevel: "ReadCommitted" });
      expect(prior.borrowedFen).toBe(fen(100));
      expect(await settle(reservationId, "pay:outside", "1")).toEqual(rejected("idempotency_conflict"));
      expect(await a.billingSettlementMovement.count({ where: { reservationId } })).toBe(0);
      expect(await a.billingCharge.count({ where: { reservationId } })).toBe(0);
      expect(await draws(ids.payerAccountId)).toBe(1);
      expect(await readSettlementMovement(a, await movementGrant(ids, "ref:outside"),
        { workspaceId: ids.workspaceId, operationRef: "ref:outside" })).toEqual(rejected("movement_conflict"));
    });

    it("isolates shadow, revoked, scoped, inactive and cross-tenant reads, even for billing managers", async () => {
      const ids = await setup("enforce", 100), shadow = await setup("shadow", 200);
      const query = { workspaceId: ids.workspaceId, operationRef: "ref:private" };
      const actor = await movementGrant(ids, query.operationRef), other = await movementGrant(shadow, query.operationRef);
      const denied = rejected("movement_forbidden");
      for (const data of [ids, shadow]) {
        const { reservationId } = await held(data, "private", 1);
        expect(await settle(reservationId, "pay:private", "1")).toMatchObject({ ok: true });
      }
      const read = () => readSettlementMovement(a, actor, query);
      expect(await read()).toMatchObject({ ok: true });
      expect(await readSettlementMovement(a, other, { ...query, workspaceId: other.workspaceId })).toEqual(rejected("movement_unavailable"));
      expect(await a.billingSettlementMovement.count({ where: { payerAccountId: shadow.payerAccountId } })).toBe(0);
      expect(await readSettlementMovement(a, other, query)).toEqual(denied);
      expect(await readSettlementMovement(a, { ...actor, grantId: other.grantId }, query)).toEqual(denied);
      expect(await readSettlementMovement(a, { ...actor, userId: owner.toUpperCase() }, query)).toEqual(denied);
      expect(await readSettlementMovement(a, actor, { ...query, operationRef: "ref:Private" })).toEqual(denied);
      const missing = { ...query, operationRef: "ref:absent" };
      expect(await readSettlementMovement(a, await movementGrant(ids, missing.operationRef), missing)).toEqual(denied);
      const stale = await movementGrant(ids, query.operationRef, maker);
      expect(await readSettlementMovement(a, { ...actor, grantId: stale.grantId }, query)).toEqual(denied);
      const wrong = await movementGrant({ ...ids, payerAccountId: shadow.payerAccountId }, query.operationRef);
      expect(await readSettlementMovement(a, wrong, query)).toEqual(denied);
      const where = { workspaceId_userId: { userId: owner, workspaceId: ids.workspaceId } };
      for (const data of [{ role: "MEMBER" }, { role: "OWNER", accessScope: "external" },
        { accessScope: null, status: "INACTIVE" }] as const) {
        await a.membership.update({ where, data });
        expect(await read()).toEqual(denied);
      }
      await a.membership.update({ where, data: { role: "BILLING_ADMIN", status: "ACTIVE" } });
      expect(await read()).toMatchObject({ ok: true });
      const reader = new PrismaClient({ datasources: { db: { url: url + (url.includes("?") ? "&" : "?") + "connection_limit=1" } } });
      try {
        await reader.$executeRaw`SET SESSION TRANSACTION READ ONLY`;
        expect(await readSettlementMovement(reader, actor, query)).toMatchObject({ ok: true });
        await reader.$executeRaw`SET timestamp = UNIX_TIMESTAMP() + 7200`;
        expect(await readSettlementMovement(reader, actor, query)).toEqual(denied);
      } finally { await reader.$disconnect(); }
      await a.$executeRaw`UPDATE BillingMovementReadGrant SET revokedAt = UTC_TIMESTAMP(3) WHERE id = ${actor.grantId}`;
      expect(await read()).toEqual(denied);
      await expect(a.$executeRaw`UPDATE BillingMovementReadGrant SET revokedAt = NULL WHERE id = ${actor.grantId}`)
        .rejects.toThrow(/billing_movement_grant_immutable/);
    });
  });

  describe("read-only billing reconciliation", () => {
    const list = async (...args: Parameters<typeof reconcile>) => {
      const result = await reconcile(...args);
      if (!result.ok) throw new Error(result.code);
      return result;
    };
    const singleConnection = () => {
      const target = new URL(url);
      target.searchParams.set("connection_limit", "1");
      return new PrismaClient({ datasources: { db: { url: target.href } } });
    };

    it("enumerates Core records without external ids, recovering a lost receipt on the frozen day without writes", async () => {
      const ids = await setup("shadow", 0), { workspaceId } = ids;
      const open = await held(ids, "open", 1);
      const pending = await held(ids, "unknown", 1);
      const unused = await held(ids, "unused", 1);
      const done = await held(ids, "done", 3);
      await unknown(pending.reservationId, "mark:unknown");
      await release(unused.reservationId, "release:unused");
      const receipt = await settle(done.reservationId, "settle:done", "2");
      if (!receipt.ok) throw new Error(receipt.code);
      await held(ids, "tomorrow", 1, 0, earlyDec);
      const stored = await a.billingCharge.findUniqueOrThrow({ where: { id: receipt.chargeId } });
      const reader = singleConnection();
      try {
        await reader.$executeRaw`SET SESSION TRANSACTION READ ONLY`;
        const all = await list(workspaceId, {}, owner, reader);
        expect(all).toMatchObject({ version: "billing-reconciliation/v1", nextCursor: null });
        expect(all.rows).toHaveLength(4);
        expect(all.rows).toEqual(expect.arrayContaining([
          expect.objectContaining({ reservationId: open.reservationId, state: "held", charge: null }),
          expect.objectContaining({ reservationId: pending.reservationId, state: "unknown", charge: null }),
          expect.objectContaining({ reservationId: unused.reservationId, state: "released", charge: null }),
        ]));
        const { rows } = await list(workspaceId, { operationRef: "ref:done" }, owner, reader);
        expect(rows).toEqual([{
          workspaceId, operationRef: "ref:done", operationCount: 1, reservationId: done.reservationId, state: "settled",
          reservedAt: lateNov.toISOString(), dayKey: "2026-11-30", resolvedAt: earlyDec.toISOString(), billingMode: "shadow",
          billingEventRef: "service-billing-event-v1:synthetic", meterUnit: "document", quantity: "3", capFen: "300",
          priceVersionId: priceId, priceContentHash: done.priceContentHash,
          charge: { chargeId: receipt.chargeId, quantity: "2", chargeFen: "200", createdAt: stored.createdAt.toISOString(), fundsTransactionId: null },
          funds: [], evidenceStatus: "none",
        }]);
        expect(await list(workspaceId, { operationRef: "ref:Done" }, owner, reader)).toMatchObject({ rows: [], nextCursor: null });
        expect(await list(workspaceId, { operationRef: "ref:done", fromDay: "2026-12-01", toDay: "2026-12-01" }, owner, reader))
          .toMatchObject({ rows: [], nextCursor: null });
      } finally { await reader.$disconnect(); }
      expect(await a.fundsTransaction.count({ where: { payerAccountId: ids.payerAccountId } })).toBe(0);
      expect(await a.creditFacility.count({ where: { payerAccountId: ids.payerAccountId } })).toBe(0);
    });

    it("checks frozen ownership without exposing the payer or grant, including before settlement", async () => {
      const ids = await setup("shadow", 0), { workspaceId, payerAccountId, grantId, bindingId } = ids;
      const operationRef = "ref:document";
      const expected = { workspaceId, operationRef, payerAccountId, grantId };
      const { reservationId } = await held(ids, "document", 1);
      const reader = singleConnection();
      try {
        await reader.$executeRaw`SET SESSION TRANSACTION READ ONLY`;
        const check = (resolve: BillingOwnershipResolver) => list(workspaceId, { operationRef }, owner, reader, resolve);
        const original = await list(workspaceId, { operationRef }, owner, reader);
        const verified = await check(key => {
          expect(key).toEqual({ workspaceId, operationRef, reservationId, reservedAt: lateNov.toISOString(), dayKey: "2026-11-30" });
          return expected;
        });
        expect(verified.rows).toEqual([{ ...original.rows[0], ownershipStatus: "match" }]);
        expect(verified.rows[0]).toMatchObject({ state: "held", charge: null, funds: [], evidenceStatus: "none" });
        for (const id of [payerAccountId, grantId, bindingId]) expect(JSON.stringify(verified)).not.toContain(id);
        for (const wrong of [{ payerAccountId: "other-payer" }, { grantId: "other-grant" }]) {
          expect((await check(() => ({ ...expected, ...wrong }))).rows).toEqual([{ ...original.rows[0], ownershipStatus: "mismatch" }]);
        }
        for (const missing of [null, undefined, { ...expected, grantId: "" }, { ...expected, payerAccountId: " " },
          { ...expected, workspaceId: "other-workspace" }, { ...expected, operationRef: "ref:Document" }]) {
          expect((await check(() => missing)).rows).toEqual([{ ...original.rows[0], ownershipStatus: "insufficient" }]);
        }
        expect(await reconcile(workspaceId, {}, owner, reader, () => { throw new Error("history unavailable"); }))
          .toEqual(rejected("query_failed"));
        expect((await check(() => expected)).rows).toEqual(verified.rows);
        await settle(reservationId, "settle:document", "1");
        expect((await check(() => expected)).rows).toMatchObject([{
          state: "settled", ownershipStatus: "match", charge: { fundsTransactionId: null }, funds: [], evidenceStatus: "none",
        }]);
      } finally { await reader.$disconnect(); }
    });

    it.each([
      ["enforce", "none", "posted"],
      ["enforce", "charge key", "mismatch"],
      ["enforce", "charge evidence", "mismatch"],
      ["enforce", "journal evidence", "mismatch"],
      ["shadow", "charge key", "mismatch"],
      ["shadow", "charge evidence", "mismatch"],
      ["shadow", "padded reservation link", "mismatch"],
    ] as const)("checks settlement proof in %s with conflict: %s", async (billingMode, conflict, status) => {
      const ids = await setup(billingMode, billingMode === "enforce" ? 100 : 0);
      const { workspaceId, payerAccountId, grantId } = ids;
      const { reservationId, priceContentHash } = await held(ids, "proof", 1);
      const resolutionKey = "idem:proof-resolution", evidenceRef = "proof:accepted";
      // Insert synthetic history directly: keep the links and balanced amounts intact, vary just one proof.
      const payment = billingMode === "shadow" ? null : await a.fundsTransaction.create({ data: {
        kind: "charge", operationKey: `charge:${reservationId}`, payerAccountId, createdBy: "synthetic",
        evidenceRef: conflict === "journal evidence" ? "proof:other" : evidenceRef, contentHash: "0".repeat(64),
        entries: { create: [
          { payerAccountId, lineNo: 1, account: "customer_wallet_available", direction: "debit", amountFen: fen(100) },
          { payerAccountId, lineNo: 2, account: "charge_revenue", direction: "credit", amountFen: fen(100) },
        ] },
      } });
      await a.billingCharge.create({ data: {
        reservationId: conflict === "padded reservation link" ? reservationId + " " : reservationId,
        payerAccountId, grantId, operationRef: "ref:proof", billingMode, fundsTransactionId: payment?.id ?? null,
        idempotencyKey: conflict === "charge key" ? resolutionKey + " " : resolutionKey,
        evidenceRef: conflict === "charge evidence" ? "proof:Accepted" : evidenceRef,
        priceVersionId: priceId, priceContentHash, quantity: fen(1), chargeFen: fen(100), capFen: fen(100),
        dayKey: "2026-11-30", monthKey: "2026-11", createdBy: "synthetic",
      } });
      if (conflict === "padded reservation link") {
        expect((await list(workspaceId)).rows).toMatchObject([{ reservationId, state: "held", evidenceStatus: status, charge: null }]);
        return;
      }
      await a.billingReservation.update({ where: { id: reservationId }, data: {
        state: "settled", resolutionKey, resolutionEvidenceRef: evidenceRef, resolvedBy: "synthetic",
        resolvedAt: earlyDec, version: { increment: 1 },
      } });
      const { rows } = await list(workspaceId);
      expect(rows).toMatchObject([{ reservationId, evidenceStatus: status }]);
      const actor = await movementGrant(ids, "ref:proof");
      const read = () => readSettlementMovement(a, actor, { workspaceId, operationRef: "ref:proof" });
      expect(await read()).toEqual(rejected(conflict === "none" ? "movement_unavailable" : "movement_conflict"));
      if (conflict === "none" && payment) {
        const charge = await a.billingCharge.findUniqueOrThrow({ where: { reservationId } });
        expect(await settle(reservationId, "proof-resolution", "1", evidenceRef)).toMatchObject({ ok: true, chargeId: charge.id });
        await expect(a.billingSettlementMovement.create({ data: { evidenceRef: "movement:" + randomUUID(),
          reservationId, chargeId: charge.id, payerAccountId, chargeTransactionId: payment.id, walletBeforeFen: fen(100),
          walletAfterFen: fen(0), creditUsedBeforeFen: fen(0), creditUsedAfterFen: fen(0) } }))
          .rejects.toThrow(/billing_movement_origin_invalid/);
        expect(await read()).toEqual(rejected("movement_unavailable"));
      }
      expect(JSON.stringify(rows)).not.toMatch(/resolution|evidenceRef|idempotency|proof:accepted|proof:other/i);
    });

    it("flags space-padded settlement keys without attributing their transactions to the reservation", async () => {
      const ids = await setup("shadow", 0);
      const clean = await held(ids, "clean", 1);
      for (const [kind, prefix] of [
        ["charge", "charge:"], ["credit_draw", "credit-draw:reservation:"], ["overdraft_draw", "overdraft-draw:reservation:"],
      ] as const) {
        const { reservationId } = await held(ids, kind, 1);
        await a.fundsTransaction.create({ data: {
          kind, operationKey: prefix + reservationId + "  ", payerAccountId: ids.payerAccountId, createdBy: "synthetic",
          evidenceRef: "proof:unexpected", contentHash: "0".repeat(64),
        } });
      }
      const { rows } = await list(ids.workspaceId);
      expect(rows).toHaveLength(4);
      for (const row of rows) expect(row).toMatchObject({
        state: "held", evidenceStatus: row.reservationId === clean.reservationId ? "none" : "mismatch", charge: null, funds: [],
      });
    });

    it("checks real journal lines for all three settlement keys, independent of nullable charge links", async () => {
      const ids = await setup("shadow", 0), { workspaceId, payerAccountId } = ids;
      const shadow = await held(ids, "shadow", 1);
      await settle(shadow.reservationId, "settled:shadow", "1");
      const open = await held(ids, "stray", 1);
      const orphan = await held(ids, "another", 1);
      // Inconsistent synthetic history, deliberately outside the settlement writer. No projection or credit facility.
      for (const [kind, operationKey, debit, credit] of [
        ["charge", `charge:${shadow.reservationId}`, "customer_wallet_available", "charge_revenue"],
        ["credit_draw", `credit-draw:reservation:${open.reservationId}`, "credit_receivable", "customer_wallet_available"],
        ["overdraft_draw", `overdraft-draw:reservation:${orphan.reservationId}`, "overdraft_receivable", "customer_wallet_available"],
      ] as const) {
        await a.fundsTransaction.create({ data: { kind, operationKey, payerAccountId, createdBy: "synthetic",
          evidenceRef: "synthetic:unexpected", contentHash: "0".repeat(64), entries: { create: [
            { payerAccountId, lineNo: 1, account: debit, direction: "debit", amountFen: fen(100) },
            { payerAccountId, lineNo: 2, account: credit, direction: "credit", amountFen: fen(100) },
          ] } } });
      }
      const { rows } = await list(workspaceId);
      expect(rows).toHaveLength(3);
      expect(rows.every(r => r.evidenceStatus === "mismatch" && r.funds[0].entries.length === 2)).toBe(true);
      expect(rows.find(r => r.reservationId === shadow.reservationId)).toMatchObject({
        charge: { fundsTransactionId: null }, funds: [{ kind: "charge" }],
      });
      expect(rows.find(r => r.reservationId === open.reservationId)).toMatchObject({ charge: null, funds: [{ kind: "credit_draw" }] });
      expect(rows.find(r => r.reservationId === orphan.reservationId)).toMatchObject({ charge: null, funds: [{ kind: "overdraft_draw" }] });
      const wrongKind = await held(ids, "wrong-kind", 1);
      await a.fundsTransaction.create({ data: { kind: "topup", operationKey: `charge:${wrongKind.reservationId}`,
        payerAccountId, createdBy: "synthetic", evidenceRef: "synthetic:wrong-kind", contentHash: "1".repeat(64) } });
      expect((await list(workspaceId, { operationRef: "ref:wrong-kind" })).rows)
        .toMatchObject([{ evidenceStatus: "mismatch", funds: [] }]);
    });

    it("keeps a multi-posting receipt on one page without wallet balances or unrelated transactions", async () => {
      const ids = await setup("enforce", 100);
      const done = await delivered(ids, "posted", 3);
      const receipt = await settle(done.reservationId, "settle:posted", "2");
      if (!receipt.ok) throw new Error(receipt.code);
      const charge = await a.billingCharge.findUniqueOrThrow({ where: { id: receipt.chargeId } });
      const { rows } = await list(ids.workspaceId, { limit: 1 });
      expect(rows[0]).toMatchObject({ evidenceStatus: "posted", charge: { fundsTransactionId: charge.fundsTransactionId } });
      expect(rows[0].funds).toEqual([{ transactionId: charge.fundsTransactionId, kind: "charge", entries: [
        { entryId: expect.any(String), account: "charge_revenue", direction: "credit", amountFen: "200" },
        { entryId: expect.any(String), account: "customer_wallet_available", direction: "debit", amountFen: "200" },
      ] }, { transactionId: expect.any(String), kind: "overdraft_draw", entries: [
        { entryId: expect.any(String), account: "customer_wallet_available", direction: "credit", amountFen: "100" },
        { entryId: expect.any(String), account: "overdraft_receivable", direction: "debit", amountFen: "100" },
      ] }]);
      expect(JSON.stringify(rows)).not.toMatch(/balance|headroom|payer|subject-resv|evidenceRef|idempotency|topup|userId|createdBy/i);
      const verified = await list(ids.workspaceId, { limit: 1 }, owner, a, () => ({
        workspaceId: ids.workspaceId, operationRef: "ref:posted", payerAccountId: ids.payerAccountId, grantId: "wrong-grant",
      }));
      expect(verified.rows).toEqual([{ ...rows[0], ownershipStatus: "mismatch" }]);
    });

    it("returns a timeout on pool exhaustion, then recovers the same query without replaying a write", async () => {
      const ids = await setup("shadow", 0);
      const open = await held(ids, "timeout", 1);
      const reader = singleConnection();
      const lookup = () => reconcile(ids.workspaceId, { operationRef: "ref:timeout" }, owner, reader);
      try {
        await reader.$transaction(async () => {
          expect(await lookup()).toEqual(rejected("query_timeout"));
        }, { timeout: 15000 });
        expect(await lookup()).toMatchObject({ ok: true, rows: [{ reservationId: open.reservationId, state: "held" }] });
      } finally { await reader.$disconnect(); }
    });

    it("retains both occurrences after rebinding, even across pages sharing a timestamp", async () => {
      const first = await setup("shadow", 0), second = await setup("shadow", 0);
      const { workspaceId } = first;
      const original = await held(first, "repeat", 1);
      await revokeBinding(a, { actorUserId: owner, bindingId: first.bindingId, expectedVersion: 1, evidenceRef: "consent:move" });
      await bindScope(a, { actorUserId: owner, payerAccountId: second.payerAccountId, expectedPayerVersion: 2,
        scopeKind: "workspace", scopeRef: workspaceId, evidenceRef: "consent:moved" });
      const duplicate = await held({ ...second, workspaceId }, "repeat", 1);
      const third = await held({ ...second, workspaceId }, "different", 1);
      await held(second, "sibling", 1);
      const one = await list(workspaceId, { limit: 1 });
      const cursor = one.nextCursor!;
      const two = await list(workspaceId, { limit: 1, cursor });
      const three = await list(workspaceId, { limit: 1, cursor: two.nextCursor! });
      expect(three.nextCursor).toBeNull();
      const rows = [...one.rows, ...two.rows, ...three.rows];
      expect(rows.map(r => r.reservationId)).toEqual([original, duplicate, third].map(r => r.reservationId).sort().reverse());
      expect(rows.filter(r => r.operationRef === "ref:repeat").map(r => r.operationCount)).toEqual([2, 2]);
      const operationRef = "ref:repeat";
      const history = new Map([
        [original.reservationId, { workspaceId, operationRef, payerAccountId: first.payerAccountId, grantId: first.grantId }],
        [duplicate.reservationId, { workspaceId, operationRef, payerAccountId: second.payerAccountId, grantId: second.grantId }],
      ]);
      const seen: string[] = [];
      const lookup: BillingOwnershipResolver = key => {
        seen.push(key.reservationId);
        return history.get(key.reservationId);
      };
      const exact = { operationRef, limit: 1 };
      const start = await list(workspaceId, exact, owner, a, lookup);
      expect(seen).toEqual([start.rows[0].reservationId]); // never consult the lookahead
      const end = await list(workspaceId, { ...exact, cursor: start.nextCursor! }, owner, a, lookup);
      expect(end.nextCursor).toBeNull();
      expect(seen).toEqual(rows.filter(r => r.operationRef === operationRef).map(r => r.reservationId));
      expect([...start.rows, ...end.rows]).toMatchObject([
        { operationCount: 2, ownershipStatus: "match" }, { operationCount: 2, ownershipStatus: "match" },
      ]);
      const currentOnly = await list(workspaceId, { operationRef }, owner, a, () => history.get(duplicate.reservationId));
      expect(currentOnly.rows.find(r => r.reservationId === original.reservationId)?.ownershipStatus).toBe("mismatch");
      expect(currentOnly.rows.find(r => r.reservationId === duplicate.reservationId)?.ownershipStatus).toBe("match");
      expect((await list(workspaceId, { operationRef: "ref:sibling" })).rows).toEqual([]);
      for (const filters of [{ cursor: cursor + "x" }, { cursor, toDay: "2026-12-01" }, { cursor, operationRef: "ref:repeat" },
        { cursor, limit: 2 }]) expect(await reconcile(workspaceId, { limit: 1, ...filters })).toEqual(rejected("request_invalid"));
      expect(await reconcile(second.workspaceId, { limit: 1, cursor })).toEqual(rejected("request_invalid"));
    });

    it("seeks by billing day, counting only visible references over the original workspace and period", async () => {
      const first = await setup("shadow", 0), second = await setup("shadow", 0);
      const { workspaceId } = first;
      const older = await held(first, "across", 1, 0, midNov);
      await held(first, "middle", 1);
      await revokeBinding(a, { actorUserId: owner, bindingId: first.bindingId, expectedVersion: 1, evidenceRef: "consent:move" });
      await bindScope(a, { actorUserId: owner, payerAccountId: second.payerAccountId, expectedPayerVersion: 2,
        scopeKind: "workspace", scopeRef: workspaceId, evidenceRef: "consent:moved" });
      const newer = await held({ ...second, workspaceId }, "across", 1, 0, earlyDec);
      const actor = await movementGrant(first, "ref:across");
      expect(await readSettlementMovement(a, actor, { workspaceId, operationRef: "ref:across" })).toEqual(rejected("movement_conflict"));
      const miss = await movementGrant({ ...first, payerAccountId: "unrelated" }, "ref:across");
      expect(await readSettlementMovement(a, miss, { workspaceId, operationRef: "ref:across" })).toEqual(rejected("movement_forbidden"));
      await held(await setup("shadow", 0), "across", 1);
      const query = { fromDay: "2026-11-20", toDay: "2026-12-01", limit: 1 };
      const reader = new PrismaClient({ datasources: { db: { url } }, log: [{ level: "query", emit: "event" }] });
      const reads: Prisma.QueryEvent[] = [];
      reader.$on("query", e => { if (e.query.includes("FROM BillingReservation")) reads.push(e); });
      try {
        const page = await list(workspaceId, query, owner, reader);
        expect(page.rows).toMatchObject([{ reservationId: newer.reservationId, operationCount: 2 }]);
        expect(reads).toHaveLength(2);
        expect(reads[0].query).toMatch(/ORDER BY dayKey DESC, reservedAt DESC, id DESC LIMIT/i);
        expect(reads[0].query).not.toMatch(/COUNT\s*\(/i);
        expect(reads[1].query).toMatch(/operationRef IN \(\?\)/i);
        expect(JSON.parse(reads[1].params)).toEqual([workspaceId, workspaceId, query.fromDay, query.toDay, "ref:across"]);
        const middle = await list(workspaceId, { ...query, cursor: page.nextCursor! });
        expect(middle.rows).toMatchObject([{ operationRef: "ref:middle", operationCount: 1 }]);
        const last = await list(workspaceId, { ...query, cursor: middle.nextCursor! });
        expect(last).toMatchObject({ nextCursor: null, rows: [{ reservationId: older.reservationId, operationCount: 2 }] });
        const exact = { ...query, operationRef: "ref:across" };
        const start = await list(workspaceId, exact);
        expect(start.rows).toMatchObject([{ reservationId: newer.reservationId, operationCount: 2 }]);
        expect(await list(workspaceId, { ...exact, cursor: start.nextCursor! })).toMatchObject({
          nextCursor: null, rows: [{ reservationId: older.reservationId, operationCount: 2 }],
        });
        expect((await list(workspaceId, { ...exact, toDay: "2026-11-30" })).rows)
          .toMatchObject([{ reservationId: older.reservationId, operationCount: 1 }]);
      } finally { await reader.$disconnect(); }
    });

    it("requires current authority on each page and never inherits a sibling's or a payer's rights", async () => {
      const ids = await setup("shadow", 0), { workspaceId } = ids;
      const sibling = await workspace();
      await bindScope(a, { actorUserId: owner, payerAccountId: ids.payerAccountId, expectedPayerVersion: 2,
        scopeKind: "workspace", scopeRef: sibling, evidenceRef: "consent:scope" });
      await held(ids, "mine", 1);
      await held(ids, "mine-again", 1);
      await held({ ...ids, workspaceId: sibling }, "theirs", 1);
      const membership = { id: `reader-${run}`, workspaceId, userId: checker };
      const denied = rejected("reconciliation_forbidden");
      const seen: string[] = [];
      const lookup: BillingOwnershipResolver = key => {
        seen.push(key.operationRef);
        return { workspaceId, operationRef: key.operationRef, payerAccountId: ids.payerAccountId, grantId: ids.grantId };
      };
      expect(await reconcile(workspaceId, {}, checker, a, lookup)).toEqual(denied);
      await a.membership.create({ data: { ...membership, role: "BILLING_ADMIN" } });
      const page = await list(workspaceId, { limit: 1 }, checker);
      expect(page.rows[0].workspaceId).toBe(workspaceId);
      expect(await reconcile(workspaceId, { operationRef: "ref:theirs" }, checker, a, lookup)).toMatchObject({ ok: true, rows: [] });
      expect(await reconcile(workspaceId, { workspaceId: sibling }, checker, a, lookup)).toEqual(denied);
      expect(await reconcile(sibling, {}, checker, a, lookup)).toEqual(denied);
      expect(await reconcile(workspaceId, {}, checker.toUpperCase())).toEqual(denied);
      expect(await reconcile(workspaceId.toUpperCase(), {}, checker)).toEqual(denied);
      const next = () => reconcile(workspaceId, { limit: 1, cursor: page.nextCursor! }, checker, a, lookup);
      for (const change of [{ role: "ADMIN" }, { role: "MEMBER" }, { accessScope: "restricted" }, { status: "INACTIVE" }] as const) {
        await a.membership.update({ where: { id: membership.id }, data: { role: "BILLING_ADMIN", accessScope: null, status: "ACTIVE", ...change } });
        expect(await next()).toEqual(denied);
      }
      expect(seen).toEqual([]);
      await a.membership.update({ where: { id: membership.id }, data: { status: "ACTIVE" } });
      expect(await next()).toMatchObject({ ok: true, nextCursor: null, rows: [{ ownershipStatus: "match" }] });
      await a.workspace.update({ where: { id: workspaceId }, data: { status: "SUSPENDED" } });
      expect(await next()).toEqual(denied);
      expect(seen).toEqual([page.rows[0].operationRef === "ref:mine" ? "ref:mine-again" : "ref:mine"]);
    });
  });

  it("records the whole post-delivery tail as overdraft whatever the soft limit; the limit sizes overdraft room and overLimit", async () => {
    // Ledger example: wallet 100, credit 100, 200 delivered, wallet then lowered by 50; soft limit 0, 30, 50 (boundary), 10000.
    for (const [limit, overLimit, room] of [[0, true, 0], [30, true, 0], [50, false, 0], [10000, false, 9950]] as const) {
      const ids = await setup("enforce", 100);
      await credit(ids.payerAccountId, 100);
      if (limit > 0) await overdraftLimit(ids.workspaceId, 0, limit);
      const call = await delivered(ids, `op:od-${limit}`, 2);
      await correct(ids.payerAccountId, 50, `corr:od-${limit}`);
      expect(await balances(ids.payerAccountId)).toEqual({ customer_wallet_available: fen(50), topup_clearing: fen(100), correction_suspense: fen(-50) });
      const first = await settle(call.reservationId, `set:od-${limit}`, "2");
      expect(first).toMatchObject({ ok: true, state: "settled", chargeFen: "200" }); // never refused by the soft limit
      expect(await balances(ids.payerAccountId)).toMatchObject({ customer_wallet_available: fen(0), credit_receivable: fen(100),
        overdraft_receivable: fen(50), charge_revenue: fen(200) }); // wallet 50 -> credit 100 -> overdraft 50
      expect(await summaryOf(ids.workspaceId)).toMatchObject({ balanceFen: fen(-150), overdraftUsedFen: fen(50), overLimit,
        headroomFen: fen(0), overdraftRoomFen: fen(room), arrears: true }); // zero means stop: overdraft room (even 9950) admits nothing
      // Overdraft room serves post-delivery work only: standard admission is still wallet + credit - held.
      if (limit === 10000) expect(await reserve(ids, "op:std-after", 1, 0, earlyDec)).toEqual(rejected("insufficient_funds"));
      expect(await settle(call.reservationId, `set:od-${limit}`, "2")).toEqual(first); // a replay never overdraws again
      expect(await overdrafts(ids.payerAccountId)).toBe(1);
      const operationRef = `ref:op:od-${limit}`;
      const actor = await movementGrant(ids, operationRef);
      const movement = await readSettlementMovement(a, actor, { workspaceId: ids.workspaceId, operationRef });
      expect(movement).toMatchObject({ ok: true, walletBeforeFen: "50", walletAfterFen: "0", creditUsedBeforeFen: "0",
        creditUsedAfterFen: "100", overdraftDrawFen: "50" });
      if (movement.ok) expect(movement.transactionIds).toHaveLength(3);
      expect((await a.$transaction(tx => recomputeFundsProjection(tx, ids.payerAccountId))).consistent).toBe(true);
      if (limit !== 30) continue;
      await topup(ids.payerAccountId, 100, "topup:od-30"); // money in, overdraft still over its limit: stopped until repaid
      expect(await summaryOf(ids.workspaceId)).toMatchObject({ headroomFen: fen(100), overdraftRoomFen: fen(0), overLimit: true, arrears: true,
        arrearsReason: "funds" });
      const drawn = await a.fundsTransaction.findFirstOrThrow({ where: { payerAccountId: ids.payerAccountId, kind: "overdraft_draw" },
        include: { entries: { orderBy: { lineNo: "asc" } } } });
      expect(drawn).toMatchObject({ operationKey: `overdraft-draw:reservation:${call.reservationId}`, createdBy: "SYSTEM:synthetic-metering" });
      expect(drawn.entries.map(entry => [entry.account, entry.direction, entry.amountFen])).toEqual([
        ["customer_wallet_available", "credit", fen(50)], ["overdraft_receivable", "debit", fen(50)]]);
      // Only settle posts it: never the public path, never reversed, never for a reservation that is not open; never negative.
      await expect(a.$transaction(tx => postFundsTransactionInTransaction(tx, { payerAccountId: ids.payerAccountId, kind: "overdraft_draw",
        operationKey: "overdraft-draw:free", actor: service, evidenceRef: "e", entries: [{ account: "overdraft_receivable", direction: "debit",
          amountFen: fen(1) }, { account: "customer_wallet_available", direction: "credit", amountFen: fen(1) }] }))).rejects.toThrow("funds_accounts_not_allowed");
      await expect(a.$transaction(tx => reverseFundsTransactionInTransaction(tx, { payerAccountId: ids.payerAccountId,
        originalTransactionId: drawn.id, operationKey: "reverse:od", actor: service, evidenceRef: "e" }))).rejects.toThrow("funds_reversal_invalid");
      await expect(a.$executeRaw`UPDATE FundsAccountProjection SET balanceFen = -1, version = version + 1
        WHERE payerAccountId = ${ids.payerAccountId} AND account = 'overdraft_receivable'`).rejects.toThrow(/funds_overdraft_projection_invalid/);
      await expect(a.$executeRaw`UPDATE PayerAccount SET overdraftLimitFen = -1 WHERE id = ${ids.payerAccountId}`).rejects.toThrow();
      await expect(draftPlatformOperation(a, { actorUserId: maker, evidenceRef: "owner-ruling:stale", request: { kind: "overdraft_limit",
        workspaceId: ids.workspaceId, fromLimitFen: "10", toLimitFen: "60" } })).rejects.toThrow("overdraft_limit_conflict");
    }
  });
  it("posts an overdraft only together with the same reservation's charge, in one funds call; never for a standard hold", async () => {
    const ids = await setup("enforce", 100), other = await setup("enforce", 1000);
    const legs = (payerAccountId: string, reservationId: string, chargeFen: number) => a.$transaction(tx => postSettleChargeFundsInTransaction(tx,
      { payerAccountId, reservationId, chargeFen: fen(chargeFen), actor: service, evidenceRef: "direct:synthetic" }));
    const entries = (payerAccountId: string) => a.fundsJournalEntry.count({ where: { payerAccountId } });
    const plain = await held(ids, "op:od-std", 1);
    await correct(ids.payerAccountId, 100, "corr:od-std");
    await overdraftLimit(ids.workspaceId, 0, 10000);
    const before = await entries(ids.payerAccountId);
    await expect(legs(ids.payerAccountId, plain.reservationId, 100)).rejects.toThrow("funds_insufficient"); // (a) standard never overdraws
    expect(await settle(plain.reservationId, "set:od-std", "1")).toEqual(rejected("insufficient_funds"));
    expect([await entries(ids.payerAccountId), await overdrafts(ids.payerAccountId)]).toEqual([before, 0]);
    const pd = await delivered(ids, "op:od-pd", 2); // cap 200
    await expect(legs(ids.payerAccountId, pd.reservationId, 201)).rejects.toThrow("funds_input_invalid"); // (c) above its cap
    await expect(legs(other.payerAccountId, pd.reservationId, 100)).rejects.toThrow("funds_input_invalid"); // (c) another payer's hold
    await topup(ids.payerAccountId, 30, "topup:od-pd");
    const posted = await legs(ids.payerAccountId, pd.reservationId, 150); // (b) overdraft and charge together, nothing else
    const kinds = await a.fundsTransaction.findMany({ where: { payerAccountId: ids.payerAccountId, kind: { in: ["overdraft_draw", "charge"] } },
      include: { entries: true } });
    expect(kinds.map(row => [row.kind, row.entries.find(e => e.account === "customer_wallet_available")?.amountFen]).sort())
      .toEqual([["charge", fen(150)], ["overdraft_draw", fen(120)]]); // overdraft = charge - wallet before (30)
    expect(posted.transaction.operationKey).toBe(`charge:${pd.reservationId}`);
    expect(await balances(ids.payerAccountId)).toMatchObject({ customer_wallet_available: fen(0), overdraft_receivable: fen(120), charge_revenue: fen(150) });
    // Again: the wallet is now 0, so the recomputed overdraft (150) differs from the recorded one (120) under the same key.
    await expect(legs(ids.payerAccountId, pd.reservationId, 150)).rejects.toThrow("funds_operation_conflict");
    const paid = await held(other, "op:od-paid", 1); // a standard hold the wallet covers: its charge, then a same-content repeat
    await legs(other.payerAccountId, paid.reservationId, 100);
    await expect(legs(other.payerAccountId, paid.reservationId, 100)).rejects.toThrow("funds_settle_invariant_breach");
  });
  it("rolls back a post-delivery settle that fails after borrowing credit and overdrawing: no entries, hold intact", async () => {
    const ids = await setup("enforce", 100);
    await credit(ids.payerAccountId, 100);
    const call = await delivered(ids, "op:od-fail", 2);
    await correct(ids.payerAccountId, 50, "corr:od-fail");
    const reservation = await a.billingReservation.findUniqueOrThrow({ where: { id: call.reservationId } });
    // Fault injection: a charge row already names this reservation, so the settle's own charge insert fails after both draws.
    await a.$executeRaw`INSERT INTO BillingCharge (id, reservationId, payerAccountId, grantId, operationRef, idempotencyKey, billingMode,
      priceVersionId, priceContentHash, quantity, chargeFen, capFen, dayKey, monthKey, evidenceRef, createdBy)
      VALUES (${`blocker-${call.reservationId}`}, ${call.reservationId}, ${ids.payerAccountId}, ${ids.grantId}, 'blocker', 'blocker', 'shadow',
      ${priceId}, ${reservation.priceContentHash}, 1, 0, 1, '2026-11-30', '2026-11', 'fault-injection', 'test')`;
    const outbox = await a.billingOutbox.count(), before = await balances(ids.payerAccountId), bucketsBefore = await buckets(ids);
    const lines = await a.fundsJournalEntry.count({ where: { payerAccountId: ids.payerAccountId } });
    expect(await settle(call.reservationId, "set:od-fail", "2")).toEqual(rejected("core_unavailable"));
    expect(await balances(ids.payerAccountId)).toEqual(before);
    expect([await draws(ids.payerAccountId), await overdrafts(ids.payerAccountId), await usedFen(ids.payerAccountId),
      await a.fundsTransaction.count({ where: { payerAccountId: ids.payerAccountId, kind: "charge" } }), await a.billingOutbox.count()])
      .toEqual([0, 0, fen(0), 0, outbox]);
    expect(await a.fundsJournalEntry.count({ where: { payerAccountId: ids.payerAccountId } })).toBe(lines);
    expect(await a.billingReservation.findUniqueOrThrow({ where: { id: call.reservationId } })).toMatchObject({ state: "held", version: reservation.version });
    expect(await buckets(ids)).toEqual(bucketsBefore);
  });
  it("settles two contending post-delivery tails both into overdraft, and one reservation once", async () => {
    const ids = await setup("enforce", 0);
    const one = await delivered(ids, "op:od1", 1), two = await delivered(ids, "op:od2", 1), three = await delivered(ids, "op:od3", 1);
    const pair = await contended(ids.payerAccountId, () => [settle(one.reservationId, "set:1", "1", "e", 0), settle(two.reservationId, "set:2", "1", "e", 1)]);
    expect(pair).toEqual([expect.objectContaining({ ok: true, chargeFen: "100" }), expect.objectContaining({ ok: true, chargeFen: "100" })]);
    expect(await overdrafts(ids.payerAccountId)).toBe(2);
    expect(await balances(ids.payerAccountId)).toMatchObject({ customer_wallet_available: fen(0), overdraft_receivable: fen(200), charge_revenue: fen(200) });
    const twice = await contended(ids.payerAccountId, () => [settle(three.reservationId, "set:a", "1", "e", 0), settle(three.reservationId, "set:b", "1", "e", 1)]);
    expect(twice.filter(result => result.ok)).toHaveLength(1);
    expect(twice).toContainEqual(rejected("reservation_state_conflict"));
    expect(await overdrafts(ids.payerAccountId)).toBe(3);
    expect(await balances(ids.payerAccountId)).toMatchObject({ overdraft_receivable: fen(300), charge_revenue: fen(300) });
    expect((await a.$transaction(tx => recomputeFundsProjection(tx, ids.payerAccountId))).consistent).toBe(true);
  });
  it("admits post_delivery work without the funds check and keeps limits; standard work never overdraws", async () => {
    const ids = await setup("enforce", 0);
    expect(await reserve(ids, "std", 1)).toEqual(rejected("insufficient_funds")); // standard work still needs funds
    expect(await deliver(ids, "pd-big", 6)).toEqual(rejected("limit_exceeded")); // the 500 per-charge limit still applies
    expect(await reserveSpend(a, service, { idempotencyKey: "idem:bad", operationRef: "ref:bad", subjectScope: { kind: "workspace",
      workspaceId: ids.workspaceId }, payerRef: ids.payerAccountId, grantId: ids.grantId, priceVersionId: priceId,
    billingEventRef: "service-billing-event-v1:synthetic", meterUnit: "document", quantity: "1", admission: "standard" as never })).toEqual(rejected("request_invalid"));
    const call = await delivered(ids, "pd-call", 2);
    expect(await a.billingReservation.findUniqueOrThrow({ where: { id: call.reservationId } })).toMatchObject({ admission: "post_delivery", state: "held" });
    expect(await deliver(ids, "pd-call", 2)).toEqual(call); // replay
    await expect(a.$executeRaw`UPDATE BillingReservation SET admission = 'standard', version = version + 1 WHERE id = ${call.reservationId}`)
      .rejects.toThrow(/billing_reservation_snapshot_immutable/);
    // R05: delivered work of a payer suspended and switched off after admission still settles into overdraft.
    await a.$executeRaw`UPDATE PayerAccount SET billingMode = 'off', status = 'suspended' WHERE id = ${ids.payerAccountId}`;
    expect(await settle(call.reservationId, "set:pd", "2")).toMatchObject({ ok: true, chargeFen: "200" });
    expect(await balances(ids.payerAccountId)).toMatchObject({ customer_wallet_available: fen(0), overdraft_receivable: fen(200) });
    // A standard reservation's tail never overdraws, even with a large limit (v3.10 clause 3: original rule).
    const std = await setup("enforce", 100);
    const plain = await held(std, "op:std-tail", 1);
    await correct(std.payerAccountId, 100, "corr:std-tail");
    await overdraftLimit(std.workspaceId, 0, 10000);
    expect(await settle(plain.reservationId, "set:std-tail", "1")).toEqual(rejected("insufficient_funds"));
    expect([await overdrafts(std.payerAccountId), (await a.billingReservation.findUniqueOrThrow({ where: { id: plain.reservationId } })).state])
      .toEqual([0, "held"]);
  });
  // #528 review P1-1: the payer comes from the declared workspace's current binding, resolved under the PayerAccount lock.
  const reservation = (id: string) => a.billingReservation.findUniqueOrThrow({ where: { id } });
  it("reserves only for the payer the declared workspace is bound to now and freezes that binding", async () => {
    const ids = await setup("enforce", 1000), other = await setup("enforce", 1000);
    const first = await held(ids, "op:bind", 1);
    expect(await reservation(first.reservationId)).toMatchObject({ subjectWorkspaceId: ids.workspaceId, payerBindingId: ids.bindingId,
      payerBindingVersion: 1 });
    // Another workspace's subject with this payer, an unbound workspace and a vault scope write nothing.
    expect(await reserve({ ...ids, workspaceId: other.workspaceId }, "op:spoof", 1)).toEqual(rejected("grant_not_active"));
    expect(await reserve({ ...ids, workspaceId: await workspace() }, "op:unbound", 1)).toEqual(rejected("grant_not_active"));
    expect(await reserveSpend(a, service, { idempotencyKey: "idem:op:vault", operationRef: "ref:op:vault", subjectScope: { kind: "vault", vaultId: "v-1" },
      payerRef: ids.payerAccountId, grantId: ids.grantId, priceVersionId: priceId, billingEventRef: "service-billing-event-v1:synthetic",
      meterUnit: "document", quantity: "1" })).toEqual(rejected("request_invalid"));
    expect(await reserve({ ...ids, workspaceId: other.workspaceId }, "op:bind", 1)).toEqual(rejected("idempotency_conflict")); // hash covers it
    // Revoked: the cached payerRef and grantId no longer reserve; the recorded hold still replays and settles on its frozen payer (R05).
    await revokeBinding(a, { actorUserId: owner, bindingId: ids.bindingId, expectedVersion: 1, evidenceRef: "consent:revoke" });
    expect(await reserve(ids, "op:cached", 1)).toEqual(rejected("grant_not_active"));
    expect(await reserve(ids, "op:bind", 1)).toEqual(first);
    expect(await settle(first.reservationId, "set:bind", "1")).toMatchObject({ ok: true, state: "settled", chargeFen: "100" });
    expect(await balances(ids.payerAccountId)).toMatchObject({ customer_wallet_available: fen(900), charge_revenue: fen(100) });
    // Rebound to another payer: the old payer is refused for this workspace; the new one reserves under the new binding.
    const rebound = await bindScope(a, { actorUserId: owner, payerAccountId: other.payerAccountId, expectedPayerVersion: 2,
      scopeKind: "workspace", scopeRef: ids.workspaceId, evidenceRef: "consent:rebind" });
    expect(await reserve(ids, "op:old-payer", 1)).toEqual(rejected("grant_not_active"));
    const moved = await held({ ...other, workspaceId: ids.workspaceId }, "op:moved", 1);
    expect(await reservation(moved.reservationId)).toMatchObject({ payerAccountId: other.payerAccountId, subjectWorkspaceId: ids.workspaceId,
      payerBindingId: rebound.id, payerBindingVersion: 1 });
    expect(await a.billingReservation.count({ where: { payerAccountId: ids.payerAccountId } })).toBe(1);
    for (const column of ["payerBindingId", "subjectWorkspaceId"]) {
      await expect(a.$executeRawUnsafe(`UPDATE BillingReservation SET ${column} = 'x', state = 'unknown', unknownKey = 'x', unknownEvidenceRef = 'x',
        unknownAt = NOW(3), version = version + 1 WHERE id = ?`, moved.reservationId)).rejects.toThrow(/billing_reservation_snapshot_immutable/);
    }
    await expect(a.$executeRaw`UPDATE BillingReservation SET payerBindingVersion = 2, state = 'unknown', unknownKey = 'x', unknownEvidenceRef = 'x',
      unknownAt = NOW(3), version = version + 1 WHERE id = ${moved.reservationId}`).rejects.toThrow(/billing_reservation_snapshot_immutable/);
  });
  /** Holds `lock` in a side transaction until the returned release is called. */
  async function holdLock(lock: (tx: Prisma.TransactionClient) => Promise<unknown>) {
    let open!: () => void, locked!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; }), ready = new Promise<void>(resolve => { locked = resolve; });
    const side = a.$transaction(async tx => { await lock(tx); locked(); await gate; }, { maxWait: 5000, timeout: 30000 });
    await ready;
    return async () => { open(); await side; };
  }
  const lockWaits = async (count: number) => {
    for (let i = 0; i < 200; i++) {
      const [row] = await a.$queryRaw<Array<{ n: bigint }>>`SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits`;
      if (Number(row.n) >= count) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error("lock_wait_not_observed");
  };
  it("orders revoke and reserve on the binding row: a revoke committed first is seen, a reserve first keeps its binding", async () => {
    // revokeBinding takes no PayerAccount lock: it commits while reserve waits for that lock, and reserve resolves after it.
    const ids = await setup("enforce", 1000);
    let release = await holdLock(tx => tx.$queryRaw`SELECT id FROM PayerAccount WHERE id = ${ids.payerAccountId} FOR UPDATE`);
    const late = reserve(ids, "op:race-revoke", 1);
    await lockWaits(1);
    await revokeBinding(a, { actorUserId: owner, bindingId: ids.bindingId, expectedVersion: 1, evidenceRef: "consent:revoke" });
    await release();
    expect(await late).toEqual(rejected("grant_not_active"));
    // Reserve holds the binding share lock while it waits for the grant row: the revoke waits for its commit.
    const next = await setup("enforce", 1000);
    release = await holdLock(tx => tx.$queryRaw`SELECT id FROM SpendGrant WHERE id = ${next.grantId} FOR UPDATE`);
    const early = reserve(next, "op:race-hold", 1);
    await lockWaits(1);
    let revoked = false;
    const revoke = revokeBinding(a, { actorUserId: owner, bindingId: next.bindingId, expectedVersion: 1, evidenceRef: "consent:revoke" })
      .then(row => { revoked = true; return row; });
    await lockWaits(2);
    expect(revoked).toBe(false);
    await release();
    const hold = await early;
    if (!hold.ok) throw new Error(JSON.stringify(hold));
    expect((await revoke).state).toBe("revoked");
    expect(await reservation(hold.reservationId)).toMatchObject({ payerBindingId: next.bindingId, payerBindingVersion: 1, state: "held" });
    expect(await reserve(next, "op:after-revoke", 1)).toEqual(rejected("grant_not_active"));
  });
  it("refuses the S2-c and S2-a rollbacks while the charges migration is applied", async () => {
    // CREATE PROCEDURE cannot run over the prepared-statement protocol, so evaluate each file's first guard (the one that must
    // fire before any DDL) as written; the shell runner also executes the whole files against MySQL.
    const guard = async (file: string) => {
      const sql = readFileSync(join(process.cwd(), "prisma/rollback", file), "utf8");
      const body = sql.slice(sql.indexOf("BEGIN")), condition = body.slice(body.indexOf("IF ") + 3, body.indexOf(" THEN"));
      expect(body.slice(body.indexOf(" THEN"), body.indexOf("END IF"))).toContain("later billing migration is applied");
      const [row] = await a.$queryRawUnsafe<Array<{ refused: bigint }>>(`SELECT (${condition}) AS refused`);
      return Number(row.refused);
    };
    expect(await guard("20261110_rollback_billing_bank_receipts.sql")).toBe(1);
    expect(await guard("20261110_rollback_billing_funds_journal.sql")).toBe(1);
    const [kind] = await a.$queryRaw<Array<{ type: string }>>`SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'FundsTransaction' AND COLUMN_NAME = 'kind'`;
    expect(kind.type).toBe("enum('topup','correction','bank_topup','charge','credit_draw','overdraft_draw','overdraft_repay','credit_repay')");
  });
});
