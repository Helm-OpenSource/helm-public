import "server-only";
import { createHash } from "node:crypto";
import { type BillingReservation, Prisma, type PrismaClient } from "@prisma/client";
import { postVerifiedWindowCharge } from "../funds/funds-journal";
import { lockBuckets, moveBucket } from "../reservations/reservations";
import { recordSettlementMovement, settlementSnapshot } from "../reservations/settlement-movement";
import { digest, type WindowEvent } from "./window-risk";

import { findPlatformFinanceActorInTransaction } from "../bank-receipts/bank-receipts";
import { billingPeriodKeys } from "../grants/price-grants";
import { windowAccess } from "./execution-eligibility";
import { consumerPolicy, type ConsumerPolicy } from "../payer/consumer-policy";
import { resolvePayerForWorkspaceInTransaction } from "../payer/payer-accounts";
import { readApprovedBillingPrice } from "../platform/approved-price";
import { reservationCeilings } from "../renewals/windows";
import { allocateCharge, meteredUnits } from "./allocation";
import { amounts, lockCurrentOwner, lockWindowPayer } from "./window-transaction";
import { authenticated, evidence, resolution, root, type ResolutionAction, type ResolutionAuthority,
  type WindowResolution, type WindowRoot } from "./window-contract";
import { appendEvent, checkExposure, emptyAllocation, events, exposure, type StoredEvent } from "./window-risk";
import type { PrepaidSubject } from "./contract";
import type { z } from "zod";

type Tx = Prisma.TransactionClient;
type Debit = { payerAccountId: string; holdRef: string; personalFen: bigint; evidenceRef: string };
const zero = BigInt(0);
const actor = "SYSTEM:prepaid-window";
const receipts = new WeakMap<object, { tx: Tx; debit: Debit }>();

export function consumeWindowCharge(tx: Tx, receipt: object) {
  const entry = receipts.get(receipt);
  if (!entry || entry.tx !== tx) return null;
  receipts.delete(receipt);
  return entry.debit;
}

function periods(day: string) { return { day, month: day.slice(0, 7) }; }

// No public caller can issue a debit. The resolution transaction passes a single-use capability.
async function closeHolds(tx: Tx, rows: BillingReservation[], event: WindowEvent, at: Date) {
  const root = rows[0], { payerAccountId, grantId, priceVersionId, priceContentHash } = root;
  const { personalFen, evidenceRef, requestHash, dayKey, details } = event;
  const budget = await lockBuckets(tx, { id: grantId, payerAccountId }, periods(dayKey), "enforce");
  const held = rows.reduce((sum, r) => sum + r.chargeFen, zero);
  for (const bucket of budget) {
    await moveBucket(tx, grantId, "enforce", bucket, { reservedDelta: -held, settledDelta: personalFen, ceiling: null });
  }
  // Cancel the individual caps and consolidate the paid portion into a single settled reservation.
  // The per-segment release is internal. Only the aggregate receipt reports cash returned to the owner.
  for (const row of rows) {
    const reason = personalFen ? "partial_unusable" : details.reason === "failed" ? "failed" : "not_executed";
    const changed = await tx.$executeRaw`UPDATE BillingReservation SET state='released', version=version+1,
      resolvedBy=${actor}, resolvedAt=${at}, resolutionKey=${digest(requestHash, row.id)}, releaseReason=${reason},
      resolutionEvidenceRef=${evidenceRef}, updatedAt=UTC_TIMESTAMP(3)
      WHERE id=${row.id} AND state='held' AND version=${row.version} AND payerAccountId=${payerAccountId}`;
    if (changed !== 1) throw new Error("window_changed");
  }
  if (!personalFen) return;
  const monthKey = dayKey.slice(0, 7), quantity = BigInt(details.quantityUsed);
  const operationRef = digest("consolidate", root.id);
  const aggregate = await tx.billingReservation.create({ data: {
    payerAccountId, grantId, grantVersion: root.grantVersion, priceVersionId, priceContentHash,
    productId: root.productId, billingEventRef: root.billingEventRef, meterUnit: root.meterUnit,
    payerBindingId: root.payerBindingId, payerBindingVersion: root.payerBindingVersion,
    subjectWorkspaceId: root.subjectWorkspaceId, operationRef, idempotencyKey: operationRef, contentHash: requestHash,
    quantity, chargeFen: personalFen, billingMode: "enforce", reservedAt: at, dayKey, monthKey, createdBy: actor,
  } });
  const before = await settlementSnapshot(tx, payerAccountId, "before");
  const receipt = Object.freeze({});
  receipts.set(receipt, { tx, debit: { payerAccountId, holdRef: aggregate.id, evidenceRef, personalFen } });
  const fundsTransactionId = await postVerifiedWindowCharge(tx, receipt);
  const charge = await tx.billingCharge.create({ data: {
    payerAccountId, grantId, priceVersionId, priceContentHash, operationRef, idempotencyKey: requestHash,
    reservationId: aggregate.id, billingMode: "enforce", fundsTransactionId, quantity,
    chargeFen: personalFen, capFen: personalFen, dayKey, monthKey, evidenceRef, createdBy: actor,
  } });
  await recordSettlementMovement(tx, { payerAccountId, reservationId: aggregate.id, chargeId: charge.id,
    before, charge: { id: fundsTransactionId, amountFen: personalFen }, credit: null, overdraft: null });
  await tx.billingReservation.update({ where: { id: aggregate.id }, data: { state: "settled",
    resolutionKey: requestHash, resolutionEvidenceRef: evidenceRef, resolvedBy: actor, resolvedAt: at, version: 2 } });
  Object.assign(details, { chargeId: charge.id, reservationId: aggregate.id, fundsTransactionId });
  const payload = JSON.stringify({ chargeId: charge.id, reservationId: aggregate.id, mode: "enforce", payerAccountId,
    operationRef, fundsTransactionId, quantity: quantity.toString(), chargeFen: personalFen.toString(),
    capFen: personalFen.toString(), dayKey, monthKey, evidenceRef });
  await tx.billingOutbox.create({ data: { aggregateType: "BillingCharge", aggregateId: charge.id,
    eventType: "billing.charge.settled", payload, payloadHash: createHash("sha256").update(payload).digest("hex") } });
}
type Proof = z.infer<typeof evidence>;
const unknown = { status: "unknown", closed: false } as const;
const reject = (code: string) => ({ status: "rejected", code, closed: false } as const);
const forbidden = reject("prepaid_forbidden");
const conflict = reject("idempotency_conflict");
const min = (...values: bigint[]) => values.reduce((a, b) => a < b ? a : b);
const final = (e: WindowEvent) => e.kind === "settled" || e.kind === "released";
// Older pending rows used a derived storage key. Confirmations share the original public key.
const logicalKey = (e: WindowEvent) => e.details.confirmedKey ?? e.details.pendingKey ?? e.actionKey;
async function now(tx: Tx) {
  const [clock] = await tx.$queryRaw<{ at: Date }[]>`SELECT UTC_TIMESTAMP(3) AS at`;
  return clock.at;
}

async function load(tx: Tx, who: PrepaidSubject, input: WindowRoot | { holdRef: string }, mode: "read" | "write") {
  const { holdRef } = input, { workspaceId, payerAccountId } = who;
  const original = "original" in input ? input.original : undefined;
  const log = await events(tx, holdRef);
  const opened = log[0];
  if (!opened || opened.kind !== "opened" || (original && opened.requestHash !== digest("window/v1", who, original)) ||
      (original && original.operationRef !== opened.operationRef) ||
      log.some(e => e.workspaceId !== workspaceId || e.operationRef !== opened.operationRef ||
        e.payerAccountId !== payerAccountId || e.holdRef !== holdRef)) return null;
  // The payer mutex is held. Attempts are immutable and require no UPDATE privilege.
  const attempts = await tx.$queryRaw<Array<{ segment: number; requestId: string; requestHash: string;
    streamRef: string; authorizationHash: string; reservationId: string | null; refusalMask: number;
    grantId: string; grantVersion: number; priceVersionId: string; dayKey: string; createdAt: Date }>>`
    SELECT * FROM BillingPrepaidWindow WHERE workspaceId=${workspaceId} AND payerAccountId=${payerAccountId}
      AND operationRef=${opened.operationRef} ORDER BY segment FOR SHARE`;
  if (attempts[0]?.reservationId !== holdRef || attempts[0].requestHash !== opened.requestHash) return null;
  const ids = attempts.flatMap(w => w.reservationId ? [w.reservationId] : []);
  const held = await tx.$queryRaw<BillingReservation[]>`SELECT * FROM BillingReservation
    WHERE id IN (${Prisma.join(ids)}) AND payerAccountId=${payerAccountId} ORDER BY id
    ${mode === "write" ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`}`;
  const first = held.find(r => r.id === holdRef);
  if (!first || held.length !== ids.length) return null;
  const started = log.find(e => e.kind === "started");
  const latest = log[log.length - 1];
  const rows: BillingReservation[] = [];
  for (const [i, w] of attempts.entries()) {
    if (Number(w.segment) !== i || w.streamRef !== (original?.streamRef ?? attempts[0].streamRef) || w.authorizationHash !== opened.details.authorizationHash ||
        w.dayKey !== (i && started ? started.dayKey : opened.dayKey)) return null;
    if (!w.reservationId) {
      if (!w.refusalMask || i !== attempts.length - 1) return null;
      continue;
    }
    const row = held.find(r => r.id === w.reservationId);
    if (!row || row.idempotencyKey !== w.requestHash || row.subjectWorkspaceId !== workspaceId ||
        row.operationRef !== digest(workspaceId, opened.operationRef, i) || row.grantId !== first.grantId ||
        row.grantId !== w.grantId || row.grantVersion !== Number(w.grantVersion) || row.priceVersionId !== w.priceVersionId ||
        row.priceVersionId !== first.priceVersionId || row.priceContentHash !== first.priceContentHash ||
        row.payerBindingId !== first.payerBindingId || row.payerBindingVersion !== first.payerBindingVersion ||
        row.billingMode !== "enforce" || row.admission !== "standard" || row.dayKey !== w.dayKey ||
        row.quantity !== BigInt(i ? "1" : original?.quantityLimit ?? first.quantity) || row.meterUnit !== (original?.meterUnit ?? first.meterUnit) ||
        row.billingEventRef !== (original?.billingEventRef ?? first.billingEventRef) || row.state !== (final(latest) ? "released" : "held") ||
        (final(latest) && (row.resolutionKey !== digest(latest.requestHash, row.id) ||
          row.resolutionEvidenceRef !== latest.evidenceRef))) return null;
    rows.push(row);
  }
  return { first, opened, latest, log, rows, started, attempts, held: rows.reduce((s, r) => s + r.chargeFen, zero) };
}
type Context = NonNullable<Awaited<ReturnType<typeof load>>>;

async function limitsFor(tx: Tx, row: BillingReservation, day: string, at: Date) {
  const { grantId, payerAccountId, meterUnit, billingEventRef } = row;
  const periodKeys = periods(day);
  const limits = await reservationCeilings(tx, { payerRef: payerAccountId, grantId, meterUnit, billingEventRef },
    { at, periodKeys, billingMode: "enforce" });
  const buckets = await lockBuckets(tx, { id: grantId, payerAccountId }, periodKeys, "enforce");
  return { buckets, limits };
}

async function begin(tx: Tx, c: Context, proof: Proof, event: WindowEvent) {
  const { first, held, opened } = c;
  if (c.latest !== opened || proof.final || proof.dailyCapFen === undefined || proof.grantVersion !== first.grantVersion) return conflict;
  const binding = await resolvePayerForWorkspaceInTransaction(tx, event.workspaceId, "consumer");
  if (binding.bindingId !== first.payerBindingId || binding.bindingVersion !== first.payerBindingVersion ||
      binding.payerAccountId !== first.payerAccountId || binding.billingMode !== "enforce") return forbidden;
  const at = await now(tx), keys = billingPeriodKeys(at);
  const { payerAccountId, grantId, priceVersionId, priceContentHash, meterUnit, billingEventRef, quantity } = first;
  const grant = await tx.spendGrant.findUniqueOrThrow({ where: { id: grantId } });
  if (grant.version !== first.grantVersion || grant.triggerKind !== "scheduled" || at >= new Date(opened.details.priceThrough)) {
    return reject("window_expired");
  }
  const price = await readApprovedBillingPrice(tx, { productCode: opened.details.productCode, meterUnit, billingEventRef,
    priceVersionId, priceContentHash, at, quantity });
  if (price.chargeFen !== held) return conflict;
  const usage = await exposure(tx, payerAccountId, keys.day, true);
  const cash = await amounts(tx, payerAccountId, keys.day);
  if (!cash || cash.availableFen < zero) return reject("funds");
  if (cash.usedFen + (keys.day === first.dayKey ? zero : held) > proof.dailyCapFen) return reject("daily_cap");
  const { limits, buckets } = await limitsFor(tx, first, keys.day, at);
  const ceiling = min(limits.perChargeLimitFen, proof.actionLimitFen, BigInt(opened.details.actionLimitFen));
  const old = await lockBuckets(tx, { id: grantId, payerAccountId }, periods(first.dayKey), "enforce");
  for (const [i, b] of buckets.entries()) {
    const cap = i ? limits.monthlyLimitFen : limits.dailyLimitFen;
    const add = old[i].periodKey === b.periodKey ? zero : held;
    if (held > ceiling || b.reservedFen + b.settledFen + add > cap || old[i].reservedFen < held) return reject("hard_limit");
  }
  const checked = await now(tx);
  const reason = checkExposure(usage, proof.risk, checked);
  if (reason) return reject(reason);
  if (billingPeriodKeys(checked).day !== keys.day || checked >= new Date(opened.details.priceThrough)) return reject("window_expired");
  for (const [i, b] of buckets.entries()) {
    if (old[i].periodKey === b.periodKey) continue;
    await moveBucket(tx, grantId, "enforce", old[i], { reservedDelta: -held, settledDelta: zero, ceiling: null });
    await moveBucket(tx, grantId, "enforce", b, { reservedDelta: held, settledDelta: zero,
      ceiling: i ? limits.monthlyLimitFen : limits.dailyLimitFen });
  }
  await appendEvent(tx, { ...event, kind: "started", dayKey: keys.day, details: {
    meter: proof.meter, riskVersion: proof.risk!.version, actionLimitFen: ceiling.toString(),
    dailyCapFen: proof.dailyCapFen.toString(), priceThrough: opened.details.priceThrough } });
  return null;
}

// Pending observations replace neither a confirmed estimate nor a hold. A later verified observation
// uses a fresh action key and the previous snapshot key. No callback retries a financial instruction.
async function resolve(tx: Tx, c: Context, proof: Proof, event: WindowEvent, supplement?: ConsumerPolicy["supplement"]) {
  const { first, held, latest, started, log } = c;
  const { outcome } = proof.command;
  if (outcome.kind === "start") return begin(tx, c, proof, event);
  if (proof.grantVersion !== first.grantVersion || proof.final !== (outcome.kind === "settle" || outcome.kind === "release")) {
    return forbidden;
  }
  // Counts may still fall to zero. Only a terminal count may pin a price and preclude full release.
  if (outcome.kind === "estimate" && proof.meter === "count") return reject("meter_invalid");
  const { payerAccountId, dayKey } = event;
  await exposure(tx, payerAccountId, dayKey, true);
  const at = await now(tx);
  const pin = log.find(e => e.details.pricedAt)?.details;
  if (outcome.kind === "release") {
    if (pin || latest.kind === "estimate") return conflict;
    event.kind = "released";
    event.releasedFen = held;
    event.details.reason = outcome.reason;
  } else if (outcome.kind === "pending") {
    await appendEvent(tx, { ...event, kind: "pending", grossFen: latest.grossFen, companyFen: latest.companyFen,
      personalFen: latest.personalFen, unresolvedFen: latest.unresolvedFen, details: { reason: "unconfirmed" } });
    return null;
  } else {
    const { startedAt, pricedAt, quantityUsed, totalMillis } = outcome;
    if (!started || proof.meter !== started.details.meter || startedAt < started.recordedAt ||
        billingPeriodKeys(startedAt).day !== dayKey || pricedAt < startedAt || pricedAt > at ||
        pricedAt >= new Date(started.details.priceThrough) ||
        (pin && (pin.startedAt !== startedAt.toISOString() || pin.pricedAt !== pricedAt.toISOString()))) return conflict;
    const quantity = BigInt(quantityUsed);
    if (!quantity || (proof.meter === "minute" ?
      !totalMillis || meteredUnits(BigInt(totalMillis), BigInt(60000)) !== quantity :
      totalMillis !== undefined || quantity > first.quantity)) return reject("meter_invalid");
    const { grantId, priceVersionId, priceContentHash, billingEventRef, meterUnit } = first;
    const price = await readApprovedBillingPrice(tx, { productCode: c.opened.details.productCode, priceVersionId,
      priceContentHash, billingEventRef, meterUnit, at: pricedAt, quantity });
    const gross = price.chargeFen;
    if (c.rows.some(r => r.chargeFen * quantity !== gross * r.quantity)) return conflict;
    const cash = await amounts(tx, payerAccountId, dayKey);
    if (!cash || cash.availableFen < zero) return reject("cash_unverified");
    // Existing coverage was authorized before withdrawal. Any additional amount needs live authority.
    let ceiling = min(proof.actionLimitFen, BigInt(started.details.actionLimitFen));
    if (gross > held) {
      const grant = await tx.spendGrant.findUniqueOrThrow({ where: { id: grantId } });
      if (grant.state !== "active" || grant.version !== first.grantVersion || at >= grant.validUntil ||
          !price.effectiveUntil || at >= price.effectiveUntil) ceiling = held;
      else {
        const { buckets, limits } = await limitsFor(tx, first, dayKey, at);
        ceiling = min(ceiling, limits.perChargeLimitFen, ...buckets.map((b, i) =>
          (i ? limits.monthlyLimitFen : limits.dailyLimitFen) - b.settledFen - b.reservedFen + held));
      }
    }
    const refusal = Number(c.attempts[c.attempts.length - 1].refusalMask);
    const failure = log.find(e => e.kind === "refused");
    const confirmedShortfall = proof.confirmedShortfall && refusal === 1 && failure?.details.mask === "1";
    // Later inflows must not enlarge an already observed shortfall's debit authority.
    const observed = failure?.details;
    const available = observed ? min(cash.availableFen, BigInt(observed.availableFen)) : cash.availableFen;
    const extra = min(gross - held, available);
    let permit: string | null = null;
    if (gross <= ceiling && confirmedShortfall && observed && extra > zero && supplement && proof.final) {
      const binding = await resolvePayerForWorkspaceInTransaction(tx, event.workspaceId, "consumer").catch((error: unknown) => {
        if (error instanceof Error && ["payer_unresolved", "payer_account_unavailable"].includes(error.message)) return null;
        throw error;
      });
      if (binding?.bindingId === first.payerBindingId && binding.bindingVersion === first.payerBindingVersion &&
          binding.payerAccountId === payerAccountId && binding.billingMode === "enforce") {
        permit = await supplement(tx, { payerAccountId, operationRef: event.operationRef, holdRef: event.holdRef,
          evidenceRef: event.evidenceRef, extraFen: extra, availableFen: cash.availableFen, at,
          refusalAvailableFen: BigInt(observed.availableFen), refusedAt: new Date(observed.observedAt) });
      }
    }
    const allocation = allocateCharge({ gross, held, available, ceiling, confirmedShortfall,
      supplementLimit: permit && root.shape.holdRef.safeParse(permit).success ? extra : undefined });
    event.details = { quantityUsed, startedAt: startedAt.toISOString(), pricedAt: pricedAt.toISOString(),
      ...(totalMillis ? { totalMillis } : {}), availableFen: cash.availableFen.toString(), observedAt: at.toISOString() };
    if (allocation.state === "pending") {
      const known = min(gross, latest.companyFen);
      if (proof.final && latest.details.pendingKey) return reject("still_pending");
      await appendEvent(tx, { ...event, kind: "pending", grossFen: gross, companyFen: known, unresolvedFen: gross - known,
        details: { ...event.details, reason: allocation.reason, ...(proof.final ? { pendingKey: event.actionKey } : {}) } });
      return null;
    }
    if (permit) Object.assign(event.details, { supplementRef: permit, extraFen: extra.toString() });
    event.grossFen = gross;
    event.personalFen = allocation.personal;
    event.companyFen = allocation.company;
    if (!proof.final) {
      await appendEvent(tx, { ...event, kind: "estimate" });
      return null;
    }
    event.releasedFen = allocation.released;
    event.kind = "settled";
    if (latest.details.pendingKey) {
      // The pending row owns the caller's key permanently. '!' cannot start a caller-supplied key.
      event.details.confirmedKey = event.actionKey;
      event.actionKey = "!confirm:" + event.requestHash;
    }
  }
  await closeHolds(tx, c.rows, event, at);
  await appendEvent(tx, event);
  return null;
}

async function receipt(tx: Tx, c: Context, entry: StoredEvent, finance: boolean) {
  const { details, payerAccountId, dayKey, holdRef, operationRef } = entry;
  const settled = entry.kind === "settled";
  if (settled) {
    const charge = await tx.billingCharge.findUniqueOrThrow({ where: { id: details.chargeId } });
    const payment = await tx.fundsTransaction.findUniqueOrThrow({ where: { id: details.fundsTransactionId },
      include: { entries: true } });

    if (charge.reservationId !== details.reservationId || charge.operationRef !== digest("consolidate", holdRef) ||
        charge.payerAccountId !== payerAccountId || charge.grantId !== c.first.grantId ||
        charge.priceVersionId !== c.first.priceVersionId || charge.priceContentHash !== c.first.priceContentHash ||
        charge.chargeFen !== entry.personalFen || charge.quantity.toString() !== details.quantityUsed ||
        charge.idempotencyKey !== entry.requestHash || charge.evidenceRef !== entry.evidenceRef || charge.dayKey !== dayKey ||
        charge.fundsTransactionId !== payment.id || payment.kind !== "charge" || payment.payerAccountId !== payerAccountId ||
        payment.operationKey !== "charge:" + charge.reservationId || payment.evidenceRef !== entry.evidenceRef ||
        payment.entries.length !== 2 || payment.entries.some(e => e.amountFen !== entry.personalFen ||
          e.payerAccountId !== payerAccountId || e.account !== (e.direction === "debit" ? "customer_wallet_available" : "charge_revenue")) ||
        entry.personalFen + entry.releasedFen !== c.held + BigInt(details.extraFen ?? "0")) throw new Error("receipt_inconsistent");
  }
  const attempts = c.attempts.map(w => ({ requestId: w.requestId, segment: Number(w.segment),
    reservationId: w.reservationId, closed: !w.reservationId, at: w.createdAt.toISOString(),
    capFen: c.rows[Number(w.segment)]?.chargeFen.toString() ?? "0",
    reasons: ["funds", "daily_cap", "hard_limit"].filter((_, i) => Number(w.refusalMask) & (1 << i)) }));
  const common = { status: "recorded", state: entry.kind, authorizesExecution: false, operationRef, holdRef,
    streamRef: c.attempts[0].streamRef, actionKey: logicalKey(entry), dayKey, recordedAt: entry.recordedAt.toISOString(),
    priceVersionId: c.first.priceVersionId, priceContentHash: c.first.priceContentHash,
    grantId: c.first.grantId, grantVersion: c.first.grantVersion, attempts, heldFen: final(c.latest) ? "0" : c.held.toString(),
    personalFen: settled ? entry.personalFen.toString() : "0", releasedFen: entry.releasedFen.toString(),
    quantityUsed: details.quantityUsed, totalMillis: details.totalMillis, startedAt: details.startedAt, pricedAt: details.pricedAt,
    chargeId: details.chargeId, receiptRef: entry.seq.toString(), reason: details.reason } as const;
  if (!finance) return common;
  const totals = await exposure(tx, payerAccountId, dayKey, false);
  const scope = (v: typeof totals.accountDay) => ({ bookedFen: v.booked.toString(), estimatedFen: v.estimated.toString(),
    incomplete: v.incomplete });
  return { ...common, payerAccountId, evidenceRef: entry.evidenceRef, companyFen: entry.companyFen.toString(),
    grossFen: entry.grossFen.toString(), unresolvedFen: entry.unresolvedFen.toString(),
    estimatedPersonalFen: !final(entry) ? entry.personalFen.toString() : "0",
    settlementOperationRef: settled ? digest("consolidate", holdRef) : undefined,
    transactionId: details.fundsTransactionId, extraFen: details.extraFen,
    exposure: { accountDay: scope(totals.accountDay), accountMonth: scope(totals.accountMonth), platformDay: scope(totals.platformDay) },
    history: c.log.map(e => ({ actionKey: logicalKey(e), kind: e.kind, evidenceRef: e.evidenceRef,
      dayKey: e.dayKey, companyFen: e.companyFen.toString(), recordedAt: e.recordedAt.toISOString() })) };
}

// The owner list has the immutable hold id, not the private dispatch command.
// Reuse the full charge and journal checks. This path cannot authorize a write.
export async function ownerUsageLine(tx: Tx, who: PrepaidSubject, holdRef: string) {
  const c = await load(tx, who, { holdRef }, "read");
  if (!c) throw new Error("receipt_inconsistent");
  const row = await receipt(tx, c, c.latest, false);
  const { meterUnit, priceVersionId, priceContentHash, billingEventRef } = c.first;
  const rate = await readApprovedBillingPrice(tx, { productCode: c.opened.details.productCode,
    at: row.pricedAt ? new Date(row.pricedAt) : c.first.reservedAt, quantity: BigInt(1),
    meterUnit, priceVersionId, priceContentHash, billingEventRef });
  if (rate.unitPriceFenNumerator % rate.unitPriceDenominator !== zero ||
      c.rows.some(r => r.chargeFen !== rate.chargeFen * r.quantity)) throw new Error("receipt_inconsistent");
  const status = row.state === "settled" || row.state === "released" ? row.state :
    ["pending", "estimate", "refused"].includes(row.state) ? "pending" : "held";
  return { kind: "usage" as const, operationRef: row.operationRef, status, occurredAt: row.recordedAt,
    amountFen: final(c.latest) ? row.personalFen : null, quantity: status === "settled" ? row.quantityUsed : null,
    unitPriceFen: rate.chargeFen.toString(), meterUnit, releasedFen: row.releasedFen, heldFen: row.heldFen,
    receiptRef: row.receiptRef, totalMillis: status === "settled" ? row.totalMillis ?? null : null };
}

async function transact(tx: Tx, authority: ResolutionAuthority, action: ResolutionAction, input: WindowRoot | WindowResolution,
  execution: boolean) {
  const identity = authenticated.safeParse(await authority.identify(tx, action, structuredClone(input)));
  if (!identity.success) return forbidden;
  const { actorUserId, subject: who, access } = identity.data;
  const finance = access === "finance";
  if (finance ? execution || action !== "lookup" || !await findPlatformFinanceActorInTransaction(tx, actorUserId, ["maker", "checker"])
    : actorUserId !== who.userId) return forbidden;
  // Only historical resolution and authorized finance reads may rely on the original payer.
  // Lock live membership before the payer for new use, owner reads and any supplemental debit.
  const settling = action === "settle" || action === "confirm";
  const needsOwner = !finance && !settling && action !== "release";
  const supplement = settling ? consumerPolicy()?.supplement : undefined;
  const currentOwner = (needsOwner || !!supplement) && await lockCurrentOwner(tx, who);
  if ((needsOwner && !currentOwner) || !await lockWindowPayer(tx, who)) return forbidden;
  const c = await load(tx, who, input, action === "lookup" ? "read" : "write");
  if (!c) return unknown;
  if (!("actionKey" in input)) return receipt(tx, c, c.latest, finance);
  const requestHash = digest("resolution/v1", who, input);
  const previous = c.log.findLast(e => logicalKey(e) === input.actionKey);
  if (previous && previous.requestHash !== requestHash) return conflict;
  if (previous && !(action === "confirm" && previous.details.pendingKey)) return receipt(tx, c, previous, finance);
  if (c.latest.details.pendingKey && !previous) return conflict;
  if (action === "lookup" || (action === "confirm" && !previous)) return unknown;
  if (final(c.latest)) return conflict;
  const previousKey = logicalKey(c.latest);
  const proof = evidence.safeParse(await authority.verify(tx, structuredClone(input), previousKey));
  if (!proof.success || proof.data.previousKey !== previousKey ||
      digest("resolution/v1", proof.data.subject, proof.data.command) !== requestHash) return forbidden;
  if (!previous) {
    // All operations in a personal workspace serialize on its payer. Reserve older logical keys too.
    const [claimed] = await tx.$queryRaw<{ holdRef: string }[]>`SELECT holdRef FROM BillingPrepaidEvent
      WHERE workspaceId=${who.workspaceId} AND (actionKey=${input.actionKey} OR
        (kind='pending' AND JSON_UNQUOTE(JSON_EXTRACT(details,'$.pendingKey'))=${input.actionKey})) LIMIT 1`;
    if (claimed) return conflict;
  }
  const event: WindowEvent = { ...emptyAllocation, workspaceId: who.workspaceId, payerAccountId: who.payerAccountId,
    holdRef: input.holdRef, operationRef: input.original.operationRef, actionKey: input.actionKey,
    evidenceRef: input.evidenceRef, requestHash, kind: "pending", dayKey: c.started?.dayKey ?? c.opened.dayKey,
    details: {} };
  const failure = await resolve(tx, c, proof.data, event, currentOwner ? supplement : undefined);
  if (failure) return failure;
  const updated = await load(tx, who, input, "write");
  if (!updated || updated.latest.requestHash !== requestHash) throw new Error("event_inconsistent");
  return { ...await receipt(tx, updated, updated.latest, false), replayed: false };
}

async function run(client: PrismaClient, authority: ResolutionAuthority, action: ResolutionAction, input: WindowRoot | WindowResolution,
  lease?: object) {
  const access = windowAccess(client, lease, !("actionKey" in input));
  if (!access) return forbidden;
  if (input.original.segment || input.original.holdRef !== null) return reject("request_invalid");
  try {
    return await client.$transaction(tx => access(tx, () =>
      transact(tx, authority, action, input, lease !== undefined)),
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, maxWait: 5000, timeout: 10000 });
  } catch (error) {
    if (error instanceof Error && ["payer_binding_forbidden", "payer_unresolved", "payer_account_unavailable"].includes(error.message)) {
      return forbidden;
    }
    return unknown;
  }
}

export function resolvePrepaidWindow(client: PrismaClient, authority: ResolutionAuthority, action: ResolutionAction, input: WindowResolution, lease?: object) {
  const parsed = resolution.safeParse(input);
  if (!parsed.success) return reject("request_invalid");
  const kind = parsed.data.outcome.kind;
  if (action !== "lookup" && !(action === "confirm" && kind === "settle") && action !== (kind === "estimate" || kind === "pending" ? "observe" : kind)) return reject("request_invalid");
  return run(client, authority, action, parsed.data, lease);
}

export function readPrepaidWindow(client: PrismaClient, authority: ResolutionAuthority, input: WindowRoot) {
  const parsed = root.safeParse(input);
  return parsed.success ? run(client, authority, "lookup", parsed.data) : reject("request_invalid");
}
