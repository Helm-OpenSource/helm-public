import "server-only";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";

type Snapshot = { wallet: bigint; creditUsed: bigint };
type Leg = { id: string; amountFen: bigint };

/** Called only under the payer mutex. Plain reads before posting preserve the settlement lock order.
 * All settlement entry points use READ COMMITTED. After posting, also check current projection rows
 * against the facilities, so a caller with an older snapshot cannot silently record stale credit. */
export async function settlementSnapshot(tx: Prisma.TransactionClient, payerAccountId: string,
  phase: "before" | "after"): Promise<Snapshot> {
  const [line] = await tx.$queryRaw<{ used: string }[]>`
    SELECT CAST(COALESCE(SUM(usedFen), 0) AS CHAR) AS used FROM CreditFacility WHERE payerAccountId = ${payerAccountId}`;
  const projections = await tx.$queryRaw<{ account: string; balanceFen: bigint }[]>`
    SELECT account, balanceFen FROM FundsAccountProjection WHERE payerAccountId = ${payerAccountId}
    AND account IN ('customer_wallet_available', 'credit_receivable') ${phase === "after" ? Prisma.sql`FOR SHARE` : Prisma.empty}`;
  const creditUsed = BigInt(line.used);
  const value = (name: string) => BigInt(projections.find(row => row.account === name)?.balanceFen ?? 0);
  const wallet = value("customer_wallet_available");
  if (creditUsed !== value("credit_receivable") || creditUsed < BigInt(0) || wallet < BigInt(0)) {
    throw new Error("settlement_projection_mismatch");
  }
  return { wallet, creditUsed };
}

export async function recordSettlementMovement(tx: Prisma.TransactionClient, input: {
  payerAccountId: string; reservationId: string; chargeId: string; before: Snapshot;
  charge: Leg; credit: Leg | null; overdraft: Leg | null;
}) {
  const { payerAccountId, reservationId, chargeId, before, charge, credit, overdraft } = input;
  const after = await settlementSnapshot(tx, payerAccountId, "after");
  const borrowed = credit?.amountFen ?? BigInt(0);
  const funded = borrowed + (overdraft?.amountFen ?? BigInt(0));
  const shortfall = charge.amountFen > before.wallet ? charge.amountFen - before.wallet : BigInt(0);
  if (funded !== shortfall || after.wallet !== before.wallet + funded - charge.amountFen ||
      after.creditUsed !== before.creditUsed + borrowed) throw new Error("settlement_movement_mismatch");

  // No ORM readback, upsert or fallback. Missing privileges and failed inserts must abort the entire settlement.
  const inserted = await tx.$executeRaw`INSERT INTO BillingSettlementMovement
    (evidenceRef, reservationId, chargeId, payerAccountId, chargeTransactionId, creditTransactionId, overdraftTransactionId,
     walletBeforeFen, walletAfterFen, creditUsedBeforeFen, creditUsedAfterFen)
    VALUES (${"movement:" + randomUUID()}, ${reservationId}, ${chargeId}, ${payerAccountId}, ${charge.id},
      ${credit?.id ?? null}, ${overdraft?.id ?? null}, ${before.wallet}, ${after.wallet}, ${before.creditUsed}, ${after.creditUsed})`;
  if (inserted !== 1) throw new Error("settlement_movement_missing");
}
