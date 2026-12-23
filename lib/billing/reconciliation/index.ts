import "server-only";
import { createHash } from "node:crypto";
import { Prisma, type PrismaClient, type BillingReservation, type FundsJournalEntry } from "@prisma/client";
import { z } from "zod";
import { canManageWorkspaceBilling } from "@/lib/auth/billing-governance";
import { chargeOperationKey, creditDrawOperationKey, settleDrawSourceRef } from "../funds/funds-journal";

export const BILLING_RECONCILIATION_VERSION = "billing-reconciliation/v1";
const ref = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,190}$/);
const identity = z.strictObject({ userId: ref, workspaceId: ref });
const expectedOwnership = z.strictObject({ workspaceId: ref, operationRef: ref, payerAccountId: ref, grantId: ref });
const day = z.iso.date().regex(/^[1-9]/);
const filters = z.strictObject({
  workspaceId: ref, fromDay: day, toDay: day, operationRef: ref.optional(),
  limit: z.int().min(1).max(100).default(50), cursor: z.string().min(1).max(256).optional(),
}).refine(({ fromDay, toDay }) => fromDay <= toDay && Date.parse(toDay) - Date.parse(fromDay) <= 30 * 86400000);

export type BillingReconciliationActor = z.infer<typeof identity>;
export type BillingReconciliationQuery = z.input<typeof filters>;
type Query = z.output<typeof filters>;
type Failure = "request_invalid" | "reconciliation_forbidden" | "query_timeout" | "query_failed";
export type BillingEvidenceStatus = "none" | "posted" | "mismatch";
export type BillingOwnershipStatus = "match" | "mismatch" | "insufficient";
export type BillingExpectedOwnership = z.infer<typeof expectedOwnership>;
/** Synchronous lookup in the host's trusted, preloaded reservation history. Never use request values or live bindings. */
export type BillingOwnershipResolver = (key: Readonly<Pick<BillingReconciliationRow,
  "workspaceId" | "operationRef" | "reservationId" | "reservedAt" | "dayKey">>) => BillingExpectedOwnership | null | undefined;
export type BillingReconciliationFundsKind = "charge" | "credit_draw" | "overdraft_draw";
export type BillingReconciliationRow = Pick<BillingReservation,
  "operationRef" | "dayKey" | "state" | "billingMode" | "billingEventRef" | "meterUnit" | "priceVersionId" | "priceContentHash"> & {
  workspaceId: string;
  operationCount: number;
  reservationId: string;
  reservedAt: string;
  resolvedAt: string | null;
  quantity: string;
  capFen: string;
  charge: {
    chargeId: string; quantity: string; chargeFen: string; createdAt: string; fundsTransactionId: string | null;
  } | null;
  funds: {
    transactionId: string;
    kind: BillingReconciliationFundsKind;
    entries: (Pick<FundsJournalEntry, "account" | "direction"> & { entryId: string; amountFen: string })[];
  }[];
  evidenceStatus: BillingEvidenceStatus;
  ownershipStatus?: BillingOwnershipStatus;
};
export type BillingReconciliationResult =
  | { ok: false; code: Failure }
  | { ok: true; version: typeof BILLING_RECONCILIATION_VERSION; rows: BillingReconciliationRow[]; nextCursor: string | null };

// A checksum to catch mixed scans, never authority. Every anchor must itself belong to the authorized result set.
function cursorFor(userId: string, q: Query, id: string) {
  const scope = [BILLING_RECONCILIATION_VERSION, userId, q.workspaceId, q.fromDay, q.toDay, q.operationRef, q.limit, id];
  return createHash("sha256").update(JSON.stringify(scope)).digest("hex") + "." + id;
}

async function authorized(tx: Prisma.TransactionClient, actor: BillingReconciliationActor) {
  const member = await tx.membership.findUnique({
    where: { workspaceId_userId: actor },
    select: { userId: true, workspaceId: true, role: true, status: true, accessScope: true,
      workspace: { select: { id: true, status: true } } },
  });
  // Membership ids can compare case-insensitively in MySQL. The authenticated values must match byte for byte.
  return member && member.userId === actor.userId && member.workspaceId === actor.workspaceId &&
    member.workspace.id === actor.workspaceId && member.workspace.status === "ACTIVE" && member.status === "ACTIVE" &&
    (member.accessScope === null || member.accessScope === "") && canManageWorkspaceBilling(member.role);
}

async function page(tx: Prisma.TransactionClient, actor: BillingReconciliationActor, q: Query, anchorId?: string,
  resolveExpectedOwnership?: BillingOwnershipResolver)
  : Promise<BillingReconciliationResult> {
  if (!await authorized(tx, actor)) return { ok: false, code: "reconciliation_forbidden" };
  // Keep indexed equalities alongside byte checks: even the binary column collations can ignore trailing spaces.
  const period = Prisma.sql`subjectWorkspaceId = ${q.workspaceId}
    AND CAST(subjectWorkspaceId AS BINARY) = CAST(${q.workspaceId} AS BINARY)
    AND dayKey BETWEEN ${q.fromDay} AND ${q.toDay}`;
  const scope = q.operationRef ? Prisma.sql`${period} AND operationRef = ${q.operationRef}
    AND CAST(operationRef AS BINARY) = CAST(${q.operationRef} AS BINARY)` : period;
  let after = Prisma.empty;
  if (anchorId) {
    const [anchor] = await tx.$queryRaw<Pick<BillingReservation, "id" | "dayKey" | "reservedAt">[]>`
      SELECT id, dayKey, reservedAt FROM BillingReservation WHERE id = ${anchorId} AND ${scope}`;
    if (anchor?.id !== anchorId) return { ok: false, code: "request_invalid" };
    // dayKey is frozen from reservedAt in the billing timezone. Seek using the full index order, including ties.
    after = Prisma.sql`AND (dayKey < ${anchor.dayKey} OR (dayKey = ${anchor.dayKey} AND
      (reservedAt < ${anchor.reservedAt} OR (reservedAt = ${anchor.reservedAt} AND id < ${anchor.id}))))`;
  }

  const found = await tx.$queryRaw<ReservationRow[]>`
    SELECT /*+ MAX_EXECUTION_TIME(5000) */ id, subjectWorkspaceId, payerAccountId, operationRef, reservedAt,
      dayKey, state, resolvedAt, billingMode, admission, grantId, billingEventRef, meterUnit, quantity, chargeFen,
      priceVersionId, priceContentHash, resolutionKey, resolutionEvidenceRef
    FROM BillingReservation WHERE ${scope} ${after}
    ORDER BY dayKey DESC, reservedAt DESC, id DESC LIMIT ${q.limit + 1}`;
  const selected = found.slice(0, q.limit);
  const rows = selected.length ? await readEvidence(tx, selected, period, resolveExpectedOwnership) : [];
  return { ok: true, version: BILLING_RECONCILIATION_VERSION, rows,
    nextCursor: found.length > q.limit ? cursorFor(actor.userId, q, selected[q.limit - 1].id) : null };
}

function isTimeout(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const e = error as { name?: string; code?: string; errorCode?: string; meta?: { code?: unknown }; message?: string };
  const code = e.code ?? e.errorCode;
  return e.name === "TimeoutError" || code === "P1002" || code === "P1008" || code === "P2024" ||
    (code === "P2028" && /timed? out|timeout|expired|in the given time/i.test(e.message ?? "")) ||
    (code === "P2010" && ["1205", "3024"].includes(String(e.meta?.code)));
}

/** Server only. The host supplies the authenticated member and current workspace separately from the untrusted filters. */
export async function readBillingReconciliation(client: PrismaClient, actor: BillingReconciliationActor,
  query: BillingReconciliationQuery, resolveExpectedOwnership?: BillingOwnershipResolver): Promise<BillingReconciliationResult> {
  const who = identity.safeParse(actor);
  if (!who.success) return { ok: false, code: "reconciliation_forbidden" };
  const parsed = filters.safeParse(query);
  if (!parsed.success || (resolveExpectedOwnership !== undefined && typeof resolveExpectedOwnership !== "function")) {
    return { ok: false, code: "request_invalid" };
  }
  const q = parsed.data;
  if (who.data.workspaceId !== q.workspaceId) return { ok: false, code: "reconciliation_forbidden" };
  const anchorId = q.cursor?.slice(q.cursor.indexOf(".") + 1);
  if (q.cursor && (!anchorId || !ref.safeParse(anchorId).success || cursorFor(who.data.userId, q, anchorId) !== q.cursor)) {
    return { ok: false, code: "request_invalid" };
  }
  try {
    return await client.$transaction(tx => page(tx, who.data, q, anchorId, resolveExpectedOwnership), {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 5000, timeout: 10000,
    });
  } catch (error) {
    return { ok: false, code: isTimeout(error) ? "query_timeout" : "query_failed" };
  }
}

type ReservationRow = Pick<BillingReservation, "id" | "subjectWorkspaceId" | "payerAccountId" | "operationRef" |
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
async function readEvidence(tx: Prisma.TransactionClient, reservations: ReservationRow[], period: Prisma.Sql,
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
