// Verify the original orders on a separate observer connection, including the entire failed transaction.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Prisma, PrismaClient } from "@prisma/client";
import { readSettlementMovement } from "../../lib/billing/reconciliation/movement";
import { settle } from "../../lib/billing/reservations/reservations";
import { movementAccounts } from "./billing-movement-accounts";

async function snapshot(observer: PrismaClient) {
  const state: Record<string, string[]> = {};
  for (const table of ["BillingReservation", "BudgetBucket", "FundsAccountProjection", "CreditFacility",
    "FundsTransaction", "FundsJournalEntry", "BillingCharge", "BillingSettlementMovement", "BillingOutbox", "AuditLog"]) {
    const rows = await observer.$queryRawUnsafe<unknown[]>("SELECT * FROM " + table);
    state[table] = rows.map(row => JSON.stringify(row, (_, v) => typeof v === "bigint" ? v.toString() : v)).sort();
  }
  return state;
}

function denied(command: string, table: string) {
  return (error: unknown) => error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2010" &&
    String(error.meta?.code) === "1142" && String(error.meta?.message).includes(command + " command denied") &&
    String(error.meta?.message).toLowerCase().includes("for table '" + table.toLowerCase() + "'");
}

async function verify(observer: PrismaClient, accounts: Awaited<ReturnType<typeof movementAccounts>>) {
  const { writer, reader } = accounts;
  const { owner, service, movement } = JSON.parse(readFileSync(process.argv[2], "utf8"));
  const { workspaceId, payerAccountId, paid, pending, receipt, transactionId } = movement;
  // The archive reserved on May 1, 2033. Each connection is pinned to one session by checkTarget.
  for (const db of [observer, writer, reader]) {
    await db.$executeRawUnsafe("SET timestamp = " + Date.parse("2033-05-01T00:01:00Z") / 1000);
  }
  for (const order of [paid, pending]) {
    await observer.billingMovementReadGrant.create({ data: { id: "grant:" + order.operationRef, userId: owner,
      workspaceId, payerAccountId, operationRef: order.operationRef, approvalRef: "synthetic:review",
      validFrom: new Date("2033-05-01T00:00:00Z"), validUntil: new Date("2033-05-01T01:00:00Z") } });
  }
  const read = (operationRef: string) => readSettlementMovement(reader,
    { userId: owner, workspaceId, grantId: "grant:" + operationRef }, { workspaceId, operationRef });
  const unavailable = { ok: false, code: "movement_unavailable" };
  const balance = async () => {
    const wallet = await observer.fundsAccountProjection.findFirstOrThrow({ where: { payerAccountId, account: "customer_wallet_available" } });
    const credit = await observer.creditFacility.findFirstOrThrow({ where: { payerAccountId } });
    return [wallet.balanceFen, credit.usedFen].map(String);
  };
  await assert.rejects(writer.$queryRaw`SELECT evidenceRef FROM BillingSettlementMovement`, denied("SELECT", "BillingSettlementMovement"));
  await assert.rejects(reader.$queryRaw`SELECT balanceFen FROM FundsAccountProjection`, denied("SELECT", "FundsAccountProjection"));
  await assert.rejects(reader.$executeRaw`DELETE FROM BillingSettlementMovement WHERE FALSE`, denied("DELETE", "BillingSettlementMovement"));

  const charge = await observer.billingCharge.findUniqueOrThrow({ where: { reservationId: paid.reservationId } });
  assert.equal(charge.id, receipt.chargeId);
  assert.equal(charge.billingMode, "enforce");
  assert.equal(await observer.billingCharge.count({ where: { payerAccountId } }), 1);
  assert.equal(charge.fundsTransactionId, transactionId);
  assert.equal(charge.chargeFen, BigInt(30));
  const hold = await observer.billingReservation.findUniqueOrThrow({ where: { id: pending.reservationId } });
  assert(hold.state === "held" && hold.billingMode === "enforce" && hold.chargeFen === BigInt(70));
  assert.equal(await observer.billingSettlementMovement.count(), 0);
  assert.deepEqual(await balance(), ["20", "0"]);
  const original = await snapshot(observer);
  assert.deepEqual(await settle(writer, service, paid), receipt);
  assert.deepEqual(await read(paid.operationRef), unavailable);
  assert.deepEqual(await snapshot(observer), original);

  // Same writer and order, only the eleven INSERT columns change. A business refusal is not a privilege failure.
  accounts.revoke();
  await assert.rejects(settle(writer, service, pending), denied("INSERT", "BillingSettlementMovement"));
  assert.deepEqual(await snapshot(observer), original);
  assert.deepEqual(await read(pending.operationRef), unavailable);
  accounts.restore();
  const settled = await settle(writer, service, pending);
  assert(settled.ok && settled.chargeFen === "70");
  const posted = await snapshot(observer);
  const proof = await read(pending.operationRef);
  assert(proof.ok);
  const [row] = await observer.billingSettlementMovement.findMany();
  assert.equal(await observer.billingSettlementMovement.count(), 1);
  assert.equal(await observer.billingCharge.count({ where: { payerAccountId } }), 2);
  assert(row.creditTransactionId && row.chargeTransactionId && !row.overdraftTransactionId);
  assert.deepEqual(proof, { ok: true, version: "billing-settlement-movement/v1", basis: "settlement_transaction",
    workspaceId, payerAccountId, operationRef: pending.operationRef, reservationId: pending.reservationId,
    billingEventRef: hold.billingEventRef, chargeId: settled.chargeId, evidenceRef: row.evidenceRef,
    transactionIds: [row.creditTransactionId, row.chargeTransactionId], walletBeforeFen: "20", walletAfterFen: "0",
    creditUsedBeforeFen: "0", creditUsedAfterFen: "50", overdraftDrawFen: "0" });
  assert.deepEqual(await balance(), ["0", "50"]);
  assert.deepEqual(await settle(writer, service, pending), settled);
  assert.deepEqual(await read(pending.operationRef), proof);
  assert.deepEqual(await read(paid.operationRef), unavailable);
  assert.deepEqual(await snapshot(observer), posted);
}

async function main() {
  const accounts = await movementAccounts();
  const observer = new PrismaClient();
  try { await verify(observer, accounts); }
  finally { await observer.$disconnect(); await accounts.close(); }
  console.log("original-unavailable insert-denied rollback-verified held-settled reader-verified");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
