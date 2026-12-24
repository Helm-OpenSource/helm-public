import "server-only";
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { SpendGrantRefusal, type BillingPeriodKeys, type SpendGrantLimits } from "../grants/price-grants";

export const RENEWAL = "spend_grant_renewal";
type Meter = { billingEventRef: string; meterUnit: string };
type Window = {
  id: string; state: string; validFrom: Date; validUntil: Date; priceVersionId: string;
  effectiveFrom: Date; effectiveUntil: Date | null; dbNow: Date;
};
type GrantWindow = Window & SpendGrantLimits & {
  version: number; productId: string; priceVersion: number; priceContentHash: string;
};

// The predecessor and resultRef are immutable in the platform operation. Give its successor a unique,
// deterministic PK as well, so metering needs neither approval records nor extra SELECT privileges.
// The ID is a reference only: look up both rows under the same payer and meter; never trust a caller's link.
const PREFIX = "renew-";
export const successorId = (previousGrantId: string) =>
  PREFIX + createHash("sha256").update("spend-grant-renewal/v1:" + previousGrantId).digest("hex");

function windowQuery(payerAccountId: string, meter: Meter, extra = Prisma.empty) {
  return Prisma.sql`SELECT g.id, g.state, g.validFrom, g.validUntil, g.priceVersionId,
      v.effectiveFrom, v.effectiveUntil, UTC_TIMESTAMP(3) AS dbNow ${extra}
    FROM SpendGrant g JOIN BillingPriceVersion v ON v.id = g.priceVersionId
    WHERE g.payerAccountId = ${payerAccountId} AND CAST(v.billingEventRef AS BINARY) = CAST(${meter.billingEventRef} AS BINARY)
      AND v.meterUnit = ${meter.meterUnit}`;
}

export async function quotedGrant(tx: Prisma.TransactionClient, payerAccountId: string, meter: Meter) {
  const rows = await tx.$queryRaw<Window[]>(windowQuery(payerAccountId, meter));
  return activeLineage(rows)[0];
}

export function meterWindows(tx: Prisma.TransactionClient, payerAccountId: string, meter: Meter) {
  return tx.$queryRaw<GrantWindow[]>(windowQuery(payerAccountId, meter, Prisma.sql`,
    g.version, g.perChargeLimitFen, g.dailyLimitFen, g.monthlyLimitFen, g.productId,
    v.version AS priceVersion, v.contentHash AS priceContentHash`));
}

type Interval = Pick<Window, "validFrom" | "validUntil" | "effectiveFrom" | "effectiveUntil">;
export const begins = (row: Interval) => Math.max(+row.validFrom, +row.effectiveFrom);
export const ends = (row: Interval) => Math.min(+row.validUntil, row.effectiveUntil?.getTime() ?? Infinity);

// Writers hold the payer lock. Use a current read even when the platform transaction established
// a repeatable-read snapshot before waiting for that lock. Paused and disabled grants can resume.
export function lockedMeterWindows(tx: Prisma.TransactionClient, payerAccountId: string, meter: Meter) {
  return tx.$queryRaw<Window[]>(Prisma.sql`${windowQuery(payerAccountId, meter)} FOR SHARE`);
}

export function overlapsMeter(rows: Window[], from: number, until: number) {
  return rows.some(row => row.state !== "revoked" && row.state !== "expired" &&
    Math.max(begins(row), from) < Math.min(ends(row), until));
}

type MeterWindow = Window & Meter & { payerAccountId: string; unitPriceFenNumerator: bigint; unitPriceDenominator: bigint };
export function meterKey(payerAccountId: string, meter: Meter) {
  return JSON.stringify([payerAccountId, meter.billingEventRef, meter.meterUnit]);
}

// One snapshot for the batch. Keep historical parents in the input, and distinguish a meter
// outside its window (absent) from an ambiguous or blocked current grant (null).
export async function currentMeterGrants(tx: Prisma.TransactionClient, payers: string[], lock: boolean) {
  const current = new Map<string, MeterWindow | null>();
  if (!payers.length) return current;
  const rows = await tx.$queryRaw<MeterWindow[]>`SELECT g.id, g.payerAccountId, g.state, g.validFrom, g.validUntil,
      g.priceVersionId, v.effectiveFrom, v.effectiveUntil, UTC_TIMESTAMP(3) AS dbNow, v.billingEventRef,
      v.meterUnit, v.unitPriceFenNumerator, v.unitPriceDenominator
    FROM SpendGrant g JOIN BillingPriceVersion v ON v.id = g.priceVersionId
    WHERE g.payerAccountId IN (${Prisma.join(payers)}) ${lock ? Prisma.sql`FOR SHARE` : Prisma.empty}`;
  const groups = new Map<string, MeterWindow[]>();
  for (const row of rows) {
    const key = meterKey(row.payerAccountId, row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  for (const [key, group] of groups) {
    if (!group.some(row => isCurrent(row, row.dbNow))) continue;
    try {
      current.set(key, activeLineage(group)[0]);
    } catch (error) {
      if (!(error instanceof SpendGrantRefusal) || error.code !== "grant_not_active") throw error;
      current.set(key, null);
    }
  }
  return current;
}

function isCurrent(row: Window, at: Date) {
  return row.state === "active" && begins(row) <= +at && +at < ends(row);
}
export function describeWindow(row: GrantWindow) {
  return { grantId: row.id, grantVersion: row.version, state: row.state, priceVersionId: row.priceVersionId,
    priceVersion: row.priceVersion, priceContentHash: row.priceContentHash, validFrom: row.validFrom, validUntil: row.validUntil,
    effectiveFrom: row.effectiveFrom, effectiveUntil: row.effectiveUntil, usableFrom: new Date(begins(row)), usableUntil: new Date(ends(row)) };
}

/** Match first, then follow all predecessors. A later pause or revocation must not be bypassed at cutover. */
export function activeLineage<T extends Window>(rows: T[], at = rows[0]?.dbNow) {
  const matching = rows.filter(row => isCurrent(row, at));
  if (matching.length !== 1) throw new SpendGrantRefusal("grant_not_active");
  const chain = [matching[0]];
  if (!chain[0].id.startsWith(PREFIX)) return chain;
  const parents = new Map(rows.map(row => [successorId(row.id), row]));
  let current = matching[0];
  while (current.id.startsWith(PREFIX)) {
    const parent = parents.get(current.id);
    if (!parent || parent.state !== "active" ||
        begins(parent) >= ends(parent) || ends(parent) !== begins(current)) throw new SpendGrantRefusal("grant_not_active");
    chain.push(parent);
    current = parent;
  }
  return chain;
}

export function sharedLimits(chain: GrantWindow[]) {
  const min = (key: keyof SpendGrantLimits) => chain.reduce((low, row) => row[key] < low ? row[key] : low, chain[0][key]);
  return { perChargeLimitFen: min("perChargeLimitFen"), dailyLimitFen: min("dailyLimitFen"), monthlyLimitFen: min("monthlyLimitFen") };
}

/** Called under PayerAccount FOR UPDATE, after ordinary single-grant validation. Deduct only OTHER
 * buckets from each ceiling. The current grant's locked buckets are still updated once, by their original CAS. */
export async function reservationCeilings(tx: Prisma.TransactionClient, request: Meter & { payerRef: string; grantId: string },
  admitted: { at: Date; billingMode: "shadow" | "enforce"; periodKeys: BillingPeriodKeys; chargeFen: bigint }) {
  const rows = await meterWindows(tx, request.payerRef, request);
  const chain = activeLineage(rows, admitted.at);
  if (chain[0].id !== request.grantId) throw new SpendGrantRefusal("grant_not_active");
  const limits = sharedLimits(chain);
  if (admitted.chargeFen > limits.perChargeLimitFen) throw new SpendGrantRefusal("grant_per_charge_exceeded");
  const otherIds = chain.slice(1).map(row => row.id);
  // Normally a future window has no usage. Include it if the database clock moved back across
  // a cutover. Its own state and future limits do not change the current grant's authority.
  const byId = new Map(rows.map(row => [row.id, row]));
  let current = chain[0];
  while (byId.size > 1) {
    const next = byId.get(successorId(current.id));
    if (!next) break;
    if (next.productId !== current.productId || begins(next) !== ends(current) || begins(next) >= ends(next)) {
      throw new SpendGrantRefusal("grant_not_active");
    }
    otherIds.push(next.id);
    current = next;
  }
  if (otherIds.length) {
    const prior = await tx.$queryRaw<Array<{ payerAccountId: string; periodKind: "day" | "month"; settledFen: bigint; reservedFen: bigint }>>`
      SELECT payerAccountId, periodKind, settledFen, reservedFen FROM BudgetBucket
      WHERE grantId IN (${Prisma.join(otherIds)})
        AND billingMode = ${admitted.billingMode}
        AND ((periodKind = 'day' AND periodKey = ${admitted.periodKeys.day})
          OR (periodKind = 'month' AND periodKey = ${admitted.periodKeys.month})) FOR UPDATE`;
    for (const bucket of prior) {
      if (bucket.payerAccountId !== request.payerRef) throw new SpendGrantRefusal("grant_not_active");
      const key = bucket.periodKind === "day" ? "dailyLimitFen" : "monthlyLimitFen";
      limits[key] -= bucket.settledFen + bucket.reservedFen;
    }
  }
  return limits;
}
