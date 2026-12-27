import "server-only";
import { createHash } from "node:crypto";
import { Prisma, type PrismaClient, type BillingReservation, type FundsJournalEntry } from "@prisma/client";
import { z } from "zod";
import { canManageWorkspaceBilling } from "@/lib/auth/billing-governance";
import { readEvidence, ref, type ReservationRow, type expectedOwnership } from "./evidence";

export const BILLING_RECONCILIATION_VERSION = "billing-reconciliation/v1";
const identity = z.strictObject({ userId: ref, workspaceId: ref });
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
