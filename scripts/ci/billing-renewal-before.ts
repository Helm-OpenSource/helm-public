// Copied to the pinned archive. All imports and the generated Prisma client resolve THERE.
// Only identities are fixtures. Prices, grants and usage go through that release's own APIs.
import assert from "node:assert/strict";
import { PrismaClient } from "@prisma/client";
import { checkTarget } from "./billing-renewal-target.mjs";
import { grantPlatformFinanceRole } from "../../lib/billing/bank-receipts/bank-receipts";
import { draftPlatformOperation, reviewPlatformOperation, type PlatformOperationRequest } from "../../lib/billing/platform/platform-operations";
import { postFundsTransactionInTransaction } from "../../lib/billing/funds/funds-journal";
import { proposeCreditFacility, changeCreditFacility } from "../../lib/billing/credit/credit-facilities";
import { markUnknown, quote, reserve, settle } from "../../lib/billing/reservations/reservations";

async function before(db: PrismaClient) {
  const reserved = "upgrade-reserved", workspaceId = "upgrade-workspace", owner = "upgrade-owner";
  const maker = "upgrade-maker", checker = "upgrade-checker", admin = "upgrade-admin";
  const evidenceRef = "synthetic:upgrade", reviewEvidenceRef = "synthetic:review";
  const productCode = "synthetic.upgrade", meter = { billingEventRef: "demo:unit", meterUnit: "document" };
  const start = "2033-05-01T00:00:00.000Z", cut = "2033-05-15T04:00:00.000Z", end = "2033-06-10T04:00:00.000Z";
  const service = { type: "SYSTEM", ref: "synthetic-meter" } as const;
  const subjectScope = { kind: "workspace", workspaceId } as const;
  const platform = async (request: PlatformOperationRequest) => {
    const confirmEnforce = request.kind === "billing_mode" && request.toMode === "enforce";
    await draftPlatformOperation(db, { request, evidenceRef, actorUserId: maker, confirmEnforce });
    return (await reviewPlatformOperation(db, { request, evidenceRef, actorUserId: checker,
      decision: "approve", reviewEvidenceRef, confirmEnforce })).operation.resultRef!;
  };

  await db.$executeRaw`INSERT INTO Workspace (id,name,slug,workspaceClass,systemKey,updatedAt)
    VALUES (${reserved},'Synthetic reserved',${reserved},'HELM_RESERVED','helm_reserved_primary',NOW(3))`;
  await db.$executeRaw`INSERT INTO Workspace (id,name,slug,updatedAt) VALUES (${workspaceId},'Synthetic payer',${workspaceId},NOW(3))`;
  for (const id of [admin, maker, checker, owner]) {
    await db.$executeRaw`INSERT INTO User (id,name,email,updatedAt) VALUES (${id},'Synthetic',${id + "@example.invalid"},NOW(3))`;
    await db.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt)
      VALUES (${"m-" + id},${id === owner ? workspaceId : reserved},${id},${id === admin || id === owner ? "OWNER" : "MEMBER"},'ACTIVE',NOW(3))`;
  }
  await grantPlatformFinanceRole(db, { actorUserId: admin, userId: maker, role: "maker", evidenceRef });
  await grantPlatformFinanceRole(db, { actorUserId: admin, userId: checker, role: "checker", evidenceRef });
  const prices = [];
  for (const [i, effectiveFrom] of [start, cut].entries()) {
    const id = await platform({ kind: "price_publish", ...meter, productCode, version: i + 1, effectiveFrom,
      effectiveUntil: [cut, end][i], priceLabel: "approved_billing_price", acceptanceRef: "accept:synthetic",
      approvalRef: "approval:synthetic", unitPriceFenNumerator: String(i + 1), unitPriceDenominator: "1" });
    const price = await db.billingPriceVersion.findUniqueOrThrow({ where: { id } });
    prices.push({ priceVersionId: id, priceContentHash: price.contentHash });
  }
  const payerAccountId = await platform({ kind: "payer_onboard", workspaceId, contractSubjectRef: "synthetic" });
  await platform({ kind: "billing_mode", workspaceId, fromMode: "off", toMode: "shadow" });
  const previousGrantId = await platform({ kind: "spend_grant", workspaceId, productCode, priceVersion: 1,
    validFrom: start, validUntil: cut, perChargeLimitFen: "10000", dailyLimitFen: "10000", monthlyLimitFen: "10000" });
  const payer = await db.payerAccount.findUniqueOrThrow({ where: { id: payerAccountId } });
  const binding = await db.payerScopeBinding.findFirstOrThrow({ where: { payerAccountId } });
  const grant = await db.spendGrant.findUniqueOrThrow({ where: { id: previousGrantId } });
  await db.$executeRawUnsafe("SET timestamp = " + Date.parse(start) / 1000);
  const quoted = await quote(db, service, { subjectScope, ...meter, quantity: "1" });
  assert(quoted.ok && quoted.grantId === previousGrantId && quoted.priceVersionId === prices[0].priceVersionId);
  const priceVersionId = quoted.priceVersionId;
  async function hold(operationRef: string, quantity: string) {
    const result = await reserve(db, service, { subjectScope, ...meter, payerRef: payerAccountId, grantId: previousGrantId,
      priceVersionId, quantity, operationRef, idempotencyKey: "reserve:" + operationRef });
    assert(result.ok && result.capFen === quantity);
    return { reservationId: result.reservationId, operationRef, evidenceRef, idempotencyKey: "resolve:" + operationRef };
  }
  const settled = await settle(db, service, { ...await hold("paid", "8000"), quantityUsed: "8000" });
  assert(settled.ok && settled.chargeFen === "8000");
  const held = await hold("pending", "1000"), unknown = await hold("unknown", "950");
  assert((await markUnknown(db, service, { ...unknown, idempotencyKey: "mark:unknown" })).ok);
  const month = await db.budgetBucket.findFirstOrThrow({ where: { grantId: previousGrantId, periodKind: "month" } });
  assert.equal(month.settledFen, BigInt(8000));
  assert.equal(month.reservedFen, BigInt(1950));
  // A second payer uses the same approved price, but actually posts funds on the old release.
  // Leave one paid order and one live hold. Neither the migration nor a replay may invent old snapshots.
  const workspace = "upgrade-enforced";
  await db.$executeRaw`INSERT INTO Workspace (id,name,slug,updatedAt) VALUES (${workspace},'Synthetic enforced',${workspace},NOW(3))`;
  await db.$executeRaw`INSERT INTO Membership (id,workspaceId,userId,role,status,updatedAt)
    VALUES ('m-upgrade-enforced',${workspace},${owner},'OWNER','ACTIVE',NOW(3))`;
  const payerId = await platform({ kind: "payer_onboard", workspaceId: workspace, contractSubjectRef: "synthetic-enforced" });
  await platform({ kind: "billing_mode", workspaceId: workspace, fromMode: "off", toMode: "shadow" });
  const grantId = await platform({ kind: "spend_grant", workspaceId: workspace, productCode, priceVersion: 1,
    validFrom: start, validUntil: cut, perChargeLimitFen: "100", dailyLimitFen: "200", monthlyLimitFen: "300" });
  await db.$transaction(tx => postFundsTransactionInTransaction(tx, { payerAccountId: payerId, kind: "topup",
    operationKey: "topup:upgrade", actor: service, evidenceRef, entries: [
      { account: "topup_clearing", direction: "debit", amountFen: BigInt(50) },
      { account: "customer_wallet_available", direction: "credit", amountFen: BigInt(50) },
    ] }));
  const { facility } = await proposeCreditFacility(db, { actorUserId: maker, payerAccountId: payerId, limitFen: BigInt(100),
    validUntil: null, operationKey: "credit:upgrade", evidenceRef });
  await changeCreditFacility(db, { facilityId: facility.id, actorUserId: checker, action: "approve", expectedVersion: 1, evidenceRef });
  await changeCreditFacility(db, { facilityId: facility.id, actorUserId: maker, action: "activate", expectedVersion: 2, evidenceRef });
  await platform({ kind: "billing_mode", workspaceId: workspace, fromMode: "shadow", toMode: "enforce" });
  const enforced = async (operationRef: string, quantity: string) => {
    const result = await reserve(db, service, { subjectScope: { kind: "workspace", workspaceId: workspace }, ...meter,
      payerRef: payerId, grantId, priceVersionId, quantity, operationRef, idempotencyKey: "reserve:" + operationRef });
    assert(result.ok && result.mode === "enforce" && result.state === "held" && result.capFen === quantity);
    return { reservationId: result.reservationId, operationRef, evidenceRef, idempotencyKey: "settle:" + operationRef, quantityUsed: quantity };
  };
  const paid = await enforced("enforced-paid", "30");
  const receipt = await settle(db, service, paid);
  assert(receipt.ok && receipt.chargeFen === "30");
  const charge = await db.billingCharge.findUniqueOrThrow({ where: { id: receipt.chargeId } });
  assert(charge.billingMode === "enforce" && charge.fundsTransactionId);
  const pending = await enforced("enforced-held", "70");
  const movement = { workspaceId: workspace, payerAccountId: payerId, paid, receipt, transactionId: charge.fundsTransactionId, pending };
  return { movement, maker, checker, owner, service, subjectScope, held, unknown, previousPrice: prices[0], paidId: settled.chargeId,
    request: { kind: "spend_grant_renewal", workspaceId, payerAccountId, expectedPayerVersion: payer.version,
      bindingId: binding.id, expectedBindingVersion: binding.version, previousGrantId, expectedGrantVersion: grant.version,
      ...meter, productCode, ...prices[1], validFrom: cut, validUntil: end } };
}

async function main() {
  await checkTarget();
  const db = new PrismaClient();
  try { console.log(JSON.stringify(await before(db))); }
  finally { await db.$disconnect(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
