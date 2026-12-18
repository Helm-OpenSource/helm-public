import { describe, expect, it } from "vitest";

import type { Prisma } from "@prisma/client";

import {
  reserveSpendInTransaction,
  SPEND_BUDGET_CURRENCY_UNSUPPORTED,
  transitionSpendInTransaction,
} from "./spend-reservation-prisma-store";
import type { ReserveSpendRecord } from "./spend-reservation";

const HASH = `sha256:${"a".repeat(64)}`;
const usd: ReserveSpendRecord = {
  workspaceId: "synthetic-workspace", periodKey: "2027-01", periodPolicyVersion: "shanghai-month.v1",
  attemptRef: "attempt:synthetic", contractVersion: 2, operationRef: "operation:synthetic",
  quoteRef: "quote:synthetic", quoteHash: HASH, maximumChargeMicros: BigInt(400),
  budgetCurrency: "USD", providerCurrency: "USD", budgetConfigVersion: 1,
  priceBookRef: "price-book:synthetic", priceBookVersion: "v1", priceBookHash: HASH,
  fxSnapshotRef: null, fxSnapshotHash: null, policyApprovalRef: "approval:synthetic",
  provenanceState: "complete", budgetMode: "limited", budgetLimitMicros: BigInt(1_000),
  provider: "synthetic", model: "synthetic-model", expiresAt: new Date("2027-01-01T00:00:00Z"),
};

/** A transaction client that records every call (a raw query by the table it reads); `answers` supplies the result
 * of the named ones. */
function recordingTx(answers: Record<string, unknown>) {
  const calls: string[] = [];
  const handler = (path: string): unknown => new Proxy(() => undefined, {
    get: (_target, key) => handler(path ? `${path}.${String(key)}` : String(key)),
    apply: (_target, _this, args: unknown[]) => {
      const sql = path === "$queryRaw" ? (args[0] as readonly string[]).join("?") : "";
      calls.push(sql ? `${path} ${/FROM\s+(\w+)/u.exec(sql)?.[1] ?? "?"}` : path);
      if (!(path in answers)) throw new Error(`unexpected call ${path}`);
      return Promise.resolve(answers[path]);
    },
  });
  return { tx: handler("") as Prisma.TransactionClient, calls };
}

const ledgerRow = (budgetCurrency: string | null) => ({
  ...usd, id: "row", state: "reserved", reservedMicros: BigInt(400), budgetCurrency,
  providerCurrency: budgetCurrency, contractVersion: budgetCurrency === null ? 1 : 2,
});
const counterRow = (budgetCurrency: string) => ({
  workspaceId: usd.workspaceId, periodKey: usd.periodKey, periodPolicyVersion: usd.periodPolicyVersion,
  budgetCurrency, reservedMicros: BigInt(400), settledMicros: BigInt(0), unknownBoundMicros: BigInt(0), unknownCalls: 0,
});

describe("Prisma spend store currency refusal", () => {
  it("refuses a reservation in neither USD nor CNY with the spend_ error code before touching the transaction", async () => {
    const { tx, calls } = recordingTx({});
    const eur = { ...usd, budgetCurrency: "EUR" } as unknown as ReserveSpendRecord;
    const refusal = await reserveSpendInTransaction(tx, eur).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(Error);
    expect(refusal).not.toBeInstanceOf(RangeError);
    expect((refusal as Error).message).toBe(SPEND_BUDGET_CURRENCY_UNSUPPORTED);
    expect(calls).toEqual([]);
  });

  it("locks the fence, then the counter, and refuses another currency in the month before writing a ledger row", async () => {
    const { tx, calls } = recordingTx({
      "lLMSpendLedgerEntry.findUnique": null,
      "$executeRaw": 1,
      "$queryRaw": [{ workspaceId: usd.workspaceId, periodKey: usd.periodKey, state: "open", budgetCurrency: "USD" }],
      "lLMSpendPeriodCounter.upsert": counterRow("USD"),
    });
    const cny = { ...usd, budgetCurrency: "CNY", providerCurrency: "CNY" } as unknown as ReserveSpendRecord;
    const refusal = await reserveSpendInTransaction(tx, cny).catch((error: unknown) => error);
    expect((refusal as Error).message).toBe("period_currency_conflict");
    expect(calls).toEqual(["lLMSpendLedgerEntry.findUnique", "$executeRaw", "$queryRaw LLMSpendPeriodCompatibility",
      "lLMSpendPeriodCounter.upsert", "$queryRaw LLMSpendPeriodCounter"]);
  });

  it.each([
    ["a CNY ledger row against a USD counter", ledgerRow("CNY"), counterRow("USD")],
    ["a USD ledger row against a CNY counter", ledgerRow("USD"), counterRow("CNY")],
    ["a v1 row against a CNY counter", ledgerRow(null), counterRow("CNY")],
  ] as const)("refuses settle, unknown and release of %s, after locking the counter before the row and before any write",
    async (_name, row, counter) => {
      for (const state of ["settled", "unknown", "released"] as const) {
        const { tx, calls } = recordingTx({
          "lLMSpendLedgerEntry.findUnique": { workspaceId: row.workspaceId, periodKey: row.periodKey },
          // Both locking reads get this answer; the ledger one reads the row itself.
          "$queryRaw": [row],
          "lLMSpendPeriodCounter.findUnique": counter,
        });
        const refusal = await transitionSpendInTransaction(tx, usd.workspaceId, usd.attemptRef, state, BigInt(100))
          .catch((error: unknown) => error);
        expect(refusal).toBeInstanceOf(Error);
        expect((refusal as Error).message).toBe("spend_counter_currency_conflict");
        // The plain read finds the month, the counter is locked, then the ledger row is locked and read; nothing is
        // written.
        expect(calls).toEqual(["lLMSpendLedgerEntry.findUnique", "$queryRaw LLMSpendPeriodCounter", "$queryRaw LLMSpendLedgerEntry",
          "lLMSpendPeriodCounter.findUnique"]);
      }
    });
});
