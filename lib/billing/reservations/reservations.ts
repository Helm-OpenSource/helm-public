import "server-only";
import { runPrepaidWindow, type WindowAuthority, type WindowOrder } from "../prepaid/window-transaction";
import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { availableCreditFen, CreditFacilityRefusal, drawCreditShortfallInTransaction } from "../credit/credit-facilities";
import { FundsRefusal, heldEnforceFenInTransaction, postSettleChargeFundsInTransaction,
  settleDrawSourceRef } from "../funds/funds-journal";
import { recordSettlementMovement, settlementSnapshot } from "./settlement-movement";
import { MAX_FEN } from "../funds/money";
import { resolvePayerForWorkspaceInTransaction } from "../payer/payer-accounts";
import { quotedGrant, reservationCeilings } from "../renewals/windows";
import { type BillingPeriodKeys, chargeFenForQuantity, lockSpendGrantForUseInTransaction, SpendGrantRefusal,
  type SpendGrantRefusalCode, type SpendGrantRow } from "../grants/price-grants";

/**
 * Billing V1 S3-b reservations on the S3 internal protocol (docs/operations/BILLING_RESERVATIONS.md); nothing auto-releases and
 * shadow never moves money. Lock order: Membership -> PayerAccount FOR UPDATE (per-payer mutex) -> (reserve: the workspace's
 * PayerScopeBinding FOR SHARE; revokeBinding takes no PayerAccount lock, it serializes with reserve on this row) -> SpendGrant -> BudgetBucket
 * day, month -> (reserve: CreditFacility) -> BillingReservation -> (settle: the S3-e credit draw's order) -> FundsTransaction ->
 * FundsAccountProjection; the bucket CAS and limit guard in the UPDATE's own WHERE are the second line.
 */
export type BillingRejectCode = "billing_mode_off" | "insufficient_funds" | "limit_exceeded" | "grant_not_active" |
  "grant_price_version_mismatch" | "grant_meter_mismatch" | "grant_charge_zero" | "idempotency_conflict" |
  "reservation_state_conflict" | "quantity_exceeds_reservation" | "service_unauthorized" | "core_unavailable" |
  "unknown_resolution_conflict" | "request_invalid" | "mode_mismatch"; // request_invalid (v3.2), mode_mismatch (v3.4)

export class BillingReject extends Error {
  constructor(readonly code: BillingRejectCode) { super(code); this.name = "BillingReject"; }
}
const GRANT_REJECTS: Partial<Record<SpendGrantRefusalCode, BillingRejectCode>> = {
  // Only an explicit off payer is billing_mode_off; an unknown or suspended payer fails closed as grant_not_active (v3.2).
  payer_billing_off: "billing_mode_off", payer_account_unavailable: "grant_not_active", grant_not_active: "grant_not_active",
  grant_unavailable: "grant_not_active", grant_outside_validity: "grant_not_active", price_version_not_effective: "grant_not_active",
  price_version_unavailable: "grant_not_active", grant_per_charge_exceeded: "limit_exceeded",
  grant_daily_limit_exceeded: "limit_exceeded", grant_monthly_limit_exceeded: "limit_exceeded",
  grant_price_version_mismatch: "grant_price_version_mismatch", grant_meter_mismatch: "grant_meter_mismatch",
  grant_charge_zero: "grant_charge_zero", grant_input_invalid: "request_invalid", price_input_invalid: "request_invalid",
  price_amount_out_of_range: "request_invalid",
};
const FUNDS_REJECTS: Partial<Record<FundsRefusal["code"], BillingRejectCode>> = { funds_insufficient: "insufficient_funds",
  payer_billing_off: "billing_mode_off", payer_account_unavailable: "grant_not_active", funds_write_conflict: "core_unavailable" };
// A settle shortfall the credit line cannot cover is insufficient_funds (retryable, never a release; protocol v3.5 §3).
const CREDIT_REJECTS: Partial<Record<CreditFacilityRefusal["code"], BillingRejectCode>> = { credit_insufficient: "insufficient_funds",
  credit_not_active: "insufficient_funds", payer_account_unavailable: "grant_not_active", credit_write_conflict: "core_unavailable",
  credit_operation_conflict: "idempotency_conflict" }; // a recorded draw under this reservation's key that does not fit this settle
/** Maps refusals to `{ ok: false, code }`. An invariant breach or unexpected error propagates (the S3-b3 route answers internal_error). */
export async function asBillingResult<T extends object>(work: Promise<T>): Promise<({ ok: true } & T) | { ok: false; code: BillingRejectCode }> {
  try { return { ok: true, ...(await work) }; } catch (error) {
    if (error instanceof BillingReject) return { ok: false, code: error.code };
    const mapped = error instanceof SpendGrantRefusal ? GRANT_REJECTS[error.code]
      : error instanceof FundsRefusal ? FUNDS_REJECTS[error.code]
        : error instanceof CreditFacilityRefusal ? CREDIT_REJECTS[error.code] : undefined;
    if (mapped) return { ok: false, code: mapped };
    // Write conflict (P2002 or raw 1062), serialization failure, deadlock (1213) or lock wait timeout (1205): nothing committed;
    // retry the same key, which replays or refuses precisely under the PayerAccount lock.
    if (error instanceof Prisma.PrismaClientKnownRequestError && (error.code === "P2002" || error.code === "P2034" ||
        (error.code === "P2010" && ["1213", "1205", "1062"].includes(String((error.meta as { code?: unknown } | undefined)?.code))))) {
      return { ok: false, code: "core_unavailable" };
    }
    throw error;
  }
}

const ZERO = BigInt(0);
const RELEASE_REASONS = ["not_executed", "failed", "partial_unusable"] as const;
export type ReleaseReasonCode = (typeof RELEASE_REASONS)[number];
/** The authenticated service identity (BillingServiceGrant in S3-b3); never a user. */
export type ServiceActor = { type: "SYSTEM"; ref: string };
function reject(code: BillingRejectCode): never { throw new BillingReject(code); }
function reference(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,190}$/.test(value)) reject("request_invalid");
}
// v3.9 billing service actor `billing-service:<issuerRef>/<grantId>` (issuerRef as the BillingServiceGrant_issuer CHECK, grantId
// as the route header). One pattern for both the format check and the owner, so a ref under this prefix either has exactly
// this shape or is refused: it can never fall back to being owned by its literal ref.
const BILLING_SERVICE_ACTOR = /^billing-service:([a-z0-9][a-z0-9._-]{0,63})\/[a-z0-9][a-z0-9_-]{2,63}$/;
function serviceActor(actor: ServiceActor) {
  if (!actor || actor.type !== "SYSTEM") reject("request_invalid");
  reference(actor.ref);
  if (actor.ref.startsWith("billing-service:") && !BILLING_SERVICE_ACTOR.test(actor.ref)) reject("request_invalid");
  return `SYSTEM:${actor.ref}`;
}
/** Positive integer decimal string (no sign, no leading zero) within the fen bound. */
function positiveQuantity(value: unknown) {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,15}$/.test(value) || BigInt(value) > MAX_FEN) reject("request_invalid");
  return BigInt(value);
}
function invariantBreach(): never { throw new Error("reservation_invariant_breach"); }
// No automatic retry: a retried call with the same idempotencyKey replays or refuses, it never takes a second effect.
// READ COMMITTED (S3-w review P1): under REPEATABLE READ the locking reads of a not-yet-existing key (funds `credit-draw:` /
// `charge:` replay checks) gap-lock the unique index across payers, and the two inserts that follow deadlocked (1213) settles of
// different payers. RC takes no gap locks; correctness rests on the PayerAccount FOR UPDATE mutex (every reservation, credit and
// wallet writer of a payer takes it first) plus the unique keys, and every plain read sees the latest commit. Needs ROW binlog.
const run = <T>(client: PrismaClient, body: (tx: Prisma.TransactionClient) => Promise<T>) =>
  client.$transaction(body, { maxWait: 5000, timeout: 10000, isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

function idempotencyKey(value: unknown) { if (typeof value !== "string" || !/^[A-Za-z0-9:_-]{8,128}$/.test(value)) reject("request_invalid"); }
export type SubjectScope = { kind: "workspace"; workspaceId: string } | { kind: "vault"; vaultId: string };
/** vault scopes need consumer payers (S3-f); until then request_invalid (protocol v3.2). Returns the workspace id. */
function workspaceScope(scope: SubjectScope | undefined) {
  if (!scope || typeof scope !== "object" || scope.kind !== "workspace") reject("request_invalid");
  reference(scope.workspaceId);
  return scope.workspaceId;
}
export type ReserveRequest = { idempotencyKey: string; operationRef: string;
  /** The workspace the work is for; Core resolves its current binding and requires it to name `payerRef` (P1-1). */
  subjectScope: SubjectScope; payerRef: string; grantId: string;
  priceVersionId: string; billingEventRef: string; meterUnit: string; quantity: string;
  /** v3.4: the payer's actual mode must equal it, else `mode_mismatch` and nothing is held (not part of the content hash). */
  expectedMode?: Mode;
  /**
   * C-OD (v3.10 clause 1): `post_delivery` reserves work already delivered, so the funds check is skipped (mode, binding, grant,
   * limits and price still apply) and only such a reservation's settle overdraws its tail (never refused by the soft limit). The
   * internal route does not accept this field in this slice (strict shape: request_invalid). Part of the content hash when present.
   */
  admission?: "post_delivery" };

/** Pure validation; the content hash binds the key to everything the caller chose (never the server-derived time or price). */
export function normalizeReserve(actor: ServiceActor, req: ReserveRequest) {
  const createdBy = serviceActor(actor);
  if (!req || typeof req !== "object") reject("request_invalid");
  idempotencyKey(req.idempotencyKey);
  const workspaceId = workspaceScope(req.subjectScope);
  for (const value of [req.operationRef, req.payerRef, req.grantId, req.priceVersionId, req.billingEventRef]) reference(value);
  if (typeof req.meterUnit !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(req.meterUnit)) reject("request_invalid");
  const quantity = positiveQuantity(req.quantity);
  if (req.expectedMode !== undefined && req.expectedMode !== "shadow" && req.expectedMode !== "enforce") reject("request_invalid");
  if (req.admission !== undefined && req.admission !== "post_delivery") reject("request_invalid");
  const postDelivery = req.admission === "post_delivery";
  // A standard reserve keeps its v2 hash; post_delivery adds the field, so the same key cannot switch admission on replay.
  const content = { v: 2, operationRef: req.operationRef, workspaceId, payerRef: req.payerRef, grantId: req.grantId,
    priceVersionId: req.priceVersionId, billingEventRef: req.billingEventRef, meterUnit: req.meterUnit, quantity: req.quantity,
    ...(postDelivery ? { admission: req.admission } : {}) };
  return { createdBy, workspaceId, quantity, postDelivery,
    contentHash: createHash("sha256").update(JSON.stringify(content)).digest("hex") };
}

/**
 * The workspace's current active binding (S1-c resolver: it share-locks the binding row, so a concurrent revoke either committed
 * first and is seen here, or waits for this transaction). Unbound, revoked, or a suspended / non-CNY payer: `unresolved`.
 */
async function workspaceBinding(tx: Prisma.TransactionClient, workspaceId: string, unresolved: BillingRejectCode, personal = false) {
  try { return await resolvePayerForWorkspaceInTransaction(tx, workspaceId, personal ? "consumer" : "enterprise_contract"); } catch (error) {
    if (error instanceof Error && error.message === "payer_unresolved") reject(unresolved);
    if (error instanceof Error && error.message === "payer_account_unavailable") reject("grant_not_active");
    throw error;
  }
}

async function lockPayerRow(tx: Prisma.TransactionClient, payerAccountId: string, personal = false) {
  const [payer] = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM PayerAccount
    WHERE id = ${payerAccountId} AND kind = ${personal ? "consumer" : "enterprise_contract"} AND CAST(id AS BINARY) = CAST(${payerAccountId} AS BINARY) FOR UPDATE`;
  if (!payer) reject("grant_not_active"); // an unknown payer fails closed, never "unbilled"
}

type Mode = "shadow" | "enforce";
type BucketRow = { periodKind: "day" | "month"; periodKey: string; settledFen: bigint; reservedFen: bigint; version: number };
/** Locks the mode's day, month buckets (creating zero rows); plain existence read under PayerAccount avoids cross-payer gap locks. */
export async function lockBuckets(tx: Prisma.TransactionClient, grant: Pick<SpendGrantRow, "id" | "payerAccountId">,
  keys: BillingPeriodKeys, billingMode: Mode) {
  const rows: BucketRow[] = [];
  for (const [periodKind, periodKey] of [["day", keys.day], ["month", keys.month]] as const) {
    const id = { grantId: grant.id, billingMode, periodKind, periodKey };
    if (!await tx.budgetBucket.findUnique({ where: { grantId_billingMode_periodKind_periodKey: id }, select: { version: true } })) {
      await tx.budgetBucket.create({ data: { ...id, payerAccountId: grant.payerAccountId } });
    }
    const [row] = await tx.$queryRaw<BucketRow[]>`SELECT periodKind, periodKey, settledFen, reservedFen, version FROM BudgetBucket
      WHERE grantId = ${grant.id} AND billingMode = ${billingMode} AND periodKind = ${periodKind} AND periodKey = ${periodKey} FOR UPDATE`;
    if (!row) invariantBreach();
    rows.push({ ...row, settledFen: BigInt(row.settledFen), reservedFen: BigInt(row.reservedFen), version: Number(row.version) });
  }
  return rows;
}
/** Version-CAS counter move; `ceiling` (reserve only) keeps settled + reserved within the grant limit in the same statement. */
export async function moveBucket(tx: Prisma.TransactionClient, grantId: string, billingMode: Mode, bucket: BucketRow,
  move: { reservedDelta: bigint; settledDelta: bigint; ceiling: bigint | null }) {
  const changed = await tx.$executeRaw`UPDATE BudgetBucket SET reservedFen = reservedFen + ${move.reservedDelta},
    settledFen = settledFen + ${move.settledDelta}, version = version + 1, updatedAt = CURRENT_TIMESTAMP(3)
    WHERE grantId = ${grantId} AND billingMode = ${billingMode} AND periodKind = ${bucket.periodKind} AND periodKey = ${bucket.periodKey}
      AND version = ${bucket.version} AND reservedFen + ${move.reservedDelta} >= 0
      ${move.ceiling === null ? Prisma.empty
    : Prisma.sql`AND settledFen + reservedFen + ${move.reservedDelta} + ${move.settledDelta} <= ${move.ceiling}`}`;
  // Under the PayerAccount lock a miss means the counters disagree with the reservations: fail the whole transaction.
  if (changed !== 1) invariantBreach();
}

/** Under the payer lock, probe each unique key separately. An OR can scan the payer's entire history.
 * A key match with the exact operation already proves both keys refer to that one row. */
export async function findReservationForReplay(tx: Prisma.TransactionClient, payerAccountId: string,
  { idempotencyKey, operationRef }: Pick<ReserveRequest, "idempotencyKey" | "operationRef">) {
  const row = await tx.billingReservation.findUnique({ where: {
    payerAccountId_idempotencyKey: { payerAccountId, idempotencyKey },
  } });
  if (row) {
    if (row.idempotencyKey !== idempotencyKey || row.operationRef !== operationRef) reject("idempotency_conflict");
    return row;
  }
  const conflict = await tx.billingReservation.findUnique({ where: {
    payerAccountId_operationRef: { payerAccountId, operationRef },
  }, select: { id: true } });
  if (conflict) reject("idempotency_conflict");
  return null;
}

/** Reserve: idempotent by (payer, key) + content hash, one per (payer, operationRef); any refusal rolls back, key unused. */
// Plain reads require READ COMMITTED and the payer lock before reading holds or balances.
async function reserveInTransaction(tx: Prisma.TransactionClient, actor: ServiceActor, req: ReserveRequest, personal = false, attribution?: BillingPeriodKeys) {
  const { createdBy, workspaceId, quantity, postDelivery, contentHash } = normalizeReserve(actor, req);
  const payerAccountId = req.payerRef;
  await lockPayerRow(tx, payerAccountId, personal);
  // Every reservation writer holds this PayerAccount lock, so a plain read now sees any committed row; a stale caller snapshot
  // can only miss one and then hit a unique key (core_unavailable, retry replays), never a second hold.
  const replay = await findReservationForReplay(tx, payerAccountId, req);
  // v3.8: a key is replayed only to the service identity that made the reservation.
  if (replay && (replay.contentHash !== contentHash || ownerOf(replay.createdBy) !== ownerOf(createdBy))) {
    reject("idempotency_conflict");
  }
  if (replay && req.expectedMode !== undefined && replay.billingMode !== req.expectedMode) reject("mode_mismatch");
  // A replay returns the recorded hold even after a later revoke: its binding was checked when it was made (and the content hash
  // covers the workspace), so a caller retrying a core_unavailable answer never strands a held reservation.
  if (replay) return reserved(replay.billingMode, replay.id, replay.state, replay.chargeFen, replay.priceContentHash, replay.dayKey, replay.monthKey);
  // P1-1 (S0 §2.2): the payer is the one the declared workspace is bound to now, never the caller's cached or chosen payerRef.
  // Under the PayerAccount lock, so the binding frozen below is the one this hold ran under; settle uses the frozen row (R05).
  const binding = await workspaceBinding(tx, workspaceId, "grant_not_active", personal);
  if (binding.payerAccountId !== payerAccountId) reject("grant_not_active");
  let buckets: BucketRow[] = [];
  const admitted = await lockSpendGrantForUseInTransaction(tx, { payerAccountId, grantId: req.grantId,
    priceVersionId: req.priceVersionId, billingEventRef: req.billingEventRef, meterUnit: req.meterUnit, quantity },
  async (grant, keys, mode) => {
    if (req.expectedMode !== undefined && mode !== req.expectedMode) reject("mode_mismatch"); // before any bucket row
    buckets = await lockBuckets(tx, grant, attribution ?? keys, mode);
    const used = (bucket: BucketRow) => bucket.settledFen + bucket.reservedFen;
    return { day: used(buckets[0]), month: used(buckets[1]) };
  });
  const { grant, chargeFen, billingMode } = admitted;
  const periodKeys = attribution ?? admitted.periodKeys;
  const limits = await reservationCeilings(tx, req, { ...admitted, periodKeys });
  if (chargeFen > limits.perChargeLimitFen) throw new SpendGrantRefusal("grant_per_charge_exceeded");
  for (const bucket of buckets) {
    const ceiling = bucket.periodKind === "day" ? limits.dailyLimitFen : limits.monthlyLimitFen;
    if (bucket.settledFen + bucket.reservedFen + chargeFen > ceiling) reject("limit_exceeded");
  }
  if (billingMode === "enforce" && !postDelivery) { // post_delivery: already delivered; settle records any tail as overdraft
    // Non-locking reads: every hold and wallet writer holds this PayerAccount lock, so each read (READ COMMITTED) is
    // current. FOR SHARE range locks here deadlocked first reserves across payers.
    const held = await heldEnforceFenInTransaction(tx, payerAccountId);
    const [wallet] = await tx.$queryRaw<Array<{ balanceFen: bigint }>>`SELECT balanceFen FROM FundsAccountProjection
      WHERE payerAccountId = ${payerAccountId} AND account = 'customer_wallet_available'`;
    const credit = personal ? ZERO : await availableCreditFen(tx, payerAccountId); // owner v3: wallet + remaining credit (S3-e) must cover the holds
    if (BigInt(wallet?.balanceFen ?? ZERO) + credit - held < chargeFen) reject("insufficient_funds");
  }
  for (const bucket of buckets) {
    await moveBucket(tx, grant.id, billingMode, bucket, { reservedDelta: chargeFen, settledDelta: ZERO,
      ceiling: bucket.periodKind === "day" ? limits.dailyLimitFen : limits.monthlyLimitFen });
  }
  const row = await tx.billingReservation.create({ data: { payerAccountId, idempotencyKey: req.idempotencyKey,
    operationRef: req.operationRef, contentHash, grantId: grant.id, grantVersion: grant.version, productId: grant.productId,
    priceVersionId: admitted.priceVersionId, priceContentHash: admitted.priceContentHash, billingEventRef: req.billingEventRef,
    meterUnit: req.meterUnit, quantity, chargeFen, billingMode, reservedAt: admitted.at, dayKey: periodKeys.day,
    monthKey: periodKeys.month, createdBy, subjectWorkspaceId: workspaceId, payerBindingId: binding.bindingId,
    payerBindingVersion: binding.bindingVersion, admission: postDelivery ? "post_delivery" : "standard" } });
  return reserved(billingMode, row.id, row.state, chargeFen, row.priceContentHash, row.dayKey, row.monthKey);
}
// Only the verified window transaction can select the consumer writer. Generic service requests,
// post-delivery and single-reservation resolution remain enterprise-only.
export function prepaidWindow(client: PrismaClient, authority: WindowAuthority, action: "reserve" | "renew" | "lookup",
  input: WindowOrder, lease?: object) {
  return runPrepaidWindow(client, authority, action, input, (tx, req, keys) =>
    reserveInTransaction(tx, { type: "SYSTEM", ref: "prepaid-window" }, { ...req, expectedMode: "enforce" }, true, keys), lease);
}

/** Compose a standard hold in the caller's READ COMMITTED transaction. The caller must lock
 * the payer before any balance reads and let refusals escape the transaction for rollback. */
export async function reserveStandardInTransaction(tx: Prisma.TransactionClient, actor: ServiceActor,
  request: Omit<ReserveRequest, "admission" | "expectedMode">) {
  if ("$transaction" in tx || "admission" in request || "expectedMode" in request) reject("request_invalid");
  const result = await reserveInTransaction(tx, actor, { ...request, admission: undefined, expectedMode: "enforce" });
  if (result.mode !== "enforce" || result.state !== "held") reject("reservation_state_conflict");
  return result;
}

function reserved(mode: Mode, reservationId: string, state: string, capFen: bigint, priceContentHash: string, day: string, month: string) {
  const base = { reservationId, state, capFen: capFen.toString(), priceContentHash, periodKeys: { day, month } };
  return mode === "shadow" ? { mode, ...base, wouldChargeFen: base.capFen } : { mode, ...base };
}

type LockedReservation = { id: string; payerAccountId: string; operationRef: string; grantId: string; billingMode: Mode; priceVersionId: string;
  priceContentHash: string; quantity: bigint; chargeFen: bigint; reservedAt: Date; state: string; version: number; unknownKey: string | null;
  unknownEvidenceRef: string | null; resolutionKey: string | null; releaseReason: string | null; resolutionEvidenceRef: string | null;
  createdBy: string; admission: "standard" | "post_delivery" };
/**
 * v3.8/v3.9 owner of a reservation: a billing service actor (`SYSTEM:billing-service:<issuerRef>/<grantId>`) is owned by its
 * issuer, so a rotated grant of the same issuer keeps working; any other actor owns exactly its own ref.
 */
function ownerOf(createdBy: string) {
  const issuer = createdBy.startsWith("SYSTEM:") ? BILLING_SERVICE_ACTOR.exec(createdBy.slice(7))?.[1] : undefined;
  return issuer === undefined ? createdBy : `SYSTEM:billing-service:${issuer}`;
}
/**
 * Locks PayerAccount, the frozen-period buckets, then the row; the plain head read only finds immutable keys. `owner` is the
 * creating identity's owner for business settle/release/markUnknown: any other caller sees the reservation as absent
 * (`reservation_state_conflict`, before the operationRef check so nothing leaks); null only for the reconciliation channel.
 */
async function lockReservationForResolution(tx: Prisma.TransactionClient, reservationId: string, operationRef: string,
  owner: string | null) {
  reference(reservationId); reference(operationRef);
  const head = await tx.billingReservation.findUnique({ where: { id: reservationId },
    select: { payerAccountId: true, grantId: true, billingMode: true, dayKey: true, monthKey: true } });
  if (!head) reject("reservation_state_conflict"); // no such reservation (protocol v1 has no not-found code)
  await lockPayerRow(tx, head.payerAccountId);
  const buckets = await lockBuckets(tx, { id: head.grantId, payerAccountId: head.payerAccountId }, { day: head.dayKey, month: head.monthKey },
    head.billingMode);
  const [row] = await tx.$queryRaw<LockedReservation[]>`SELECT id, payerAccountId, operationRef, grantId, billingMode, priceVersionId,
    priceContentHash, quantity, chargeFen, reservedAt, state, version, unknownKey, unknownEvidenceRef, resolutionKey, releaseReason,
    resolutionEvidenceRef, createdBy, admission FROM BillingReservation WHERE id = ${reservationId} FOR UPDATE`;
  if (!row || row.id !== reservationId || row.grantId !== head.grantId || row.billingMode !== head.billingMode ||
      (owner !== null && ownerOf(row.createdBy) !== owner)) reject("reservation_state_conflict");
  if (row.operationRef !== operationRef) reject("idempotency_conflict");
  return { buckets, reservation: { ...row, quantity: BigInt(row.quantity), chargeFen: BigInt(row.chargeFen), version: Number(row.version) } };
}

/** A key used on another reservation of this payer is a conflict (checked under the PayerAccount lock, before the unique key). */
async function keyFree(tx: Prisma.TransactionClient, reservation: LockedReservation, column: "unknownKey" | "resolutionKey", key: string) {
  if (await tx.billingReservation.findFirst({ where: { payerAccountId: reservation.payerAccountId, [column]: key, NOT: { id: reservation.id } },
    select: { id: true } })) reject("idempotency_conflict");
}
/** State CAS: version and pre-state stay in the UPDATE's own WHERE; the trigger also whitelists the move. */
async function transition(tx: Prisma.TransactionClient, reservation: LockedReservation, set: Prisma.Sql) {
  const changed = await tx.$executeRaw`UPDATE BillingReservation SET ${set}, version = version + 1, updatedAt = CURRENT_TIMESTAMP(3)
    WHERE id = ${reservation.id} AND version = ${reservation.version} AND state = ${reservation.state}`;
  if (changed !== 1) reject("reservation_state_conflict");
}

export type MarkUnknownRequest = { idempotencyKey: string; reservationId: string; operationRef: string; evidenceRef: string };
/** held -> unknown: the outcome cannot be proven; the hold stays counted and is never released by time. */
export async function markUnknownInTransaction(tx: Prisma.TransactionClient, actor: ServiceActor, req: MarkUnknownRequest) {
  const owner = ownerOf(serviceActor(actor)); idempotencyKey(req?.idempotencyKey); reference(req.evidenceRef);
  const { reservation } = await lockReservationForResolution(tx, req.reservationId, req.operationRef, owner);
  if (reservation.unknownKey === req.idempotencyKey) {
    if (reservation.unknownEvidenceRef !== req.evidenceRef) reject("idempotency_conflict");
    return { state: reservation.state }; // replay reports the current state (it may have been resolved since)
  }
  if (reservation.state !== "held") reject("reservation_state_conflict");
  await keyFree(tx, reservation, "unknownKey", req.idempotencyKey);
  await transition(tx, reservation, Prisma.sql`state = 'unknown', unknownKey = ${req.idempotencyKey},
    unknownEvidenceRef = ${req.evidenceRef}, unknownAt = UTC_TIMESTAMP(3)`);
  return { state: "unknown" as const };
}

export type ReleaseRequest = { idempotencyKey: string; reservationId: string; operationRef: string; reasonCode: ReleaseReasonCode;
  evidenceRef: string };
/**
 * held -> released; the hold leaves its frozen-period buckets. The caller proves the work did not run (claim void), failed,
 * or is unusable (S0 §4) via evidenceRef. Same key + content replays.
 */
export async function releaseInTransaction(tx: Prisma.TransactionClient, actor: ServiceActor, req: ReleaseRequest) {
  if (!RELEASE_REASONS.includes(req?.reasonCode)) reject("request_invalid");
  return releaseFrom(tx, actor, req, req.reasonCode, false);
}
async function releaseFrom(tx: Prisma.TransactionClient, actor: ServiceActor, req: Omit<ReleaseRequest, "reasonCode">,
  reason: ReleaseReasonCode | "unknown_released", unknownOnly: boolean) {
  const resolvedBy = serviceActor(actor);
  idempotencyKey(req?.idempotencyKey); reference(req.evidenceRef);
  const { reservation, buckets } = await lockReservationForResolution(tx, req.reservationId, req.operationRef,
    unknownOnly ? null : ownerOf(resolvedBy));
  if (reservation.resolutionKey === req.idempotencyKey) {
    if (reservation.state !== "released" || reservation.releaseReason !== reason ||
        reservation.resolutionEvidenceRef !== req.evidenceRef) reject("idempotency_conflict");
    return { state: "released" as const };
  }
  assertResolvable(reservation.state, unknownOnly);
  await keyFree(tx, reservation, "resolutionKey", req.idempotencyKey);
  for (const bucket of buckets) {
    await moveBucket(tx, reservation.grantId, reservation.billingMode, bucket, { reservedDelta: -reservation.chargeFen, settledDelta: ZERO, ceiling: null });
  }
  await transition(tx, reservation, Prisma.sql`state = 'released', releaseReason = ${reason}, resolutionKey = ${req.idempotencyKey},
    resolutionEvidenceRef = ${req.evidenceRef}, resolvedBy = ${resolvedBy}, resolvedAt = UTC_TIMESTAMP(3)`);
  return { state: "released" as const };
}

export type SettleRequest = { idempotencyKey: string; reservationId: string; operationRef: string; quantityUsed: string;
  evidenceRef: string };
/**
 * held|unknown -> settled, exactly once. The charge is repriced from the frozen price row for `quantityUsed` (<= the reserved
 * quantity, so <= capFen), moves from reserved to settled in the reservation's frozen-period buckets (not settle time), posts a
 * balanced `charge` funds transaction (wallet debit, charge revenue credit; its audit and funds outbox) and a charge outbox row,
 * all in this transaction. An enforce wallet shortfall is first borrowed from credit (S3-w); for a post_delivery reservation (C-OD)
 * credit lends what it can and the rest is overdrawn in full, whatever the payer's soft limit. A refusal (e.g. a standard
 * reservation's wallet corrected below the hold and no credit left) leaves the reservation held.
 */
export async function settleInTransaction(tx: Prisma.TransactionClient, actor: ServiceActor, req: SettleRequest) {
  return settleFrom(tx, actor, req, false);
}
async function settleFrom(tx: Prisma.TransactionClient, actor: ServiceActor, req: SettleRequest, unknownOnly: boolean) {
  const resolvedBy = serviceActor(actor);
  idempotencyKey(req?.idempotencyKey); reference(req.evidenceRef);
  const quantityUsed = positiveQuantity(req.quantityUsed); // "0" is a release (protocol v2), not a settle
  const { reservation, buckets } = await lockReservationForResolution(tx, req.reservationId, req.operationRef,
    unknownOnly ? null : ownerOf(resolvedBy));
  if (reservation.resolutionKey === req.idempotencyKey) {
    const charge = await tx.billingCharge.findUnique({ where: { reservationId: reservation.id } });
    if (reservation.state !== "settled" || !charge || charge.quantity !== quantityUsed || charge.evidenceRef !== req.evidenceRef) {
      reject("idempotency_conflict");
    }
    return { state: "settled" as const, chargeId: charge.id, chargeFen: charge.chargeFen.toString() };
  }
  assertResolvable(reservation.state, unknownOnly);
  await keyFree(tx, reservation, "resolutionKey", req.idempotencyKey);
  if (quantityUsed > reservation.quantity) reject("quantity_exceeds_reservation");
  const [price] = await tx.$queryRaw<Array<{ unitPriceFenNumerator: bigint; unitPriceDenominator: bigint; contentHash: string }>>`
    SELECT unitPriceFenNumerator, unitPriceDenominator, contentHash FROM BillingPriceVersion WHERE id = ${reservation.priceVersionId} FOR SHARE`;
  if (!price || price.contentHash !== reservation.priceContentHash) invariantBreach();
  const chargeFen = chargeFenForQuantity(price, quantityUsed);
  if (chargeFen > reservation.chargeFen) invariantBreach(); // half-up of a smaller quantity never exceeds the cap
  for (const bucket of buckets) {
    await moveBucket(tx, reservation.grantId, reservation.billingMode, bucket, { reservedDelta: -reservation.chargeFen,
      settledDelta: chargeFen, ceiling: null });
  }
  // Shadow records the would-be charge only, and a 0-fen settle (smaller quantity, v3.5) has nothing to post: no draw, no funds.
  const posting = reservation.billingMode === "enforce" && chargeFen > ZERO;
  // Owner v3: the wallet pays first and the shortfall is borrowed from credit, then the wallet is charged in full and never goes
  // negative. C-OD (design §1.3, §2.5, v3.10 clauses 3-4): only a post_delivery reservation (delivered work, reserved without the
  // funds check) takes what credit can lend and overdraws all the rest; the soft limit never refuses it. Any other keeps the S3-w
  // rule (the whole shortfall from credit, else insufficient_funds). Bound to this locked reservation and its frozen
  // reservedAt; a replay returned above and never draws again.
  const before = posting ? await settlementSnapshot(tx, reservation.payerAccountId, "before") : null;
  const draw = posting ? await drawCreditShortfallInTransaction(tx, { payerAccountId: reservation.payerAccountId, chargeFen,
    sourceRef: settleDrawSourceRef(reservation.id), actor, reservedAt: reservation.reservedAt,
    upToAvailable: reservation.admission === "post_delivery" }) : null;
  // A draw already committed outside this transaction cannot be certified as part of this settlement.
  if (draw?.replayed) reject("idempotency_conflict");
  // One funds call posts the post_delivery overdraft (if any) and the charge together; it refuses a recorded one (replays above).
  const funds = !posting ? null : await postSettleChargeFundsInTransaction(tx, { payerAccountId: reservation.payerAccountId,
    reservationId: reservation.id, chargeFen, actor, evidenceRef: req.evidenceRef });
  const charge = await tx.billingCharge.create({ data: { reservationId: reservation.id, payerAccountId: reservation.payerAccountId,
    grantId: reservation.grantId, operationRef: reservation.operationRef, idempotencyKey: req.idempotencyKey,
    billingMode: reservation.billingMode, fundsTransactionId: funds?.transaction.id ?? null, priceVersionId: reservation.priceVersionId, priceContentHash: reservation.priceContentHash,
    quantity: quantityUsed, chargeFen, capFen: reservation.chargeFen, dayKey: buckets[0].periodKey, monthKey: buckets[1].periodKey,
    evidenceRef: req.evidenceRef, createdBy: resolvedBy } });
  if (posting) {
    if (!before || !draw || !funds) invariantBreach();
    await recordSettlementMovement(tx, { payerAccountId: reservation.payerAccountId, reservationId: reservation.id,
      chargeId: charge.id, before, charge: { id: funds.transaction.id, amountFen: chargeFen },
      credit: draw.fundsTransactionId ? { id: draw.fundsTransactionId, amountFen: draw.borrowedFen } : null,
      overdraft: funds.overdraftLeg });
  }
  await transition(tx, reservation, Prisma.sql`state = 'settled', resolutionKey = ${req.idempotencyKey},
    resolutionEvidenceRef = ${req.evidenceRef}, resolvedBy = ${resolvedBy}, resolvedAt = UTC_TIMESTAMP(3)`);
  const payload = JSON.stringify({ chargeId: charge.id, reservationId: reservation.id, mode: charge.billingMode, payerAccountId: charge.payerAccountId,
    operationRef: charge.operationRef, fundsTransactionId: charge.fundsTransactionId, quantity: quantityUsed.toString(),
    chargeFen: chargeFen.toString(), capFen: reservation.chargeFen.toString(), dayKey: charge.dayKey, monthKey: charge.monthKey,
    evidenceRef: charge.evidenceRef });
  await tx.billingOutbox.create({ data: { aggregateType: "BillingCharge", aggregateId: charge.id,
    eventType: charge.billingMode === "shadow" ? "billing.charge.shadow_settled" : "billing.charge.settled",
    payload, payloadHash: createHash("sha256").update(payload).digest("hex") } });
  return { state: "settled" as const, chargeId: charge.id, chargeFen: chargeFen.toString() };
}

function assertResolvable(state: string, unknownOnly: boolean) {
  if (unknownOnly ? state !== "unknown" : state !== "held") { // protocol v3.5: business settle/release only from held
    reject(unknownOnly ? "unknown_resolution_conflict" : "reservation_state_conflict");
  }
}

export type ResolveUnknownRequest = { idempotencyKey: string; reservationId: string; operationRef: string;
  outcome: "settled" | "released"; quantityUsed?: string; evidenceRef: string };
/**
 * Reconciliation / manual channel only (protocol v2 §5; route and operator entry are S3-b3 / S5): resolves an `unknown`
 * reservation on evidence, as settle (needs `quantityUsed`) or as release (reason `unknown_released`). Any other state is
 * `unknown_resolution_conflict`; a same-key replay returns the recorded result.
 */
export async function resolveUnknownInTransaction(tx: Prisma.TransactionClient, actor: ServiceActor,
  req: ResolveUnknownRequest): Promise<{ state: "settled"; chargeId: string; chargeFen: string } | { state: "released" }> {
  if (req?.outcome === "settled") return settleFrom(tx, actor, { ...req, quantityUsed: req.quantityUsed ?? "" }, true);
  if (req?.outcome !== "released" || req.quantityUsed !== undefined) reject("request_invalid");
  return releaseFrom(tx, actor, req, "unknown_released", true);
}

export type QuoteRequest = { subjectScope: SubjectScope; billingEventRef: string; meterUnit: string; quantity: string };
/**
 * Resolves payer, grant and price version for a subject (protocol v2 §3) so the business side never picks a grant. Advisory and
 * lock-free: `reserve` re-checks everything under lock. An unbound workspace or an off payer is `billing_mode_off` (not billed);
 * a suspended payer, no active, in-validity grant whose bound price matches the event and meter unit, or more than one, is `grant_not_active`.
 */
export async function quoteInTransaction(tx: Prisma.TransactionClient, actor: ServiceActor, req: QuoteRequest) {
  serviceActor(actor);
  const workspaceId = workspaceScope(req?.subjectScope);
  reference(req.billingEventRef); positiveQuantity(req.quantity);
  if (typeof req.meterUnit !== "string" || !/^[a-z][a-z0-9_]{0,31}$/.test(req.meterUnit)) reject("request_invalid");
  // No active binding: the workspace is not billed today (status quo). A suspended payer fails closed.
  const payer = await workspaceBinding(tx, workspaceId, "billing_mode_off");
  if (payer.billingMode === "off") reject("billing_mode_off");
  const grant = await quotedGrant(tx, payer.payerAccountId, req);
  return { payerRef: payer.payerAccountId, grantId: grant.id, priceVersionId: grant.priceVersionId,
    mode: payer.billingMode };
}

/** BillingCoreClient-shaped entry points; S3-b3 routes call these with the authenticated service identity. */
export const reserve = (client: PrismaClient, actor: ServiceActor, req: ReserveRequest) =>
  asBillingResult(run(client, tx => reserveInTransaction(tx, actor, req)));
export const markUnknown = (client: PrismaClient, actor: ServiceActor, req: MarkUnknownRequest) =>
  asBillingResult(run(client, tx => markUnknownInTransaction(tx, actor, req)));
export const release = (client: PrismaClient, actor: ServiceActor, req: ReleaseRequest) =>
  asBillingResult(run(client, tx => releaseInTransaction(tx, actor, req)));
export const settle = (client: PrismaClient, actor: ServiceActor, req: SettleRequest) =>
  asBillingResult(run(client, tx => settleInTransaction(tx, actor, req)));
export const resolveUnknown = (client: PrismaClient, actor: ServiceActor, req: ResolveUnknownRequest) =>
  asBillingResult(run(client, tx => resolveUnknownInTransaction(tx, actor, req)));
export const quote = (client: PrismaClient, actor: ServiceActor, req: QuoteRequest) =>
  asBillingResult(run(client, tx => quoteInTransaction(tx, actor, req)));
