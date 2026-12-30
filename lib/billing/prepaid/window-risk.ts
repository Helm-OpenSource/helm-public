import "server-only";
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { MAX_FEN } from "../funds/money";
import { order } from "./contract";

type Tx = Prisma.TransactionClient;
const money = z.bigint().positive().max(MAX_FEN);
const zero = BigInt(0);
export const riskPolicy = z.strictObject({
  version: order.shape.operationRef, validFrom: z.date(), validUntil: z.date(),
  accountDayFen: money, accountMonthFen: money, platformDayFen: money,
});
export type RiskPolicy = z.infer<typeof riskPolicy>;
export type WindowEvent = {
  workspaceId: string; payerAccountId: string; operationRef: string; holdRef: string;
  actionKey: string; kind: "opened" | "started" | "priced" | "refused" | "estimate" | "pending" | "settled" | "released";
  requestHash: string; evidenceRef: string; dayKey: string; grossFen: bigint; personalFen: bigint;
  companyFen: bigint; unresolvedFen: bigint; releasedFen: bigint; details: Record<string, string>;
};
export type StoredEvent = WindowEvent & { seq: bigint; recordedAt: Date };
export const digest = (...items: unknown[]) => createHash("sha256").update(JSON.stringify(items)).digest("hex");
export const emptyAllocation = { grossFen: zero, personalFen: zero, companyFen: zero, unresolvedFen: zero, releasedFen: zero };

export async function appendEvent(tx: Tx, e: WindowEvent) {
  const inserted = await tx.$executeRaw`INSERT INTO BillingPrepaidEvent
    (workspaceId,payerAccountId,operationRef,holdRef,actionKey,kind,requestHash,evidenceRef,dayKey,
      grossFen,personalFen,companyFen,unresolvedFen,releasedFen,details,recordedAt)
    VALUES (${e.workspaceId},${e.payerAccountId},${e.operationRef},${e.holdRef},${e.actionKey},${e.kind},
      ${e.requestHash},${e.evidenceRef},${e.dayKey},${e.grossFen},${e.personalFen},${e.companyFen},
      ${e.unresolvedFen},${e.releasedFen},${JSON.stringify(e.details)},UTC_TIMESTAMP(3))`;
  if (inserted !== 1) throw new Error("prepaid_event_missing");
}

export function events(tx: Tx, holdRef: string) {
  return tx.$queryRaw<StoredEvent[]>`SELECT * FROM BillingPrepaidEvent WHERE holdRef=${holdRef} ORDER BY seq`;
}

// All writers already hold the payer row. Lock in account day, account month, platform day order.
// Latest snapshot per root, even when an estimate is replaced on another calendar day.
export async function exposure(tx: Tx, payer: string, day: string, lock: boolean) {
  const month = day.slice(0, 7);
  if (lock) {
    for (const key of [digest("day", payer, day), digest("month", payer, month), digest("platform", day)]) {
      await tx.$executeRaw`INSERT INTO BillingPrepaidScope(scopeKey) VALUES (${key})
        ON DUPLICATE KEY UPDATE scopeKey=scopeKey`;
    }
  }
  // A pending final can cost the platform at most the whole metered amount. An observation
  // without a final total also needs the original authorization bound, even if gross is still zero.
  // No estimate changes the booked allocation. Missing bounds exhaust the maximum legal limit.
  // Preserve MySQL's exact decimal sums across accounts, even above the signed BIGINT range.
  type Sum = { period: string; booked: string; estimated: string; incomplete: bigint };
  const sums = await tx.$queryRaw<Sum[]>`SELECT e.dayKey AS period,
    CAST(SUM(IF(e.kind='settled',e.companyFen,0)) AS CHAR) AS booked,
    CAST(SUM(IF(e.kind IN ('estimate','pending'),e.companyFen,0)) AS CHAR) AS estimated,
    CAST(SUM(e.kind='pending') AS SIGNED) AS incomplete
    FROM BillingPrepaidEvent e
    WHERE e.payerAccountId=${payer} AND e.dayKey LIKE ${month+"%"}
      AND NOT EXISTS (SELECT 1 FROM BillingPrepaidEvent n WHERE n.holdRef=e.holdRef AND n.seq>e.seq)
    GROUP BY e.dayKey
    UNION ALL SELECT 'platform',
    CAST(COALESCE(SUM(IF(e.kind='settled',e.companyFen,0)),0) AS CHAR),
    CAST(COALESCE(SUM(CASE
      WHEN e.kind='estimate' THEN e.companyFen
      WHEN e.kind='pending' AND JSON_EXTRACT(e.details,'$.pendingKey') IS NOT NULL THEN e.grossFen
      WHEN e.kind='pending' THEN GREATEST(e.grossFen, COALESCE((
        SELECT CAST(JSON_UNQUOTE(JSON_EXTRACT(cap.details,'$.actionLimitFen')) AS UNSIGNED)
        FROM BillingPrepaidEvent cap WHERE cap.holdRef=e.holdRef AND cap.kind IN ('opened','started')
        ORDER BY cap.seq DESC LIMIT 1), ${MAX_FEN}))
      ELSE 0 END),0) AS CHAR),
    0
    FROM BillingPrepaidEvent e WHERE e.dayKey=${day}
      AND NOT EXISTS (SELECT 1 FROM BillingPrepaidEvent n WHERE n.holdRef=e.holdRef AND n.seq>e.seq)`;
  const total = (rows: Sum[]) => rows.reduce((a, b) => ({ booked: a.booked + BigInt(b.booked),
    estimated: a.estimated + BigInt(b.estimated), incomplete: a.incomplete || Boolean(Number(b.incomplete)) }),
  { booked: zero, estimated: zero, incomplete: false });
  return { accountDay: total(sums.filter(s => s.period === day)), accountMonth: total(sums.filter(s => s.period !== "platform")),
    platformDay: total(sums.filter(s => s.period === "platform")) };
}

export function checkExposure(usage: Awaited<ReturnType<typeof exposure>>, limits: RiskPolicy | undefined, at: Date) {
  if (!limits || limits.validFrom > at || limits.validUntil <= at) return "limits_unavailable";
  for (const scope of ["accountDay", "accountMonth", "platformDay"] as const) {
    const { incomplete, booked, estimated } = usage[scope];
    if (incomplete) return "exposure_incomplete";
    if (booked + estimated >= limits[`${scope}Fen`]) return "exposure_limit";
  }
  return null;
}
