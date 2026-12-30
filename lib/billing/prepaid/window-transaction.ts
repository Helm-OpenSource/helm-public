import "server-only";
import { appendEvent, checkExposure, digest as hash, emptyAllocation, events, exposure, riskPolicy } from "./window-risk";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { heldEnforceFenInTransaction } from "../funds/funds-journal";
import { MAX_FEN } from "../funds/money";
import { billingPeriodKeys, SpendGrantRefusal } from "../grants/price-grants";
import { matchesWindowOwner, windowAccess } from "./execution-eligibility";
import { lockBillingAuthority, ownerOnly, resolvePayerForWorkspaceInTransaction } from "../payer/payer-accounts";
import { readApprovedBillingPrice } from "../platform/approved-price";
import { quotedGrant, reservationCeilings } from "../renewals/windows";
import type { ReserveRequest } from "../reservations/reservations";
import { order, subject, type PrepaidSubject } from "./contract";

type Tx = Prisma.TransactionClient;
const ref = order.shape.operationRef;
export const windowOrder = z.strictObject({
  operationRef: ref, streamRef: ref, requestId: ref, segment: z.number().int().min(0).max(2147483647),
  holdRef: ref.nullable(), startedBy: ref, caseRef: ref, planVersion: ref, capVersion: ref,
  triggerKind: z.literal("scheduled"), billingEventRef: ref, meterUnit: order.shape.meterUnit,
  quantityLimit: order.shape.quantityLimit,
});
export type WindowOrder = z.infer<typeof windowOrder>;
const proof = z.strictObject({
  request: windowOrder, subject, active: z.literal(true), dispatch: z.literal("new"),
  phase: z.enum(["starting", "in_progress"]), productCode: z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/),
  grantId: ref, grantVersion: z.number().int().positive(), priceVersionId: ref,
  startedAt: z.date().optional(), pricedAt: z.date().optional(), risk: riskPolicy.optional(), priceThrough: z.date(), dailyCapFen: z.bigint().min(BigInt(0)).max(MAX_FEN),
  actionLimitFen: z.bigint().positive().max(MAX_FEN), unreservedUsage: z.literal("none"),
});
export interface WindowAuthority {
  /** Derive principal and original payer from trusted records, including on lookup after withdrawal. */
  authorize(tx: Tx, action: "reserve" | "renew" | "lookup", request: Readonly<WindowOrder>): Promise<PrepaidSubject | null>;
  /** Under the payer lock, lock and verify activation, current plan/cap, exact operation, stream and dispatch.
   * Return null for paused, revoked, in doubt, or a segment whose end cannot be enforced. */
  verify(tx: Tx, who: Readonly<PrepaidSubject>, request: Readonly<WindowOrder>): Promise<z.infer<typeof proof> | null>;
}
type Writer = (tx: Tx, req: Omit<ReserveRequest, "expectedMode" | "admission">, keys: { day: string; month: string }) => Promise<{ reservationId: string }>;
type Decision = { payerAccountId: string; requestHash: string; authorizationHash: string; reservationId: string | null;
  refusalMask: number; dayKey: string; segment: number; grantId: string; priceVersionId: string; streamRef: string };

const pending = { status: "unknown", closed: false } as const;
const denied = (code: string) => ({ status: "rejected", code, closed: false } as const);
const forbidden = denied("prepaid_forbidden");
const conflict = denied("idempotency_conflict");
const reasons = ["funds", "daily_cap", "hard_limit"] as const;
const zero = BigInt(0);

export async function lockCurrentOwner(tx: Tx, { userId, workspaceId }: PrepaidSubject) {
  try {
    await lockBillingAuthority(tx, userId, [workspaceId], ownerOnly);
    return await matchesWindowOwner(tx, workspaceId, userId);
  } catch (error) {
    if (error instanceof Error && error.message === "payer_binding_forbidden") return false;
    throw error;
  }
}

// The payer mutex and original subject checks grant no permission to start or extend an operation.
export async function lockWindowPayer(tx: Tx, who: PrepaidSubject) {
  const { userId, workspaceId, payerAccountId } = who;
  const [payer] = await tx.$queryRaw<Array<{ id: string; governingWorkspaceId: string; contractSubjectRef: string;
    overdraftLimitFen: bigint }>>`SELECT id, governingWorkspaceId, contractSubjectRef, overdraftLimitFen
    FROM PayerAccount WHERE id = ${payerAccountId} AND kind = 'consumer' FOR UPDATE`;
  if (!payer || payer.id !== payerAccountId || payer.governingWorkspaceId !== workspaceId ||
      payer.contractSubjectRef !== userId || payer.overdraftLimitFen !== zero) return null;
  return payer;
}

export async function amounts(tx: Tx, payerAccountId: string, dayKey: string) {
  const accounts = await tx.fundsAccountProjection.findMany({ where: { payerAccountId,
    account: { in: ["customer_wallet_available", "credit_receivable", "overdraft_receivable"] } } });
  if (accounts.some(a => a.account !== "customer_wallet_available" && a.balanceFen !== zero) ||
      await tx.creditFacility.findUnique({ where: { activePayerAccountId: payerAccountId } })) return null;
  const balanceFen = accounts.find(a => a.account === "customer_wallet_available")?.balanceFen ?? zero;
  const heldFen = await heldEnforceFenInTransaction(tx, payerAccountId);
  // Count every open hold (including unknown) once and actual settled cost only. Changing a cap,
  // product or grant does not reset the owner's day. A confirmed start moves the original hold without rewriting its immutable timestamp.
  const [day] = await tx.$queryRaw<Array<{ used: bigint }>>`SELECT CAST(COALESCE(SUM(
    CASE WHEN r.state = 'settled' THEN c.chargeFen ELSE r.chargeFen END),0) AS SIGNED) AS used
    FROM BillingReservation r LEFT JOIN BillingCharge c ON c.reservationId = r.id
    LEFT JOIN BillingPrepaidEvent activation ON activation.holdRef = r.id AND activation.singleton='started'
    WHERE r.payerAccountId = ${payerAccountId} AND r.billingMode = 'enforce' AND COALESCE(activation.dayKey,r.dayKey) = ${dayKey}
      AND r.state IN ('held','unknown','settled')`;
  return { balanceFen, heldFen, availableFen: balanceFen - heldFen, usedFen: day.used };
}

// Only the verified writer may lock this grant for use. No administration rights.
const uses = new WeakMap<Tx, { payerAccountId: string; grantId: string }>();
export function consumeWindowUse(tx: Tx, payerAccountId: string, grantId: string) {
  const use = uses.get(tx);
  uses.delete(tx);
  return use?.payerAccountId === payerAccountId && use.grantId === grantId;
}

async function decide(tx: Tx, authority: WindowAuthority, action: "reserve" | "renew" | "lookup",
  request: WindowOrder, write: Writer) {
  const identity = subject.safeParse(await authority.authorize(tx, action, request));
  if (!identity.success || !await lockCurrentOwner(tx, identity.data) || !await lockWindowPayer(tx, identity.data)) return forbidden;
  const who = Object.freeze(identity.data);
  const { workspaceId, payerAccountId } = who;
  const { operationRef, requestId, segment, streamRef, holdRef, billingEventRef, meterUnit, quantityLimit } = request;
  const requestHash = hash("window/v1", who, request);
  const [prior] = await tx.$queryRaw<Decision[]>`SELECT * FROM BillingPrepaidWindow
    WHERE workspaceId = ${workspaceId} AND requestId = ${requestId}`;
  const echo = { subject: who, request, authorizesExecution: false } as const;
  const rejected = (mask: number) => ({ ...echo, status: "insufficient", closed: true,
    reasons: reasons.filter((_, index) => mask & (1 << index)) } as const);
  if (prior) {
    if (prior.payerAccountId !== payerAccountId || prior.requestHash !== requestHash) return conflict;
    if (!prior.reservationId) return rejected(Number(prior.refusalMask));
    const row = await tx.billingReservation.findUnique({ where: { id: prior.reservationId } });
    if (!row || row.payerAccountId !== payerAccountId || row.idempotencyKey !== requestHash ||
        row.subjectWorkspaceId !== workspaceId || row.grantId !== prior.grantId || row.priceVersionId !== prior.priceVersionId ||
        row.billingMode !== "enforce" || row.quantity !== BigInt(quantityLimit)) return pending;
    const log = await events(tx, holdRef ?? row.id);
    const latest = log[log.length - 1];
    if (!latest || latest.payerAccountId !== payerAccountId || latest.operationRef !== operationRef) return pending;
    return { ...echo, status: "recorded", state: latest.kind === "settled" ? "settled" : row.state,
      aggregateState: latest.kind, receiptRef: latest.seq.toString(), holdRef: holdRef ?? row.id,
      reservationId: row.id, capFen: row.chargeFen.toString() } as const;
  }
  if (action === "lookup") return pending;
  const verified = proof.safeParse(await authority.verify(tx, who, request));
  if (!verified.success || hash("window/v1", verified.data.subject, verified.data.request) !== requestHash ||
      verified.data.phase !== (segment ? "in_progress" : "starting")) return forbidden;
  const { grantId, grantVersion, priceVersionId, productCode, priceThrough, dailyCapFen, actionLimitFen } = verified.data;
  const binding = await resolvePayerForWorkspaceInTransaction(tx, workspaceId, "consumer");
  if (binding.payerAccountId !== payerAccountId || binding.billingMode !== "enforce" ||
      await tx.payerScopeBinding.count({ where: { payerAccountId, state: "active" } }) !== 1) return forbidden;

  const meter = { billingEventRef, meterUnit };
  const quote = await quotedGrant(tx, payerAccountId, meter);
  const grant = await tx.spendGrant.findUnique({ where: { id: grantId } });
  if (quote.id !== grantId || quote.priceVersionId !== priceVersionId || !grant || grant.version !== grantVersion ||
      grant.triggerKind !== "scheduled" || grant.validUntil <= priceThrough) return denied("grant_not_active");
  const [{ at }] = await tx.$queryRaw<Array<{ at: Date }>>`SELECT UTC_TIMESTAMP(3) AS at`;
  const today = billingPeriodKeys(at);
  const log = holdRef ? await events(tx, holdRef) : [];
  const started = log.find(e => e.kind === "started");
  if (holdRef && (!log.length || log[0].workspaceId !== workspaceId || log[0].operationRef !== operationRef ||
      log.some(e => !["opened", "started", "priced", "estimate"].includes(e.kind)))) return conflict;
  if (segment) {
    const { startedAt, pricedAt } = verified.data;
    if (!started || !startedAt || !pricedAt || startedAt < started.recordedAt || pricedAt < startedAt || pricedAt > at ||
        pricedAt >= new Date(started.details.priceThrough) || started.details.meter !== "minute" || billingPeriodKeys(startedAt).day !== started.dayKey) return denied("start_unverified");
    // A covered usage estimate can be the first record of the actual start and price.
    if (log.some(e => (e.kind === "priced" || e.kind === "estimate") &&
        (e.details.startedAt !== startedAt.toISOString() || e.details.pricedAt !== pricedAt.toISOString()))) return conflict;
  }
  const day = started?.dayKey ?? today.day, periodKeys = { day, month: day.slice(0, 7) };
  if (!segment) {
    const usage = await exposure(tx, payerAccountId, day, true);
    const [{ currentAt }] = await tx.$queryRaw<Array<{ currentAt: Date }>>`SELECT UTC_TIMESTAMP(3) AS currentAt`;
    const reason = checkExposure(usage, verified.data.risk, currentAt);
    if (reason) return denied(reason);
    if (billingPeriodKeys(currentAt).day !== day) return denied("window_expired");
  }
  if (priceThrough <= at) return denied("window_expired");
  const price = await readApprovedBillingPrice(tx, { ...meter, productCode, at, quantity: BigInt(quantityLimit) });
  if (price.priceVersionId !== priceVersionId || price.productId !== grant.productId || !price.effectiveUntil ||
      priceThrough >= price.effectiveUntil || price.chargeFen <= zero) return denied("price_unverified");
  // Independent segment holds must conserve the cost of the complete operation.
  if (BigInt(price.unitPriceFenNumerator) % BigInt(price.unitPriceDenominator) !== zero) return denied("window_rate_unsupported");
  const authorizationHash = hash(who, operationRef, streamRef, request.startedBy, request.caseRef, request.planVersion,
    request.capVersion, productCode, meter, grantId, priceVersionId, price.priceContentHash, binding.bindingId, binding.bindingVersion);
  const [collision] = await tx.$queryRaw<Array<{ requestId: string }>>`SELECT requestId FROM BillingPrepaidWindow
    WHERE workspaceId = ${workspaceId} AND streamRef = ${streamRef} AND segment = ${segment}`;
  if (collision) return conflict;
  const history = await tx.$queryRaw<Array<Decision & { state: string; chargeFen: bigint }>>`
    SELECT w.*, r.state, r.chargeFen FROM BillingPrepaidWindow w LEFT JOIN BillingReservation r ON r.id = w.reservationId
    WHERE w.workspaceId = ${workspaceId} AND w.operationRef = ${operationRef} ORDER BY w.segment`;
  if (history.length !== segment || (segment && history[0].reservationId !== holdRef) ||
      history.some((row, i) => Number(row.segment) !== i || row.authorizationHash !== authorizationHash ||
        (row.dayKey !== day && !(i === 0 && started)) || row.state !== "held" || row.payerAccountId !== payerAccountId)) return conflict;

  const limits = await reservationCeilings(tx, { payerRef: payerAccountId, grantId, ...meter },
    { at, periodKeys, billingMode: "enforce" });
  const buckets = await tx.budgetBucket.findMany({ where: { grantId, billingMode: "enforce",
    OR: [{ periodKind: "day", periodKey: day }, { periodKind: "month", periodKey: periodKeys.month }] } });
  const cash = await amounts(tx, payerAccountId, day);
  if (!cash) return denied("credit_not_allowed");
  const cost = price.chargeFen;
  const covered = history.reduce((sum, row) => sum + row.chargeFen, zero);
  if (log.some(e => e.kind === "estimate" && (e.grossFen > covered || e.companyFen !== zero || e.unresolvedFen !== zero))) return conflict;
  const cumulative = covered + cost;
  const originalLimit = started ? BigInt(started.details.actionLimitFen) : actionLimitFen;
  const hard = cumulative > originalLimit || cumulative > actionLimitFen || cumulative > limits.perChargeLimitFen ||
    cost > limits.dailyLimitFen || cost > limits.monthlyLimitFen || buckets.some(b =>
      b.settledFen + b.reservedFen + cost > (b.periodKind === "day" ? limits.dailyLimitFen : limits.monthlyLimitFen));
  const mask = (cash.availableFen < cost ? 1 : 0) | (!segment && cash.usedFen + cost > dailyCapFen ? 2 : 0) | (hard ? 4 : 0);
  let reservationId: string | null = null;
  if (!mask) {
    uses.set(tx, { payerAccountId, grantId });
    let result;
    try {
      result = await write(tx, { subjectScope: { kind: "workspace", workspaceId }, payerRef: payerAccountId, ...meter,
        grantId, priceVersionId, quantity: quantityLimit, operationRef: hash(workspaceId, operationRef, segment),
        idempotencyKey: requestHash }, periodKeys);
    } finally {
      uses.delete(tx);
    }
    const row = await tx.billingReservation.findUniqueOrThrow({ where: { id: result.reservationId } });
    if (row.idempotencyKey !== requestHash || row.subjectWorkspaceId !== workspaceId || row.payerAccountId !== payerAccountId ||
        row.grantVersion !== grantVersion || row.grantId !== grantId || row.priceContentHash !== price.priceContentHash ||
        row.priceVersionId !== priceVersionId || row.chargeFen !== cost || row.dayKey !== day || row.reservedAt >= priceThrough ||
        (!segment && (billingPeriodKeys(row.reservedAt).day !== day || !verified.data.risk ||
          row.reservedAt >= verified.data.risk.validUntil)) ||
        row.billingMode !== "enforce" || row.state !== "held" || row.admission !== "standard") throw new Error("window_mismatch");
    reservationId = row.id;
  }
  await tx.$executeRaw`INSERT INTO BillingPrepaidWindow
    (workspaceId,payerAccountId,requestId,operationRef,streamRef,segment,requestHash,authorizationHash,grantId,
     grantVersion,priceVersionId,dayKey,reservationId,refusalMask)
    VALUES (${workspaceId},${payerAccountId},${requestId},${operationRef},${streamRef},${segment},${requestHash},
      ${authorizationHash},${grantId},${grantVersion},${priceVersionId},${day},${reservationId},${mask})`;
  if (holdRef && (mask || !log.some(e => e.kind === "priced" || e.kind === "estimate"))) {
    await appendEvent(tx, { workspaceId, payerAccountId, operationRef, holdRef, kind: mask ? "refused" : "priced",
      actionKey: hash("price", requestHash), requestHash, evidenceRef: requestId, dayKey: day, ...emptyAllocation,
      details: { startedAt: verified.data.startedAt!.toISOString(), pricedAt: verified.data.pricedAt!.toISOString(),
        ...(mask ? { availableFen: cash.availableFen.toString(), observedAt: at.toISOString(), mask: String(mask) } : {}) } });
  }
  if (!reservationId) return rejected(mask);
  if (!segment) await appendEvent(tx, { workspaceId, payerAccountId, operationRef, holdRef: reservationId,
    actionKey: hash("open", requestHash), kind: "opened", requestHash, evidenceRef: request.startedBy,
    dayKey: day, ...emptyAllocation, details: { actionLimitFen: actionLimitFen.toString(), productCode,
      riskVersion: verified.data.risk!.version, priceThrough: priceThrough.toISOString(), authorizationHash, dailyCapFen: dailyCapFen.toString() } });
  return { ...echo, status: "held", holdRef: holdRef ?? reservationId, reservationId, capFen: cost.toString(),
    balanceFen: cash.balanceFen.toString(), heldFen: (cash.heldFen + cost).toString(),
    availableFen: (cash.availableFen - cost).toString(), dayUsedFen: (cash.usedFen + cost).toString() } as const;
}

export async function runPrepaidWindow(client: PrismaClient, authority: WindowAuthority,
  action: "reserve" | "renew" | "lookup", input: WindowOrder, write: Writer, lease?: object) {
  const access = windowAccess(client, lease);
  if (!access) return forbidden;
  const parsed = windowOrder.safeParse(input);
  if (!parsed.success || !["reserve", "renew", "lookup"].includes(action) ||
      (parsed.data.segment === 0) !== (parsed.data.holdRef === null) ||
      (parsed.data.segment > 0 && parsed.data.quantityLimit !== "1") ||
      (action === "reserve" && parsed.data.segment !== 0) || (action === "renew" && !parsed.data.segment)) {
    return denied("request_invalid");
  }
  try {
    return await client.$transaction(tx => access(tx, () =>
      decide(tx, authority, action, Object.freeze(parsed.data), write)),
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5000, timeout: 10000 });
  } catch (error) {
    if (error instanceof SpendGrantRefusal) return denied(error.code);
    if (error instanceof Error && ["payer_unresolved", "payer_binding_forbidden", "payer_account_unavailable"].includes(error.message)) {
      return forbidden;
    }
    return pending;
  }
}
