import "server-only";
import { createHash } from "node:crypto";
import { Prisma, type BillingReservation, type PrismaClient } from "@prisma/client";
import { heldEnforceFenInTransaction } from "../funds/funds-journal";
import { billingPeriodKeys, chargeFenForQuantity, SpendGrantRefusal } from "../grants/price-grants";
import { lockBillingAuthority, ownerOnly } from "../payer/payer-accounts";
import { reservationCeilings } from "../renewals/windows";
import { readApprovedBillingPrice } from "../platform/approved-price";
import {
  asBillingResult, findReservationForReplay, markUnknownInTransaction, normalizeReserve, quoteInTransaction,
  releaseInTransaction, reserveStandardInTransaction, settleInTransaction, type ServiceActor,
} from "../reservations/reservations";
import {
  bound, order, PREPAID_ADMISSION_VERSION, release, settlement, subject, uncertain,
  type PrepaidAuthority, type PrepaidCommand, type PrepaidOrder, type PrepaidRefusal, type PrepaidRelease,
  type PrepaidResult, type PrepaidSettlement, type PrepaidSubject, type PrepaidUnknown,
} from "./contract";
import { coveredQuantity } from "./coverage";

export { PREPAID_ADMISSION_VERSION } from "./contract";
export type {
  FundingReceipt, PrepaidAuthority, PrepaidBound, PrepaidCommand, PrepaidOrder, PrepaidRefusal,
  PrepaidRelease, PrepaidResult, PrepaidSettlement, PrepaidSubject, PrepaidUnknown,
} from "./contract";

type Tx = Prisma.TransactionClient;
const zero = BigInt(0);
class Refusal extends Error {
  constructor(readonly code: PrepaidRefusal) { super(code); }
}
function deny(code: PrepaidRefusal): never { throw new Refusal(code); }

// The standard content hash covers the reserved quantity. Also bind the authenticated owner
// and the ORIGINAL ceiling, which may exceed the amount actually covered. No client actor field.
function service(who: PrepaidSubject, request: PrepaidOrder): ServiceActor {
  const digest = createHash("sha256").update(JSON.stringify([
    PREPAID_ADMISSION_VERSION, who.userId, who.workspaceId, who.payerAccountId, request.operationRef,
    request.idempotencyKey, request.billingEventRef, request.meterUnit, request.quantityLimit,
  ])).digest("hex");
  return { type: "SYSTEM", ref: `prepaid:${digest}` };
}

async function lockSubject(tx: Tx, authority: PrepaidAuthority, command: PrepaidCommand) {
  if (typeof authority?.authorize !== "function") deny("prepaid_forbidden");
  const parsed = subject.safeParse(await authority.authorize(tx, command));
  if (!parsed.success) deny("prepaid_forbidden");
  const who = parsed.data;
  await lockBillingAuthority(tx, who.userId, [who.workspaceId], ownerOnly);
  const [payer] = await tx.$queryRaw<Array<{ id: string; governingWorkspaceId: string; overdraftLimitFen: bigint }>>`
    SELECT id, governingWorkspaceId, overdraftLimitFen FROM PayerAccount WHERE id = ${who.payerAccountId} FOR UPDATE`;
  if (!payer || payer.id !== who.payerAccountId || payer.governingWorkspaceId !== who.workspaceId) deny("prepaid_forbidden");
  return { who, payer, actor: service(who, command.request) };
}
type Context = Awaited<ReturnType<typeof lockSubject>>;

async function original(tx: Tx, { who, actor }: Context, req: PrepaidOrder) {
  // Both unique keys belong to a payer. An unrelated order under a later binding must not
  // prevent recovery or resolution of an already funded reservation.
  const row = await findReservationForReplay(tx, who.payerAccountId, req);
  if (!row) return null;
  if (row.subjectWorkspaceId !== who.workspaceId || row.payerAccountId !== who.payerAccountId ||
      row.createdBy !== `SYSTEM:${actor.ref}` ||
      row.billingMode !== "enforce" || row.admission !== "standard" || row.meterUnit !== req.meterUnit ||
      row.billingEventRef !== req.billingEventRef || row.quantity > BigInt(req.quantityLimit)) deny("idempotency_conflict");
  const normalized = normalizeReserve(actor, { ...req, subjectScope: { kind: "workspace", workspaceId: who.workspaceId },
    payerRef: who.payerAccountId, grantId: row.grantId, priceVersionId: row.priceVersionId, quantity: row.quantity.toString() });
  if (normalized.contentHash !== row.contentHash) deny("idempotency_conflict");
  return row;
}

async function frozenCost(tx: Tx, row: BillingReservation, quantity: bigint) {
  const price = await tx.billingPriceVersion.findUnique({ where: { id: row.priceVersionId } });
  if (!price || price.id !== row.priceVersionId || price.contentHash !== row.priceContentHash ||
      price.productId !== row.productId || price.meterUnit !== row.meterUnit || price.billingEventRef !== row.billingEventRef ||
      chargeFenForQuantity(price, row.quantity) !== row.chargeFen) throw new Error("prepaid_price_mismatch");
  return chargeFenForQuantity(price, quantity);
}

async function recorded(tx: Tx, row: BillingReservation): Promise<PrepaidResult> {
  const charge = await tx.billingCharge.findUnique({ where: { reservationId: row.id } });
  if ((row.state === "settled") !== !!charge) throw new Error("prepaid_charge_mismatch");
  if (charge && (charge.reservationId !== row.id || charge.payerAccountId !== row.payerAccountId ||
      charge.operationRef !== row.operationRef || charge.grantId !== row.grantId || charge.billingMode !== row.billingMode ||
      charge.priceVersionId !== row.priceVersionId || charge.priceContentHash !== row.priceContentHash ||
      charge.dayKey !== row.dayKey || charge.monthKey !== row.monthKey || charge.idempotencyKey !== row.resolutionKey ||
      charge.evidenceRef !== row.resolutionEvidenceRef || charge.capFen !== row.chargeFen ||
      charge.quantity <= zero || charge.quantity > row.quantity || charge.chargeFen > row.chargeFen ||
      charge.chargeFen !== await frozenCost(tx, row, charge.quantity))) throw new Error("prepaid_charge_mismatch");
  return { status: "recorded", state: row.state, reservationId: row.id, coveredQuantity: row.quantity.toString(),
    capFen: row.chargeFen.toString(), charge: charge && { chargeId: charge.id, quantityUsed: charge.quantity.toString(),
      chargeFen: charge.chargeFen.toString() } };
}

// Every wallet, facility and hold writer takes the payer lock. Count held AND unknown across
// all grants/periods. Never use headroom (which includes credit), or an unposted top-up.
async function cashAvailable(tx: Tx, { payer }: Context) {
  const payerAccountId = payer.id;
  if (payer.overdraftLimitFen !== zero || await tx.creditFacility.findUnique({ where: { activePayerAccountId: payerAccountId } })) {
    deny("credit_not_allowed");
  }
  const accounts = await tx.fundsAccountProjection.findMany({ where: { payerAccountId,
    account: { in: ["customer_wallet_available", "credit_receivable", "overdraft_receivable"] } } });
  if (accounts.some(a => a.account !== "customer_wallet_available" && a.balanceFen !== zero)) deny("credit_not_allowed");
  const wallet = accounts.find(a => a.account === "customer_wallet_available")?.balanceFen ?? zero;
  return wallet - await heldEnforceFenInTransaction(tx, payerAccountId);
}

async function admit(tx: Tx, authority: PrepaidAuthority, context: Context, request: PrepaidOrder): Promise<PrepaidResult> {
  const { who, actor } = context;
  const { operationRef, idempotencyKey, meterUnit, billingEventRef, quantityLimit } = request;
  // Only a new hold must check earlier payers too. The owner's membership lock serializes
  // retries across a binding change. Do not return an earlier payer's data to a new payer.
  const prior = await tx.billingReservation.findFirst({ where: { subjectWorkspaceId: who.workspaceId, operationRef },
    select: { id: true } });
  if (prior) deny("idempotency_conflict");
  // Include revoked bindings. Probe the unique (payer, key) index per binding instead of
  // scanning all reservations in the workspace for a key that has never been used.
  const [duplicate] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT r.id FROM PayerScopeBinding b STRAIGHT_JOIN BillingReservation r
      ON r.payerAccountId = b.payerAccountId AND r.idempotencyKey = ${idempotencyKey}
    WHERE b.scopeKind = 'workspace' AND b.scopeRef = ${who.workspaceId}
      AND r.subjectWorkspaceId = ${who.workspaceId} LIMIT 1`;
  if (duplicate) deny("idempotency_conflict");
  if (typeof authority.verifyBound !== "function") deny("bound_unverified");
  const verified = bound.safeParse(await authority.verifyBound(tx, who, request));
  if (!verified.success || verified.data.quantityLimit !== quantityLimit || verified.data.billingEventRef !== billingEventRef ||
      verified.data.meterUnit !== meterUnit) deny("bound_unverified");
  const { productCode, coverage, priceThrough, triggerKind } = verified.data;
  const subjectScope = { kind: "workspace" as const, workspaceId: who.workspaceId };
  const quote = await quoteInTransaction(tx, actor, { subjectScope, billingEventRef, meterUnit, quantity: quantityLimit });
  if (quote.payerRef !== who.payerAccountId) deny("prepaid_forbidden");
  if (quote.mode !== "enforce") deny("mode_mismatch");
  const { payerRef, grantId, priceVersionId } = quote;
  // The workspace may be the governing workspace of a shared enterprise payer. Its own
  // active binding alone cannot establish a dedicated personal funding source.
  const bindings = await tx.payerScopeBinding.findMany({ where: { payerAccountId: payerRef, state: "active" },
    select: { scopeKind: true, scopeRef: true }, take: 2 });
  if (bindings.length !== 1 || bindings[0].scopeKind !== "workspace" || bindings[0].scopeRef !== who.workspaceId) deny("prepaid_forbidden");
  const [{ at }] = await tx.$queryRaw<Array<{ at: Date }>>`SELECT UTC_TIMESTAMP(3) AS at`;
  const grant = await tx.spendGrant.findUnique({ where: { id: grantId } });
  if (!grant || grant.payerAccountId !== payerRef || grant.triggerKind !== triggerKind || grant.validUntil <= priceThrough) {
    deny("grant_not_active");
  }
  // The platform record must independently prove the approved price and the full possible
  // pricing window. A planning quote, an open-ended rate or an interval crossing a change cannot authorize.
  const price = await readApprovedBillingPrice(tx, { productCode, billingEventRef, meterUnit, at, quantity: BigInt(1) })
    .catch((error: unknown) => {
      if (error instanceof SpendGrantRefusal) deny("price_unverified");
      throw error;
    });
  if (price.priceVersionId !== priceVersionId || price.productId !== grant.productId || !price.effectiveUntil ||
      priceThrough < at || priceThrough >= price.effectiveUntil) deny("price_unverified");

  const periodKeys = billingPeriodKeys(at);
  const { day, month } = periodKeys;
  const limits = await reservationCeilings(tx, { payerRef, grantId, billingEventRef, meterUnit },
    { at, billingMode: "enforce", periodKeys });
  const buckets = await tx.budgetBucket.findMany({ where: { grantId, billingMode: "enforce",
    OR: [{ periodKind: "day", periodKey: day }, { periodKind: "month", periodKey: month }] } });
  // The successor may have no buckets yet, but earlier windows can already consume its limits.
  let budget = [limits.perChargeLimitFen, limits.dailyLimitFen, limits.monthlyLimitFen].reduce((a, b) => a < b ? a : b);
  for (const bucket of buckets) {
    const ceiling = bucket.periodKind === "day" ? limits.dailyLimitFen : limits.monthlyLimitFen;
    const remaining = ceiling - bucket.settledFen - bucket.reservedFen;
    if (remaining < budget) budget = remaining;
  }
  const quantity = coveredQuantity(price, BigInt(quantityLimit), await cashAvailable(tx, context), budget, coverage);
  const result = await reserveStandardInTransaction(tx, actor, { subjectScope, billingEventRef, meterUnit, operationRef, idempotencyKey,
    payerRef, grantId, priceVersionId, quantity: quantity.toString() });
  const row = await original(tx, context, request);
  if (!row || row.id !== result.reservationId || row.state !== "held" || row.quantity !== quantity ||
      row.priceVersionId !== priceVersionId || row.priceContentHash !== price.priceContentHash ||
      row.grantId !== grantId || row.grantVersion !== grant.version || row.chargeFen !== chargeFenForQuantity(price, quantity) ||
      row.reservedAt > priceThrough || row.dayKey !== day || row.monthKey !== month) deny("reservation_state_conflict");
  return { status: "admitted", receipt: { ...request, scope: "single_reservation", authorizesExecution: false,
    version: PREPAID_ADMISSION_VERSION, workspaceId: who.workspaceId,
    reservationId: row.id, coveredQuantity: row.quantity.toString(), capFen: row.chargeFen.toString(), priceVersionId,
    grantId, grantVersion: row.grantVersion, priceContentHash: row.priceContentHash, reservedAt: row.reservedAt.toISOString(), priceThrough: priceThrough.toISOString() } };
}

async function transact(tx: Tx, authority: PrepaidAuthority, command: PrepaidCommand): Promise<PrepaidResult> {
  const context = await lockSubject(tx, authority, command);
  const row = await original(tx, context, command.request);
  if (command.action === "admit") {
    return row ? recorded(tx, row) : admit(tx, authority, context, command.request);
  }
  if (!row) return { status: "unknown", code: "not_confirmed" };
  if (command.action === "lookup") return recorded(tx, row);
  const { operationRef, reservationId, actionKey, evidenceRef } = command.request;
  if (row.id !== reservationId) deny("reservation_state_conflict");
  const resolution = { operationRef, reservationId, idempotencyKey: actionKey, evidenceRef };
  const { actor } = context;
  switch (command.action) {
    case "settle": {
      if (row.state === "held") {
        const quantity = BigInt(command.request.quantityUsed);
        if (quantity > row.quantity) deny("quantity_exceeds_reservation");
        // The current hold leaves in this same transaction. Preserve every other hold and
        // require cash for the actual charge even if a correction reduced the wallet.
        const due = await frozenCost(tx, row, quantity);
        if (await cashAvailable(tx, context) + row.chargeFen < due) deny("insufficient_funds");
      }
      await settleInTransaction(tx, actor, { ...resolution, quantityUsed: command.request.quantityUsed });
      break;
    }
    case "release":
      await releaseInTransaction(tx, actor, { ...resolution, reasonCode: command.request.reasonCode });
      break;
    case "mark_unknown":
      await markUnknownInTransaction(tx, actor, resolution);
      break;
  }
  return recorded(tx, await tx.billingReservation.findUniqueOrThrow({ where: { id: row.id } }));
}

const unavailable = { status: "unknown", code: "core_unavailable" } as const;
async function run(client: PrismaClient, authority: PrepaidAuthority, command: PrepaidCommand | null): Promise<PrepaidResult> {
  if (!command) return { status: "rejected", code: "request_invalid" };
  try {
    const result = await asBillingResult(client.$transaction(async tx => ({
      outcome: await transact(tx, authority, command),
    }), { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5000, timeout: 10000 }));
    if (result.ok) return result.outcome;
    return result.code === "core_unavailable" ? unavailable : { status: "rejected", code: result.code };
  } catch (error) {
    if (error instanceof Refusal) return { status: "rejected", code: error.code };
    if (error instanceof Error && error.message === "payer_binding_forbidden") return { status: "rejected", code: "prepaid_forbidden" };
    // A lost commit response cannot prove failure. Never auto-retry, release, or mint a receipt on recovery.
    return unavailable;
  }
}

export function admitPrepaid(client: PrismaClient, authority: PrepaidAuthority, input: PrepaidOrder) {
  const parsed = order.safeParse(input);
  return run(client, authority, parsed.success ? { action: "admit", request: parsed.data } : null);
}
export function lookupPrepaid(client: PrismaClient, authority: PrepaidAuthority, input: PrepaidOrder) {
  const parsed = order.safeParse(input);
  return run(client, authority, parsed.success ? { action: "lookup", request: parsed.data } : null);
}
export function settlePrepaid(client: PrismaClient, authority: PrepaidAuthority, input: PrepaidSettlement) {
  const parsed = settlement.safeParse(input);
  return run(client, authority, parsed.success ? { action: "settle", request: parsed.data } : null);
}
export function releasePrepaid(client: PrismaClient, authority: PrepaidAuthority, input: PrepaidRelease) {
  const parsed = release.safeParse(input);
  return run(client, authority, parsed.success ? { action: "release", request: parsed.data } : null);
}
export function markPrepaidUnknown(client: PrismaClient, authority: PrepaidAuthority, input: PrepaidUnknown) {
  const parsed = uncertain.safeParse(input);
  return run(client, authority, parsed.success ? { action: "mark_unknown", request: parsed.data } : null);
}

export { prepaidWindow } from "../reservations/reservations";
export type { WindowAuthority, WindowOrder } from "./window-transaction";

export { readPrepaidWindow, resolvePrepaidWindow } from "./window-resolution";
export type { WindowResolution, WindowRoot, ResolutionAuthority, ResolutionAction } from "./window-contract";
