import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import * as evolution from "@/lib/evolution/pattern-detection.service";
import { refreshBlockerReceiptEvolution } from "@/lib/memory/blocker-receipt-evolution";
import { createBusinessWorkspace } from "./business-action.mysql-test-fixtures";

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;

(databaseUrl ? describe.sequential : describe.skip)("independent blocker evolution claim against MySQL", () => {
  afterAll(async () => { await db.$disconnect(); });

  it("only claims a committed receipt once and keeps partial or interrupted results pending", async () => {
    if (!databaseUrl || databaseUrl !== process.env.DATABASE_URL || !["localhost", "127.0.0.1"].includes(new URL(databaseUrl).hostname)) {
      throw new Error("Use an isolated MySQL fixture.");
    }
    const workspaceId = await createBusinessWorkspace("evolution-" + randomUUID(), []);
    const fake = "fixture";
    const receipt = await db.blockerStatusWriteReceipt.create({ data: {
      workspaceId, actorUserId: fake, connectionId: fake, operationDigest: "a".repeat(64),
      payloadDigest: "b".repeat(64), blockerId: fake, status: "RESOLVED", revision: "c".repeat(64),
    } });
    const refresh = vi.spyOn(evolution, "refreshEvolutionState").mockImplementation(async () => {
      await db.eventLog.create({ data: { workspaceId, eventName: "fixture_partial_evolution", eventCategory: "fixture" } });
      throw new Error("Fixture interrupted after one derived write");
    });
    try {
      expect(await Promise.all([refreshBlockerReceiptEvolution(receipt.id), refreshBlockerReceiptEvolution(receipt.id)]))
        .toEqual(["pending_verification", "pending_verification"]);
      expect(await refreshBlockerReceiptEvolution(receipt.id)).toBe("pending_verification");
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(await db.eventLog.count({ where: { workspaceId, eventName: "fixture_partial_evolution" } })).toBe(1);
      const stored = await db.blockerStatusWriteReceipt.findUniqueOrThrow({ where: { id: receipt.id } });
      expect(stored.evolutionStartedAt).toBeInstanceOf(Date);
      expect(stored.evolutionRefreshedAt).toBeNull();
    } finally {
      refresh.mockRestore();
    }
  });
  it("requires a persisted completion when the final update affects no row", async () => {
    const workspaceId = await createBusinessWorkspace("evolution-final-" + randomUUID(), []);
    const fake = "fixture";
    const first = await db.blockerStatusWriteReceipt.create({ data: {
      workspaceId, actorUserId: fake, connectionId: fake, operationDigest: "a".repeat(64),
      payloadDigest: "b".repeat(64), blockerId: fake, status: "OPEN", revision: "c".repeat(64),
    } });
    const second = await db.blockerStatusWriteReceipt.create({ data: {
      workspaceId, actorUserId: fake, connectionId: fake, operationDigest: "d".repeat(64),
      payloadDigest: "e".repeat(64), blockerId: fake, status: "OPEN", revision: "f".repeat(64),
    } });
    const refresh = vi.spyOn(evolution, "refreshEvolutionState")
      .mockImplementationOnce(async () => {
        await db.blockerStatusWriteReceipt.delete({ where: { id: first.id } });
        return [];
      }).mockImplementationOnce(async () => {
        await db.blockerStatusWriteReceipt.update({
          where: { id: second.id }, data: { evolutionRefreshedAt: new Date() },
        });
        return [];
      });
    try {
      expect(await refreshBlockerReceiptEvolution(first.id)).toBe("pending_verification");
      expect(await refreshBlockerReceiptEvolution(second.id)).toBe("complete");
    } finally {
      refresh.mockRestore();
    }
  });
});
