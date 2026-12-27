import "server-only";
import { Prisma, type BillingReservation } from "@prisma/client";
import { z } from "zod";
import type { BillingEvidenceStatus, BillingOwnershipResolver, BillingOwnershipStatus, BillingReconciliationFundsKind,
  BillingReconciliationRow } from "./index";
import { chargeOperationKey, creditDrawOperationKey, settleDrawSourceRef } from "../funds/funds-journal";

export const ref = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,190}$/);
export const expectedOwnership = z.strictObject({ workspaceId: ref, operationRef: ref, payerAccountId: ref, grantId: ref });

export type ReservationRow = Pick<BillingReservation, "id" | "subjectWorkspaceId" | "payerAccountId" | "operationRef" |
  "reservedAt" | "dayKey" | "state" | "resolvedAt" | "billingMode" | "billingEventRef" | "meterUnit" | "quantity" |
  "chargeFen" | "grantId" | "admission" | "priceVersionId" | "priceContentHash" | "resolutionKey" | "resolutionEvidenceRef">;

const chargeFields = {
  id: true, reservationId: true, payerAccountId: true, operationRef: true, billingMode: true, quantity: true, chargeFen: true,
  capFen: true, grantId: true, priceVersionId: true, priceContentHash: true, dayKey: true, createdAt: true, fundsTransactionId: true,
  idempotencyKey: true, evidenceRef: true,
} as const;
const fundsFields = {
  id: true, payerAccountId: true, operationKey: true, kind: true, evidenceRef: true,
  entries: { orderBy: { lineNo: "asc" }, select: {
    id: true, payerAccountId: true, account: true, direction: true, amountFen: true,
  } },
} as const;
type Charge = Prisma.BillingChargeGetPayload<{ select: typeof chargeFields }>;
type Posting = Prisma.FundsTransactionGetPayload<{ select: typeof fundsFields }>;
type SettlementPosting = Posting & { kind: BillingReconciliationFundsKind };

function isSettlementPosting(t: Posting): t is SettlementPosting {
  return t.kind === "charge" || t.kind === "credit_draw" || t.kind === "overdraft_draw";
}

function keys(id: string) {
  const source = settleDrawSourceRef(id);
  return { charge: chargeOperationKey(id), credit_draw: creditDrawOperationKey(source), overdraft_draw: `overdraft-draw:${source}` };
}

// utf8mb4_bin ignores trailing ASCII spaces. Locate candidates like MySQL, then require the original bytes for attribution.
function lookupKey(value: string) {
  return value.replace(/ +$/, "");
}

const accounts = {
  charge: ["customer_wallet_available", "charge_revenue"],
  credit_draw: ["credit_receivable", "customer_wallet_available"],
  overdraft_draw: ["overdraft_receivable", "customer_wallet_available"],
} as const;

function evidenceStatus(r: ReservationRow, charge: Charge | undefined, postings: SettlementPosting[]): BillingEvidenceStatus {
  if ((r.state === "settled") !== Boolean(charge)) return "mismatch";
  if (charge && (!r.resolutionKey || charge.idempotencyKey !== r.resolutionKey ||
      charge.evidenceRef !== r.resolutionEvidenceRef)) return "mismatch";
  if (charge && (charge.grantId !== r.grantId || charge.priceVersionId !== r.priceVersionId || charge.priceContentHash !== r.priceContentHash ||
      charge.billingMode !== r.billingMode || charge.dayKey !== r.dayKey || charge.capFen !== r.chargeFen ||
      charge.quantity > r.quantity)) return "mismatch";
  if (!charge || r.billingMode === "shadow" || charge.chargeFen === BigInt(0)) {
    return (!charge || charge.fundsTransactionId === null) && postings.length === 0 ? "none" : "mismatch";
  }
  const payment = postings.find(t => t.kind === "charge");
  if (!payment || payment.id !== charge.fundsTransactionId || payment.evidenceRef !== charge.evidenceRef) return "mismatch";
  let drawn = BigInt(0);
  for (const t of postings) {
    if (t.kind === "overdraft_draw" && r.admission !== "post_delivery") return "mismatch";
    const [from, to] = accounts[t.kind];
    const debit = t.entries.find(e => e.direction === "debit");
    const credit = t.entries.find(e => e.direction === "credit");
    if (t.entries.length !== 2 || debit?.account !== from || credit?.account !== to ||
        debit.amountFen !== credit.amountFen) return "mismatch";
    if (t.kind === "charge") {
      if (debit.amountFen !== charge.chargeFen) return "mismatch";
    } else drawn += debit.amountFen;
  }
  return drawn <= charge.chargeFen ? "posted" : "mismatch";
}

// Compare only a complete pair for this exact operation against the immutable reservation, even before settlement.
function compareOwnership(r: ReservationRow, resolve: BillingOwnershipResolver): BillingOwnershipStatus {
  const parsed = expectedOwnership.safeParse(resolve({
    workspaceId: r.subjectWorkspaceId, operationRef: r.operationRef,
    reservationId: r.id, reservedAt: r.reservedAt.toISOString(), dayKey: r.dayKey,
  }));
  if (!parsed.success || parsed.data.workspaceId !== r.subjectWorkspaceId || parsed.data.operationRef !== r.operationRef ||
      !ref.safeParse(r.payerAccountId).success || !ref.safeParse(r.grantId).success) return "insufficient";
  return parsed.data.payerAccountId === r.payerAccountId && parsed.data.grantId === r.grantId ? "match" : "mismatch";
}

/** Operate on one authorized page. Never follow a charge pointer into another operation or return payer-wide data. */
export async function readEvidence(tx: Prisma.TransactionClient, reservations: ReservationRow[], period: Prisma.Sql,
  resolveExpectedOwnership?: BillingOwnershipResolver)
  : Promise<BillingReconciliationRow[]> {
  // A payer change can duplicate an operation. Count only visible references, but across the original period, before and
  // after the cursor. Group byte-exact references separately even when the index considers them equal.
  const refs = [...new Set(reservations.map(r => r.operationRef))];
  const counts = await tx.$queryRaw<{ operationRef: string; operationCount: bigint }[]>`
    SELECT /*+ MAX_EXECUTION_TIME(5000) */ operationRef, COUNT(*) AS operationCount
    FROM BillingReservation WHERE ${period} AND operationRef IN (${Prisma.join(refs)})
    GROUP BY operationRef, CAST(operationRef AS BINARY)`;
  const byRef = new Map(counts.map(c => [c.operationRef, Number(c.operationCount)]));
  const charges = await tx.billingCharge.findMany({
    where: { reservationId: { in: reservations.map(r => r.id) } }, select: chargeFields,
  });
  // A missing charge or null link does not prove absence. Query the independent journal by all settle keys,
  // including for shadow and open reservations, in the same snapshot as the charge.
  const transactions = await tx.fundsTransaction.findMany({
    where: { OR: reservations.map(r => ({ payerAccountId: r.payerAccountId, operationKey: { in: Object.values(keys(r.id)) } })) },
    select: fundsFields,
  });
  const byReservation = new Map(charges.map(c => [lookupKey(c.reservationId), c]));
  const byKey = new Map(transactions.map(t => [lookupKey(t.operationKey), t]));
  return reservations.map(r => {
    const operationCount = byRef.get(r.operationRef);
    if (!operationCount) throw new Error("reservation_count_missing");
    const candidate = byReservation.get(lookupKey(r.id));
    const charge = candidate?.reservationId === r.id && candidate.payerAccountId === r.payerAccountId &&
      candidate.operationRef === r.operationRef ? candidate : undefined;
    let mismatch = candidate !== charge;
    const postings: SettlementPosting[] = [];
    for (const [kind, key] of Object.entries(keys(r.id))) {
      const t = byKey.get(lookupKey(key));
      if (!t) continue;
      if (t.operationKey !== key || !isSettlementPosting(t) || t.kind !== kind || t.payerAccountId !== r.payerAccountId ||
          t.entries.some(e => e.payerAccountId !== r.payerAccountId)) {
        mismatch = true;
        continue;
      }
      postings.push(t);
    }
    const linked = postings.find(t => t.kind === "charge" && t.id === charge?.fundsTransactionId);
    return {
      workspaceId: r.subjectWorkspaceId, operationRef: r.operationRef, operationCount,
      reservationId: r.id, reservedAt: r.reservedAt.toISOString(), dayKey: r.dayKey, state: r.state,
      resolvedAt: r.resolvedAt?.toISOString() ?? null, billingMode: r.billingMode, billingEventRef: r.billingEventRef,
      meterUnit: r.meterUnit, quantity: r.quantity.toString(), capFen: r.chargeFen.toString(),
      priceVersionId: r.priceVersionId, priceContentHash: r.priceContentHash,
      charge: charge ? { chargeId: charge.id, quantity: charge.quantity.toString(), chargeFen: charge.chargeFen.toString(),
        createdAt: charge.createdAt.toISOString(), fundsTransactionId: linked?.id ?? null } : null,
      funds: postings.map(t => ({ transactionId: t.id, kind: t.kind, entries: t.entries.map(e => ({
        entryId: e.id, account: e.account, direction: e.direction, amountFen: e.amountFen.toString(),
      })) })),
      evidenceStatus: mismatch ? "mismatch" : evidenceStatus(r, charge, postings),
      ...(resolveExpectedOwnership ? { ownershipStatus: compareOwnership(r, resolveExpectedOwnership) } : {}),
    };
  });
}
