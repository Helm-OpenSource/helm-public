import { type PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { readBillingReconciliation } from "./index";

const actor = { userId: "member-1", workspaceId: "workspace-1" };
const query = { workspaceId: actor.workspaceId, fromDay: "2024-02-29", toDay: "2024-03-30" };

describe("read-only billing reconciliation", () => {
  it("rejects bad periods, filters, identity overrides and pagination before opening a transaction", async () => {
    const transaction = vi.fn();
    const client = { $transaction: transaction } as unknown as PrismaClient;
    for (const overrides of [
      { fromDay: "2023-02-29", toDay: "2023-03-01" }, { fromDay: "2024-02-30" }, { fromDay: "2024-2-29" },
      { toDay: "2024-03-30T00:00:00Z" }, { fromDay: "2024-03-31" }, { toDay: "2024-03-31" }, { fromDay: undefined },
      { operationRef: "" }, { operationRef: "bad\n" }, { operationRef: "a".repeat(192) }, { operationRef: null },
      { cursor: "" }, { cursor: "arbitrary" }, { cursor: null }, { limit: 0 }, { limit: 101 }, { limit: 1.5 },
      { limit: "10" }, { limit: null }, { limit: NaN }, { userId: actor.userId }, { role: "OWNER" }, { payerAccountId: "payer" },
      { grantId: "grant" }, { expectedOwnership: { payerAccountId: "payer", grantId: "grant" } },
      { resolveExpectedOwnership: () => null },
    ]) {
      // @ts-expect-error Exercise malformed wire values that a typed caller could not supply.
      expect(await readBillingReconciliation(client, actor, { ...query, ...overrides })).toEqual({ ok: false, code: "request_invalid" });
    }
    for (const identity of [null, { ...actor, userId: "" }, { ...actor, workspaceId: "other" }, { ...actor, grantId: "grant" }]) {
      // @ts-expect-error The host may have no authenticated identity at runtime.
      expect(await readBillingReconciliation(client, identity, query)).toEqual({ ok: false, code: "reconciliation_forbidden" });
    }
    // @ts-expect-error Serialized ownership guesses cannot be used as a trusted resolver.
    expect(await readBillingReconciliation(client, actor, query, { payerAccountId: "payer", grantId: "grant" }))
      .toEqual({ ok: false, code: "request_invalid" });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("separates timeouts from other failures, never returning error text, data or an empty success", async () => {
    const transaction = vi.fn();
    const client = { $transaction: transaction } as unknown as PrismaClient;
    for (const error of [{ code: "P1008" }, { code: "P2024" }, { code: "P2010", meta: { code: 3024 } },
      { code: "P2028", message: "Transaction already closed: transaction has expired" }, { name: "TimeoutError" }]) {
      transaction.mockRejectedValueOnce(error);
      expect(await readBillingReconciliation(client, actor, { ...query, limit: 100 })).toEqual({ ok: false, code: "query_timeout" });
    }
    for (const error of [new Error("private database detail"), { code: "P1001" }, { code: "P2010" }, { code: "P2028" }]) {
      transaction.mockRejectedValueOnce(error);
      expect(await readBillingReconciliation(client, actor, query)).toEqual({ ok: false, code: "query_failed" });
    }
    expect(transaction).toHaveBeenCalledTimes(9);
  });
});
