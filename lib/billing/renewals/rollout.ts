import "server-only";
import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { z } from "zod";

// Deployment inventory is authoritative. Never discover the expected set from the instances
// that happened to respond: an old process cannot report this protocol.
const roles = ["quote", "reserve", "balance", "platform"] as const;
const member = z.string().regex(/^(quote|reserve|balance|platform)\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/);
const members = z.array(member).max(4096).refine(ids => new Set(ids).size === ids.length);
export const inventory = members.refine(ids => roles.every(role => ids.some(id => id.startsWith(role + "/"))));
const record = z.strictObject({ generation: z.uuid(), inventory, confirmed: members });
const complete = (row: z.infer<typeof record>) => {
  const seen = new Set(row.confirmed);
  return seen.size === row.inventory.length && row.inventory.every(id => seen.has(id));
};

// The approval transaction holds this lock through the successor, decision and audit writes.
// Retiring the inventory fences any previously issued preflight, even with the same reader names.
export async function readyGeneration(tx: Prisma.TransactionClient) {
  const [row] = await tx.$queryRaw<unknown[]>`SELECT generation, inventory, confirmed
    FROM BillingRenewalRollout WHERE id = 1 FOR SHARE`;
  const result = record.safeParse(row);
  return result.success && complete(result.data) ? result.data.generation : null;
}

// Deployment principal only. The platform principal needs SELECT, never DML, on this table.
const command = z.union([
  z.tuple([z.literal("begin"), inventory]),
  z.tuple([z.literal("confirm"), z.uuid(), member]),
  z.tuple([z.literal("close"), z.uuid()]),
  z.tuple([z.literal("status")]),
]);

export async function manageRollout(db: PrismaClient, input: unknown) {
  const args = command.parse(input);
  return db.$transaction(async tx => {
    if (args[0] === "begin") {
      const generation = randomUUID();
      await tx.billingRenewalRollout.create({ data: { id: 1, generation, inventory: args[1], confirmed: [] } });
      return { generation, ready: false, missing: args[1] };
    }
    const [raw] = await tx.$queryRaw<unknown[]>`SELECT generation, inventory, confirmed
      FROM BillingRenewalRollout WHERE id = 1 FOR UPDATE`;
    if (!raw && args[0] === "status") return { ready: false, generation: null };
    const row = record.parse(raw);
    if (args[0] !== "status" && args[1] !== row.generation) throw new Error("rollout_changed");
    if (args[0] === "close") {
      await tx.billingRenewalRollout.delete({ where: { id: 1 } });
      return { ready: false, generation: null };
    }
    if (args[0] === "confirm") {
      if (!row.inventory.includes(args[2])) throw new Error("reader_not_registered");
      if (!row.confirmed.includes(args[2])) {
        row.confirmed.push(args[2]);
        await tx.billingRenewalRollout.update({ where: { id: 1 }, data: { confirmed: row.confirmed } });
      }
    }
    return { generation: row.generation, ready: complete(row), missing: row.inventory.filter(id => !row.confirmed.includes(id)) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}
