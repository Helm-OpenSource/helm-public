import "server-only";
import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";
import { heldEnforceFenInTransaction } from "../funds/funds-journal";
import { MAX_FEN } from "../funds/money";
import { billingPeriodKeys, SpendGrantRefusal } from "../grants/price-grants";
import { consumerPolicy } from "../payer/consumer-policy";
import { lockBillingAuthority, matchesOwner, ownerOnly, resolvePayerForWorkspaceInTransaction } from "../payer/payer-accounts";
import { readApprovedBillingPrice } from "../platform/approved-price";
import { quotedGrant, reservationCeilings } from "../renewals/windows";
import type { ReserveRequest } from "../reservations/reservations";
import { order, subject, type PrepaidSubject } from "./contract";

type Tx = Prisma.TransactionClient;
const ref = order.shape.operationRef;
const windowOrder = z.strictObject({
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
  priceThrough: z.date(), dailyCapFen: z.bigint().min(BigInt(0)).max(MAX_FEN),
  actionLimitFen: z.bigint().positive().max(MAX_FEN), unreservedUsage: z.literal("none"),
});
export interface WindowAuthority {
  /** Derive principal and original payer from trusted records, including on lookup after withdrawal. */
  authorize(tx: Tx, action: "reserve" | "renew" | "lookup", request: Readonly<WindowOrder>): Promise<PrepaidSubject | null>;
  /** Under the payer lock, lock and verify activation, current plan/cap, exact operation, stream and dispatch.
   * Return null for paused, revoked, in doubt, or a segment whose end cannot be enforced. */
  verify(tx: Tx, who: Readonly<PrepaidSubject>, request: Readonly<WindowOrder>): Promise<z.infer<typeof proof> | null>;
}
type Writer = (tx: Tx, req: Omit<ReserveRequest, "expectedMode" | "admission">) => Promise<{ reservationId: string }>;
type Decision = { payerAccountId: string; requestHash: string; authorizationHash: string; reservationId: string | null;
  refusalMask: number; dayKey: string; segment: number; grantId: string; priceVersionId: string; streamRef: string };
const hash = (...items: unknown[]) => createHash("sha256").update(JSON.stringify(items)).digest("hex");
const pending = { status: "unknown", closed: false } as const;
const denied = (code: string) => ({ status: "rejected", code, closed: false } as const);
const forbidden = denied("prepaid_forbidden");
const conflict = denied("idempotency_conflict");
const reasons = ["funds", "daily_cap", "hard_limit"] as const;
const zero = BigInt(0);

async function lockedAccount(tx: Tx, who: PrepaidSubject) {
  const { userId, workspaceId, payerAccountId } = who;
  await lockBillingAuthority(tx, userId, [workspaceId], ownerOnly);
  if (!await matchesOwner(tx, workspaceId, userId)) return null;
  const [payer] = await tx.$queryRaw<Array<{ id: string; governingWorkspaceId: string; contractSubjectRef: string;
    overdraftLimitFen: bigint }>>`SELECT id, governingWorkspaceId, contractSubjectRef, overdraftLimitFen
    FROM PayerAccount WHERE id = ${payerAccountId} AND kind = 'consumer' FOR UPDATE`;
  if (!payer || payer.id !== payerAccountId || payer.governingWorkspaceId !== workspaceId ||
      payer.contractSubjectRef !== userId || payer.overdraftLimitFen !== zero) return null;
  return payer;
}

async function amounts(tx: Tx, payerAccountId: string, dayKey: string) {
  const accounts = await tx.fundsAccountProjection.findMany({ where: { payerAccountId,
    account: { in: ["customer_wallet_available", "credit_receivable", "overdraft_receivable"] } } });
  if (accounts.some(a => a.account !== "customer_wallet_available" && a.balanceFen !== zero) ||
      await tx.creditFacility.findUnique({ where: { activePayerAccountId: payerAccountId } })) return null;
  const balanceFen = accounts.find(a => a.account === "customer_wallet_available")?.balanceFen ?? zero;
  const heldFen = await heldEnforceFenInTransaction(tx, payerAccountId);
  // Count every open hold (including unknown) once and actual settled cost only. Changing a cap,
  // product or grant does not reset the owner's day. Only same-day windows are supported here.
  const [day] = await tx.$queryRaw<Array<{ used: bigint }>>`SELECT CAST(COALESCE(SUM(
    CASE WHEN r.state = 'settled' THEN c.chargeFen ELSE r.chargeFen END),0) AS SIGNED) AS used
    FROM BillingReservation r LEFT JOIN BillingCharge c ON c.reservationId = r.id
    WHERE r.payerAccountId = ${payerAccountId} AND r.billingMode = 'enforce' AND r.dayKey = ${dayKey}
      AND r.state IN ('held','unknown','settled')`;
  return { balanceFen, heldFen, availableFen: balanceFen - heldFen, usedFen: day.used };
}

async function decide(tx: Tx, authority: WindowAuthority, action: "reserve" | "renew" | "lookup",
  request: WindowOrder, write: Writer) {
  const identity = subject.safeParse(await authority.authorize(tx, action, request));
  if (!identity.success || !await lockedAccount(tx, identity.data)) return forbidden;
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
    return { ...echo, status: "recorded", state: row.state, holdRef: holdRef ?? row.id,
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
  const periodKeys = billingPeriodKeys(at), day = periodKeys.day;
  if (priceThrough <= at || billingPeriodKeys(priceThrough).day !== day) return denied("window_expired");
  const price = await readApprovedBillingPrice(tx, { ...meter, productCode, at, quantity: BigInt(quantityLimit) });
  if (price.priceVersionId !== priceVersionId || price.productId !== grant.productId || !price.effectiveUntil ||
      priceThrough >= price.effectiveUntil || price.chargeFen <= zero) return denied("price_unverified");
  // Until settlement prices the whole operation, independent rounding must conserve its full cost.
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
        row.dayKey !== day || row.state !== "held" || row.payerAccountId !== payerAccountId)) return conflict;

  const limits = await reservationCeilings(tx, { payerRef: payerAccountId, grantId, ...meter },
    { at, periodKeys, billingMode: "enforce" });
  const buckets = await tx.budgetBucket.findMany({ where: { grantId, billingMode: "enforce",
    OR: [{ periodKind: "day", periodKey: day }, { periodKind: "month", periodKey: periodKeys.month }] } });
  const cash = await amounts(tx, payerAccountId, day);
  if (!cash) return denied("credit_not_allowed");
  const cost = price.chargeFen;
  const cumulative = history.reduce((sum, row) => sum + row.chargeFen, cost);
  const hard = cumulative > actionLimitFen || cumulative > limits.perChargeLimitFen ||
    cost > limits.dailyLimitFen || cost > limits.monthlyLimitFen || buckets.some(b =>
      b.settledFen + b.reservedFen + cost > (b.periodKind === "day" ? limits.dailyLimitFen : limits.monthlyLimitFen));
  const mask = (cash.availableFen < cost ? 1 : 0) | (!segment && cash.usedFen + cost > dailyCapFen ? 2 : 0) | (hard ? 4 : 0);
  let reservationId: string | null = null;
  if (!mask) {
    const result = await write(tx, { subjectScope: { kind: "workspace", workspaceId }, payerRef: payerAccountId, ...meter,
      grantId, priceVersionId, quantity: quantityLimit, operationRef: hash(workspaceId, operationRef, segment),
      idempotencyKey: requestHash });
    const row = await tx.billingReservation.findUniqueOrThrow({ where: { id: result.reservationId } });
    if (row.idempotencyKey !== requestHash || row.subjectWorkspaceId !== workspaceId || row.payerAccountId !== payerAccountId ||
        row.grantVersion !== grantVersion || row.grantId !== grantId || row.priceContentHash !== price.priceContentHash ||
        row.priceVersionId !== priceVersionId || row.chargeFen !== cost || row.dayKey !== day || row.reservedAt >= priceThrough ||
        row.billingMode !== "enforce" || row.state !== "held" || row.admission !== "standard") throw new Error("window_mismatch");
    reservationId = row.id;
  }
  await tx.$executeRaw`INSERT INTO BillingPrepaidWindow
    (workspaceId,payerAccountId,requestId,operationRef,streamRef,segment,requestHash,authorizationHash,grantId,
     grantVersion,priceVersionId,dayKey,reservationId,refusalMask)
    VALUES (${workspaceId},${payerAccountId},${requestId},${operationRef},${streamRef},${segment},${requestHash},
      ${authorizationHash},${grantId},${grantVersion},${priceVersionId},${day},${reservationId},${mask})`;
  if (!reservationId) return rejected(mask);
  return { ...echo, status: "held", holdRef: holdRef ?? reservationId, reservationId, capFen: cost.toString(),
    balanceFen: cash.balanceFen.toString(), heldFen: (cash.heldFen + cost).toString(),
    availableFen: (cash.availableFen - cost).toString(), dayUsedFen: (cash.usedFen + cost).toString() } as const;
}

export async function runPrepaidWindow(client: PrismaClient, authority: WindowAuthority,
  action: "reserve" | "renew" | "lookup", input: WindowOrder, write: Writer) {
  if (!consumerPolicy()) return forbidden;
  const parsed = windowOrder.safeParse(input);
  if (!parsed.success || !["reserve", "renew", "lookup"].includes(action) ||
      (parsed.data.segment === 0) !== (parsed.data.holdRef === null) ||
      (parsed.data.segment > 0 && parsed.data.quantityLimit !== "1") ||
      (action === "reserve" && parsed.data.segment !== 0) || (action === "renew" && !parsed.data.segment)) {
    return denied("request_invalid");
  }
  try {
    return await client.$transaction(tx => decide(tx, authority, action, Object.freeze(parsed.data), write),
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5000, timeout: 10000 });
  } catch (error) {
    if (error instanceof SpendGrantRefusal) return denied(error.code);
    if (error instanceof Error && ["payer_unresolved", "payer_binding_forbidden", "payer_account_unavailable"].includes(error.message)) {
      return forbidden;
    }
    return pending;
  }
}
