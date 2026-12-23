/** Candidate MySQL adapter. Its transaction primitives are also used by the
 * governed gateway when a separately trusted charge authority is supplied. */
import { randomUUID } from "node:crypto";

import { Prisma, type PrismaClient } from "@prisma/client";

import type { AtomicReservationResult, ReserveSpendRecord, SpendReservationStore } from "./spend-reservation";

const MAX_MICROS = BigInt("9223372036854775807");
const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;
const RETRIES = 4;

type RefusalReason = "conflict" | "budget_exhausted" | "period_policy_conflict" | "budget_config_conflict" |
  "period_currency_conflict" | "legacy_period_requires_reconciliation" | "spend_invariant_breach";

class Refusal extends Error {
  constructor(readonly reason: RefusalReason) { super(reason); }
}

/** Thrown, before any write, for a budget currency the runtime does not admit yet: on reservation, and on settle,
 * unknown or release of a ledger row or counter that is not in USD. */
export const SPEND_BUDGET_CURRENCY_UNSUPPORTED = "spend_budget_currency_unsupported";

function refuseUnsupportedCurrency(): never {
  throw new Error(SPEND_BUDGET_CURRENCY_UNSUPPORTED);
}

function amount(value: bigint, name: string): bigint {
  if (value < BigInt(0) || value > MAX_MICROS) throw new RangeError(`${name}_out_of_range`);
  return value;
}

const IDENTITY_FIELDS = [
  "workspaceId", "attemptRef", "periodKey", "periodPolicyVersion", "budgetConfigVersion",
  "contractVersion", "operationRef",
  "maximumChargeMicros", "provider", "model", "budgetCurrency", "providerCurrency", "quoteRef",
  "quoteHash", "priceBookRef", "priceBookVersion", "priceBookHash", "fxSnapshotRef", "fxSnapshotHash",
  "policyApprovalRef", "budgetMode", "budgetLimitMicros", "provenanceState",
] as const;

function identityMatches(row: Record<string, unknown>, input: ReserveSpendRecord): boolean {
  return IDENTITY_FIELDS.every((field) => row[field] === input[field]);
}

function retryable(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError &&
    (error.code === "P2002" || error.code === "P2034");
}

async function retryConflicts<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try { return await run(); }
    catch (error) {
      if (!retryable(error) || attempt >= RETRIES) throw error;
    }
  }
}

/** Runs admission inside the caller's transaction. Refusals throw so its earlier
 * ledger insert and any dispatch claim are rolled back together. */
export async function reserveSpendInTransaction(
  tx: Prisma.TransactionClient,
  input: ReserveSpendRecord,
): Promise<AtomicReservationResult> {
  // Whatever the caller's types say: the counter is created in, and matched on, this currency below.
  if (input.budgetCurrency !== "USD" && input.budgetCurrency !== "CNY") refuseUnsupportedCurrency();
  amount(input.maximumChargeMicros, "maximum_charge_micros");
  if (input.budgetLimitMicros !== null) amount(input.budgetLimitMicros, "budget_limit_micros");
  if (!Number.isFinite(input.expiresAt.getTime())) throw new RangeError("expires_at_invalid");
  const existing = await tx.lLMSpendLedgerEntry.findUnique({
    where: { workspaceId_attemptRef: { workspaceId: input.workspaceId, attemptRef: input.attemptRef } },
  });
  if (existing) return identityMatches(existing, input) ? "duplicate" : "conflict";

  // Lock order, shared by every write path of this store: the period's compatibility fence, then its counter row,
  // then ledger rows. The currency triggers planned for a later migration read the month's counter while a ledger
  // row is written, and a read in a trigger is a locking (shared) read; holding the counter's exclusive lock before
  // any ledger write means that read will never wait on, nor block, another transaction. Every locking statement also names the unique key with a plain
  // equality, so it locks that key's rows only, not the whole index.
  //
  // Serialize every v2 admission with the database trigger used by a
  // rolled-back v1 writer. The unique row deliberately shares the old
  // ledger/counter unicode_ci key semantics so old aliases reach the same
  // fence; the locking SELECT below separately enforces exact v2 caller
  // identity. All monetary state remains in the existing ledger and
  // counter. ON DUPLICATE KEY takes the row lock without ever changing a
  // legacy_unknown fence back to open.
  await tx.$executeRaw`
    INSERT INTO LLMSpendPeriodCompatibility
      (id, workspaceId, periodKey, state, createdAt, updatedAt)
    VALUES (${randomUUID()}, ${input.workspaceId}, ${input.periodKey}, 'open',
      CURRENT_TIMESTAMP(3), CURRENT_TIMESTAMP(3))
    ON DUPLICATE KEY UPDATE id = id`;
  // Use a locking/current read. Under MySQL REPEATABLE READ, a normal
  // Prisma findUnique can retain an earlier snapshot and miss the row
  // that a concurrent transaction just committed before our duplicate-
  // key insert resumed.
  //
  // Every locking statement below pairs its byte-exact comparison with a plain
  // equality on the unique key. Bytes that are equal are equal under the
  // column collation too, so the rows matched do not change; the plain
  // equality lets MySQL use the key (const or range access) instead of
  // scanning, and under REPEATABLE READ locking, a whole index.
  const [compatibility] = await tx.$queryRaw<Array<{
    workspaceId: string; periodKey: string; state: string;
  }>>`
    SELECT workspaceId, periodKey, state
    FROM LLMSpendPeriodCompatibility
    WHERE workspaceId = ${input.workspaceId} AND periodKey = ${input.periodKey}
      AND CAST(workspaceId AS BINARY) = CAST(${input.workspaceId} AS BINARY)
      AND CAST(periodKey AS BINARY) = CAST(${input.periodKey} AS BINARY)
    FOR UPDATE`;
  if (!compatibility || compatibility.workspaceId !== input.workspaceId ||
      compatibility.periodKey !== input.periodKey) {
    throw new Refusal("conflict");
  }
  if (compatibility.state === "legacy_unknown") {
    throw new Refusal("legacy_period_requires_reconciliation");
  }

  await tx.lLMSpendPeriodCounter.upsert({
    where: { workspaceId_periodKey: { workspaceId: input.workspaceId, periodKey: input.periodKey } },
    create: { id: randomUUID(), workspaceId: input.workspaceId, periodKey: input.periodKey,
      periodPolicyVersion: input.periodPolicyVersion, contractVersion: 2,
      // Fixed for the month once the row exists: a period never mixes micro-dollars and micro-yuan. A row an
      // older writer created takes the column default, USD, the only currency that writer admits.
      budgetCurrency: input.budgetCurrency,
      budgetConfigVersion: input.budgetConfigVersion, budgetMode: input.budgetMode,
      budgetLimitMicros: input.budgetLimitMicros, policyApprovalRef: input.policyApprovalRef,
      admissionState: "open" },
    update: {},
  });
  // The counter's exclusive lock, before any ledger write. A month keeps the currency it started in: refuse here,
  // before the ledger insert that the database backstop would otherwise reject with an error.
  const [period] = await tx.$queryRaw<Array<{ budgetCurrency: string }>>`
    SELECT budgetCurrency FROM LLMSpendPeriodCounter
    WHERE workspaceId = ${input.workspaceId} AND periodKey = ${input.periodKey}
    FOR UPDATE`;
  if (!period) throw new Refusal("conflict");
  if (period.budgetCurrency !== input.budgetCurrency) throw new Refusal("period_currency_conflict");

  await tx.lLMSpendLedgerEntry.create({ data: {
    id: randomUUID(), workspaceId: input.workspaceId, periodKey: input.periodKey,
    periodPolicyVersion: input.periodPolicyVersion, attemptRef: input.attemptRef,
    contractVersion: input.contractVersion, operationRef: input.operationRef, state: "reserved",
    reservedMicros: input.maximumChargeMicros, maximumChargeMicros: input.maximumChargeMicros,
    provider: input.provider, model: input.model, budgetCurrency: input.budgetCurrency,
    providerCurrency: input.providerCurrency, budgetConfigVersion: input.budgetConfigVersion,
    budgetMode: input.budgetMode, budgetLimitMicros: input.budgetLimitMicros,
    quoteRef: input.quoteRef, quoteHash: input.quoteHash, priceBookRef: input.priceBookRef,
    priceBookVersion: input.priceBookVersion, priceBookHash: input.priceBookHash,
    fxSnapshotRef: input.fxSnapshotRef, fxSnapshotHash: input.fxSnapshotHash,
    policyApprovalRef: input.policyApprovalRef, provenanceState: input.provenanceState,
    expiresAt: input.expiresAt,
  } });

  const changed = await tx.$executeRaw`
    UPDATE LLMSpendPeriodCounter
    SET reservedMicros = reservedMicros + ${input.maximumChargeMicros}, updatedAt = CURRENT_TIMESTAMP(3)
    WHERE workspaceId = ${input.workspaceId} AND periodKey = ${input.periodKey}
      AND CAST(workspaceId AS BINARY) = CAST(${input.workspaceId} AS BINARY)
      AND CAST(periodKey AS BINARY) = CAST(${input.periodKey} AS BINARY)
      AND contractVersion = 2 AND admissionState = 'open'
      AND CAST(budgetCurrency AS BINARY) = CAST(${input.budgetCurrency} AS BINARY)
      AND CAST(periodPolicyVersion AS BINARY) = CAST(${input.periodPolicyVersion} AS BINARY)
      AND budgetConfigVersion = ${input.budgetConfigVersion}
      AND CAST(budgetMode AS BINARY) = CAST(${input.budgetMode} AS BINARY)
      AND CAST(policyApprovalRef AS BINARY) = CAST(${input.policyApprovalRef} AS BINARY)
      AND ((budgetLimitMicros IS NULL AND ${input.budgetLimitMicros} IS NULL) OR
           budgetLimitMicros = ${input.budgetLimitMicros})
      AND CAST(reservedMicros AS DECIMAL(65,0)) + ${input.maximumChargeMicros} <= ${MAX_MICROS}
      AND (budgetMode = 'unlimited' OR
        CAST(reservedMicros AS DECIMAL(65,0)) + CAST(settledMicros AS DECIMAL(65,0)) +
        CAST(unknownBoundMicros AS DECIMAL(65,0)) + CAST(invariantBreachBoundMicros AS DECIMAL(65,0)) +
        ${input.maximumChargeMicros} <= budgetLimitMicros)`;
  if (changed === 1) return "reserved";
  const counter = await tx.lLMSpendPeriodCounter.findUniqueOrThrow({
    where: { workspaceId_periodKey: { workspaceId: input.workspaceId, periodKey: input.periodKey } },
  });
  if (counter.contractVersion !== 2 || counter.admissionState === "legacy_unknown") {
    throw new Refusal("legacy_period_requires_reconciliation");
  }
  if (counter.workspaceId !== input.workspaceId || counter.periodKey !== input.periodKey) {
    throw new Refusal("conflict");
  }
  if (counter.admissionState === "invariant_breach") throw new Refusal("spend_invariant_breach");
  // A currency switch takes effect from the next month; this month keeps the currency it started in.
  if (counter.budgetCurrency !== input.budgetCurrency) throw new Refusal("period_currency_conflict");
  if (counter.periodPolicyVersion !== input.periodPolicyVersion) throw new Refusal("period_policy_conflict");
  if (counter.budgetConfigVersion !== input.budgetConfigVersion) throw new Refusal("budget_config_conflict");
  if (counter.budgetMode !== input.budgetMode || counter.budgetLimitMicros !== input.budgetLimitMicros ||
      counter.policyApprovalRef !== input.policyApprovalRef) throw new Refusal("budget_config_conflict");
  throw new Refusal("budget_exhausted");
}

export function createPrismaSpendReservationStore(client: PrismaClient): SpendReservationStore {
  return {
    async reserve(input) {
      return retryConflicts(() => client.$transaction(async (tx) =>
        reserveSpendInTransaction(tx, input), TX_OPTIONS).catch((error: unknown) => {
          if (error instanceof Refusal) return error.reason;
          throw error;
        }));
    },
    async settle(input) {
      amount(input.settledMicros, "settled_micros");
      return transition(client, input.workspaceId, input.attemptRef, "settled", input.settledMicros);
    },
    async markUnknown(input) {
      return transition(client, input.workspaceId, input.attemptRef, "unknown");
    },
    async release(input) {
      return transition(client, input.workspaceId, input.attemptRef, "released");
    },
    async readTotals({ workspaceId, periodKey }) {
      const [row, compatibility] = await Promise.all([
        client.lLMSpendPeriodCounter.findUnique({
          where: { workspaceId_periodKey: { workspaceId, periodKey } },
        }),
        client.lLMSpendPeriodCompatibility.findUnique({
          where: { workspaceId_periodKey: { workspaceId, periodKey } },
        }),
      ]);
      const exactRow = row?.workspaceId === workspaceId && row.periodKey === periodKey ? row : null;
      const exactCompatibility = compatibility?.workspaceId === workspaceId && compatibility.periodKey === periodKey ?
        compatibility : null;
      const aliasedExistingPeriod = (row !== null && exactRow === null) ||
        (compatibility !== null && exactCompatibility === null);
      return {
        reservedMicros: exactRow?.reservedMicros ?? BigInt(0),
        settledMicros: exactRow?.settledMicros ?? BigInt(0),
        unknownBoundMicros: exactRow?.unknownBoundMicros ?? BigInt(0),
        unknownCalls: exactRow?.unknownCalls ?? 0,
        invariantBreachBoundMicros: exactRow?.invariantBreachBoundMicros ?? BigInt(0),
        invariantBreachCalls: exactRow?.invariantBreachCalls ?? 0,
        admissionState: aliasedExistingPeriod || exactCompatibility?.state === "legacy_unknown" ? "legacy_unknown" :
          exactRow?.admissionState === "legacy_unknown" || exactRow?.admissionState === "invariant_breach" ?
            exactRow.admissionState : "open",
      };
    },
    async listExpiredReservations({ now, limit }) {
      if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError("limit_invalid");
      return client.lLMSpendLedgerEntry.findMany({
        where: { state: "reserved", expiresAt: { lte: now } },
        orderBy: [{ expiresAt: "asc" }, { id: "asc" }], take: limit,
        select: { workspaceId: true, attemptRef: true },
      });
    },
  };
}

type TransitionResult<T extends "settled" | "unknown" | "released"> =
  T | (T extends "settled" ? "invariant_breach" : never) | "not_reserved";

async function transition<T extends "settled" | "unknown" | "released">(
  client: PrismaClient,
  workspaceId: string,
  attemptRef: string,
  requestedState: T,
  measured = BigInt(0),
): Promise<TransitionResult<T>> {
  return retryConflicts(() => client.$transaction((tx) =>
    transitionSpendInTransaction(tx, workspaceId, attemptRef, requestedState, measured), TX_OPTIONS));
}

/** Transition and period counter CAS under the caller's already-held transaction. */
export async function transitionSpendInTransaction<T extends "settled" | "unknown" | "released">(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  attemptRef: string,
  requestedState: T,
  measured = BigInt(0),
): Promise<TransitionResult<T>> {
  if (requestedState === "settled") amount(measured, "settled_micros");
  // Same lock order as reservation: the month's counter row before the ledger row. A plain read finds the month;
  // the counter is locked through its unique key (the unicode_ci key a v1 alias also reaches); then the ledger row.
  const located = await tx.lLMSpendLedgerEntry.findUnique({
    where: { workspaceId_attemptRef: { workspaceId, attemptRef } },
    select: { workspaceId: true, periodKey: true },
  });
  if (located) {
    await tx.$queryRaw`
      SELECT id FROM LLMSpendPeriodCounter
      WHERE workspaceId = ${located.workspaceId} AND periodKey = ${located.periodKey} FOR UPDATE`;
  }
  // The row is read by this locking (current) read itself. The plain read above opened this transaction's snapshot
  // before the locks, so a later plain read would not see a transition committed in between.
  const [row] = await tx.$queryRaw<Array<{
    id: string; workspaceId: string; periodKey: string; periodPolicyVersion: string; state: string;
    contractVersion: number | null; budgetCurrency: string | null; reservedMicros: bigint;
    maximumChargeMicros: bigint | null;
  }>>`
    SELECT id, workspaceId, periodKey, periodPolicyVersion, state, contractVersion, budgetCurrency, reservedMicros,
      maximumChargeMicros
    FROM LLMSpendLedgerEntry
    WHERE workspaceId = ${workspaceId} AND attemptRef = ${attemptRef}
      AND CAST(workspaceId AS BINARY) = CAST(${workspaceId} AS BINARY)
      AND CAST(attemptRef AS BINARY) = CAST(${attemptRef} AS BINARY) FOR UPDATE`;
  if (!row) return "not_reserved";
  // A row committed after the plain read, or moved to another month, was not covered by the counter lock above.
  if (!located || row.workspaceId !== located.workspaceId || row.periodKey !== located.periodKey) {
    throw new Error("spend_counter_transition_conflict");
  }
  if (row.state !== "reserved") return "not_reserved";
  const bound = row.maximumChargeMicros ?? row.reservedMicros;
  // Resolve the physical counter identity through its existing unicode_ci
  // unique key, then use the returned canonical bytes for the mutation. A
  // rolled-back v1 writer can persist an aliased period/workspace spelling in
  // its ledger row while advancing the pre-existing canonical counter. The
  // locked ledger remains the transition authority; this lookup only locates
  // the aggregate row that old code actually charged.
  const counter = await tx.lLMSpendPeriodCounter.findUnique({
    where: { workspaceId_periodKey: { workspaceId: row.workspaceId, periodKey: row.periodKey } },
  });
  if (!counter) throw new Error("spend_counter_transition_conflict");
  if (row.contractVersion === 2 && (counter.workspaceId !== row.workspaceId ||
      counter.periodKey !== row.periodKey || counter.periodPolicyVersion !== row.periodPolicyVersion)) {
    throw new Error("spend_counter_transition_conflict");
  }
  // Micros move only between a row and a counter of the same currency. A v1 row has no currency and was charged
  // in USD, so it moves micros only on a USD counter.
  if ((row.contractVersion === 2 ? row.budgetCurrency : "USD") !== counter.budgetCurrency) {
    throw new Error("spend_counter_currency_conflict");
  }

  if (requestedState === "settled" && row.contractVersion !== 2) {
    throw new Error("legacy_spend_attempt_requires_reconciliation");
  }
  const isBreach = requestedState === "settled" && measured > bound;
  let changed: number;
  if (isBreach) {
    changed = await tx.$executeRaw`
      UPDATE LLMSpendPeriodCounter
      SET reservedMicros = reservedMicros - ${bound},
          invariantBreachBoundMicros = invariantBreachBoundMicros + ${bound},
          invariantBreachCalls = invariantBreachCalls + 1,
          admissionState = 'invariant_breach', updatedAt = CURRENT_TIMESTAMP(3)
      WHERE workspaceId = ${counter.workspaceId} AND periodKey = ${counter.periodKey}
        AND CAST(workspaceId AS BINARY) = CAST(${counter.workspaceId} AS BINARY)
        AND CAST(periodKey AS BINARY) = CAST(${counter.periodKey} AS BINARY)
        AND CAST(periodPolicyVersion AS BINARY) = CAST(${counter.periodPolicyVersion} AS BINARY)
        AND reservedMicros >= ${bound}
        AND CAST(invariantBreachBoundMicros AS DECIMAL(65,0)) + ${bound} <= ${MAX_MICROS}
        AND invariantBreachCalls < 2147483647`;
  } else if (requestedState === "settled") {
    changed = await tx.$executeRaw`
      UPDATE LLMSpendPeriodCounter
      SET reservedMicros = reservedMicros - ${bound}, settledMicros = settledMicros + ${measured},
          updatedAt = CURRENT_TIMESTAMP(3)
      WHERE workspaceId = ${counter.workspaceId} AND periodKey = ${counter.periodKey}
        AND CAST(workspaceId AS BINARY) = CAST(${counter.workspaceId} AS BINARY)
        AND CAST(periodKey AS BINARY) = CAST(${counter.periodKey} AS BINARY)
        AND CAST(periodPolicyVersion AS BINARY) = CAST(${counter.periodPolicyVersion} AS BINARY)
        AND reservedMicros >= ${bound}
        AND CAST(settledMicros AS DECIMAL(65,0)) + ${measured} <= ${MAX_MICROS}`;
  } else if (requestedState === "unknown") {
    changed = await tx.$executeRaw`
      UPDATE LLMSpendPeriodCounter
      SET reservedMicros = reservedMicros - ${bound}, unknownBoundMicros = unknownBoundMicros + ${bound},
          unknownCalls = unknownCalls + 1, updatedAt = CURRENT_TIMESTAMP(3)
      WHERE workspaceId = ${counter.workspaceId} AND periodKey = ${counter.periodKey}
        AND CAST(workspaceId AS BINARY) = CAST(${counter.workspaceId} AS BINARY)
        AND CAST(periodKey AS BINARY) = CAST(${counter.periodKey} AS BINARY)
        AND CAST(periodPolicyVersion AS BINARY) = CAST(${counter.periodPolicyVersion} AS BINARY)
        AND reservedMicros >= ${bound}
        AND CAST(unknownBoundMicros AS DECIMAL(65,0)) + ${bound} <= ${MAX_MICROS}
        AND unknownCalls < 2147483647`;
  } else {
    changed = await tx.$executeRaw`
      UPDATE LLMSpendPeriodCounter
      SET reservedMicros = reservedMicros - ${bound}, updatedAt = CURRENT_TIMESTAMP(3)
      WHERE workspaceId = ${counter.workspaceId} AND periodKey = ${counter.periodKey}
        AND CAST(workspaceId AS BINARY) = CAST(${counter.workspaceId} AS BINARY)
        AND CAST(periodKey AS BINARY) = CAST(${counter.periodKey} AS BINARY)
        AND CAST(periodPolicyVersion AS BINARY) = CAST(${counter.periodPolicyVersion} AS BINARY)
        AND reservedMicros >= ${bound}`;
  }
  if (changed !== 1) throw new Error("spend_counter_transition_conflict");

  const state = isBreach ? "invariant_breach" : requestedState;
  await tx.lLMSpendLedgerEntry.update({
    where: { id: row.id },
    data: {
      state,
      usageState: state === "settled" || state === "invariant_breach" ? "known" :
        state === "unknown" ? "unknown" : "not_consumed",
      ...(state === "settled" ? { settledMicros: measured, observedActualMicros: measured, settledAt: new Date() } : {}),
      ...(state === "invariant_breach" ? { observedActualMicros: measured,
        invariantBreachReason: "actual_exceeds_maximum", settledAt: new Date() } : {}),
    },
  });
  return state as TransitionResult<T>;
}
