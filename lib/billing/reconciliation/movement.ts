import "server-only";
import { Prisma, type PrismaClient, type WorkspaceRole } from "@prisma/client";
import { z } from "zod";
import { canManageWorkspaceBilling } from "@/lib/auth/billing-governance";
import { readEvidence, ref, type ReservationRow } from "./evidence";

export const SETTLEMENT_MOVEMENT_VERSION = "billing-settlement-movement/v1";
const identity = z.strictObject({ userId: ref, workspaceId: ref, grantId: ref });
const lookup = z.strictObject({ workspaceId: ref, operationRef: ref });
export type SettlementMovementActor = z.infer<typeof identity>;
export type SettlementMovementQuery = z.infer<typeof lookup>;
export type SettlementMovementResult =
  | { ok: false; code: "request_invalid" | "movement_forbidden" | "movement_unavailable" | "movement_conflict" | "query_failed" }
  | { ok: true; version: typeof SETTLEMENT_MOVEMENT_VERSION; basis: "settlement_transaction"; evidenceRef: string;
    workspaceId: string; operationRef: string; billingEventRef: string; payerAccountId: string;
    reservationId: string; chargeId: string; transactionIds: string[];
    walletBeforeFen: string; walletAfterFen: string; creditUsedBeforeFen: string; creditUsedAfterFen: string; overdraftDrawFen: string };

const forbidden = { ok: false, code: "movement_forbidden" } as const;
const unavailable = { ok: false, code: "movement_unavailable" } as const;
const conflict = { ok: false, code: "movement_conflict" } as const;

// Current reads serialize with revocation. Both the authenticated identity and the separate grant must still hold.
// MySQL collations can ignore case or padding. Check all identifiers and the unscoped membership exactly.
async function authorize(tx: Prisma.TransactionClient, actor: SettlementMovementActor, operationRef: string) {
  const [member] = await tx.$queryRaw<{ userId: string; workspaceId: string; id: string; role: WorkspaceRole;
    accessScope: string | null }[]>`SELECT m.userId, m.workspaceId, w.id, m.role, m.accessScope
    FROM Membership m JOIN Workspace w ON w.id = m.workspaceId
    WHERE m.workspaceId = ${actor.workspaceId} AND m.userId = ${actor.userId}
      AND m.status = 'ACTIVE' AND w.status = 'ACTIVE' FOR SHARE`;
  if (!member || member.userId !== actor.userId || member.workspaceId !== actor.workspaceId || member.id !== actor.workspaceId ||
      (member.accessScope !== null && member.accessScope !== "") || !canManageWorkspaceBilling(member.role)) return null;
  const [grant] = await tx.$queryRaw<{ id: string; workspaceId: string; userId: string; operationRef: string;
    payerAccountId: string; validUntil: Date }[]>`SELECT id, workspaceId, userId, operationRef, payerAccountId, validUntil
    FROM BillingMovementReadGrant WHERE id = ${actor.grantId} AND revokedAt IS NULL
      AND validFrom <= UTC_TIMESTAMP(3) AND UTC_TIMESTAMP(3) < validUntil FOR SHARE`;
  if (!grant || grant.id !== actor.grantId || grant.userId !== actor.userId || grant.workspaceId !== actor.workspaceId ||
      grant.operationRef !== operationRef || !ref.safeParse(grant.payerAccountId).success) return null;
  return grant;
}

async function original(tx: Prisma.TransactionClient, { workspaceId, operationRef }: SettlementMovementQuery,
  payerAccountId: string): Promise<SettlementMovementResult> {
  // No date filter or live binding. A rebind can leave two reservations with this reference in different periods.
  const scope = Prisma.sql`subjectWorkspaceId = ${workspaceId} AND operationRef = ${operationRef}
    AND CAST(subjectWorkspaceId AS BINARY) = CAST(${workspaceId} AS BINARY)
    AND CAST(operationRef AS BINARY) = CAST(${operationRef} AS BINARY)`;
  const rows = await tx.$queryRaw<ReservationRow[]>`
    SELECT /*+ MAX_EXECUTION_TIME(5000) */ id, subjectWorkspaceId, payerAccountId, operationRef, reservedAt,
      dayKey, state, resolvedAt, billingMode, admission, grantId, billingEventRef, meterUnit, quantity, chargeFen,
      priceVersionId, priceContentHash, resolutionKey, resolutionEvidenceRef
    FROM BillingReservation WHERE ${scope} AND payerAccountId = ${payerAccountId}
      AND CAST(payerAccountId AS BINARY) = CAST(${payerAccountId} AS BINARY) LIMIT 2`;
  // A missing order and another payer's order are indistinguishable. Only after this check count across payers.
  if (!rows.length) return forbidden;
  if (rows.length !== 1) return conflict;
  const [r] = rows;
  if (r.payerAccountId !== payerAccountId) return forbidden;
  const [row] = await readEvidence(tx, rows, scope);
  if (row.operationCount !== 1 || row.evidenceStatus === "mismatch") return conflict;
  if (row.evidenceStatus !== "posted" || !row.charge) return unavailable;
  const m = await tx.billingSettlementMovement.findUnique({ where: { reservationId: r.id }, select: {
    evidenceRef: true, reservationId: true, payerAccountId: true, chargeId: true, chargeTransactionId: true,
    creditTransactionId: true, overdraftTransactionId: true, walletBeforeFen: true, walletAfterFen: true,
    creditUsedBeforeFen: true, creditUsedAfterFen: true,
  } });
  if (!m) return unavailable;
  const credit = row.funds.find(t => t.kind === "credit_draw");
  const overdraft = row.funds.find(t => t.kind === "overdraft_draw");
  const transactionIds = [m.creditTransactionId, m.overdraftTransactionId, m.chargeTransactionId]
    .filter((id): id is string => id !== null);
  if (m.reservationId !== r.id || m.payerAccountId !== payerAccountId || m.chargeId !== row.charge.chargeId ||
      m.chargeTransactionId !== row.charge.fundsTransactionId || m.creditTransactionId !== (credit?.transactionId ?? null) ||
      m.overdraftTransactionId !== (overdraft?.transactionId ?? null) || new Set(transactionIds).size !== row.funds.length ||
      !ref.safeParse(m.evidenceRef).success || m.evidenceRef === r.resolutionEvidenceRef) return conflict;

  // The independent journal must explain the snapshots. It can never supply a missing snapshot.
  const borrowed = BigInt(credit?.entries[0].amountFen ?? 0);
  const overdrawn = BigInt(overdraft?.entries[0].amountFen ?? 0);
  const amount = BigInt(row.charge.chargeFen);
  const shortfall = amount > m.walletBeforeFen ? amount - m.walletBeforeFen : BigInt(0);
  if (borrowed + overdrawn !== shortfall || m.creditUsedAfterFen - m.creditUsedBeforeFen !== borrowed ||
      m.walletAfterFen - m.walletBeforeFen !== shortfall - amount) return conflict;
  return { ok: true, version: SETTLEMENT_MOVEMENT_VERSION, basis: "settlement_transaction", evidenceRef: m.evidenceRef,
    workspaceId, operationRef, billingEventRef: r.billingEventRef, payerAccountId, reservationId: r.id,
    chargeId: m.chargeId, transactionIds, walletBeforeFen: m.walletBeforeFen.toString(), walletAfterFen: m.walletAfterFen.toString(),
    creditUsedBeforeFen: m.creditUsedBeforeFen.toString(), creditUsedAfterFen: m.creditUsedAfterFen.toString(),
    overdraftDrawFen: overdrawn.toString() };
}

/** Internal host only. Never source the actor from query parameters or expose this result in member reconciliation. */
export async function readSettlementMovement(client: PrismaClient, actor: SettlementMovementActor,
  query: SettlementMovementQuery): Promise<SettlementMovementResult> {
  const who = identity.safeParse(actor);
  if (!who.success) return forbidden;
  const parsed = lookup.safeParse(query);
  if (!parsed.success) return { ok: false, code: "request_invalid" };
  if (parsed.data.workspaceId !== who.data.workspaceId) return forbidden;
  try {
    return await client.$transaction(async tx => {
      const grant = await authorize(tx, who.data, parsed.data.operationRef);
      if (!grant) return forbidden;
      const result = await original(tx, parsed.data, grant.payerAccountId);
      const [clock] = await tx.$queryRaw<{ now: Date }[]>`SELECT UTC_TIMESTAMP(3) AS now`;
      return clock.now < grant.validUntil ? result : forbidden;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 5000, timeout: 10000 });
  } catch {
    return { ok: false, code: "query_failed" };
  }
}
