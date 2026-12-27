import type { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { readSettlementMovement } from "./movement";

const actor = { userId: "member", workspaceId: "workspace", grantId: "approval" };
const query = { workspaceId: "workspace", operationRef: "doc:1" };
describe("settlement movement boundary", () => {
  it("requires trusted identity and an exact original reference, never accepts authority in query fields", async () => {
    const transaction = vi.fn();
    const client = { $transaction: transaction } as unknown as PrismaClient;
    for (const extra of [{ operationRef: "" }, { operationRef: "doc:1 " }, { payerAccountId: "payer" },
      { grantId: "approval" }, { userId: "member" }, { fromDay: "2026-12-01" }, { cursor: "id" }]) {
      expect(await readSettlementMovement(client, actor, { ...query, ...extra })).toEqual({ ok: false, code: "request_invalid" });
    }
    for (const bad of [{ ...actor, grantId: "" }, { ...actor, workspaceId: "other" }, { ...actor, role: "OWNER" }]) {
      expect(await readSettlementMovement(client, bad, query)).toEqual({ ok: false, code: "movement_forbidden" });
    }
    expect(transaction).not.toHaveBeenCalled();
  });
  it("withholds database errors and never treats a failed read as evidence of absence", async () => {
    const client = { $transaction: vi.fn().mockRejectedValue(new Error("private detail")) } as unknown as PrismaClient;
    expect(await readSettlementMovement(client, actor, query)).toEqual({ ok: false, code: "query_failed" });
  });
});
