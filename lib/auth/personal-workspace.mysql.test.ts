import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { expect, it } from "vitest";
import { provisionPersonalWorkspace } from "./personal-workspace";

const url = process.env.PERSONAL_WORKSPACE_TEST_URL;
it.skipIf(!url)("serializes personal creation, preserves organization membership and rolls back a failed binding", async () => {
  const target = new URL(url!);
  if (target.hostname !== "127.0.0.1" || target.pathname !== "/helm_personal_test") throw Error("Isolated fixture required");
  const db = new PrismaClient({ datasourceUrl: url });
  const id = randomUUID();
  const workspaceIds: string[] = [];
  const open = (bound = true, evidence: string | null = "declaration:1") => db.$transaction(tx =>
    provisionPersonalWorkspace(tx, id, { verifyDeclaration: async () => evidence, bind: async () => bound }));
  try {
    await db.user.create({ data: { id, name: "Test", email: id + "@example.invalid", phone: id } });
    for (let i = 0; i < 2; i++) {
      const org = await db.workspace.create({ data: { name: "Org", slug: randomUUID(),
        memberships: { create: { userId: id, role: "OPERATOR" } } } });
      workspaceIds.push(org.id);
    }
    await expect(open()).rejects.toThrow("unavailable");
    await db.user.update({ where: { id }, data: { phoneVerifiedAt: new Date() } });
    await expect(open(true, null)).rejects.toThrow("unavailable");
    await expect(open(false)).rejects.toThrow("unavailable");
    expect(await db.workspace.count({ where: { personalOwnerUserId: id } })).toBe(0);
    const results = await Promise.all(Array.from({ length: 8 }, () => open()));
    for (const scope of results) expect(scope).toEqual(results[0]);
    const { workspaceId } = results[0];
    workspaceIds.push(workspaceId);
    expect(await db.membership.count({ where: { userId: id, role: "OPERATOR" } })).toBe(2);
    expect(await db.membership.count({ where: { workspaceId } })).toBe(1);
    expect(await db.auditLog.count({ where: { workspaceId, actionType: "PERSONAL_WORKSPACE_CREATED" } })).toBe(1);
    await db.workspace.update({ where: { id: workspaceId }, data: { status: "SUSPENDED" } });
    await expect(open()).rejects.toThrow("unavailable");
  } finally {
    await db.auditLog.deleteMany({ where: { userId: id } });
    await db.membership.deleteMany({ where: { userId: id } });
    await db.workspace.deleteMany({ where: { OR: [{ id: { in: workspaceIds } }, { personalOwnerUserId: id }] } });
    await db.user.deleteMany({ where: { id } });
    await db.$disconnect();
  }
}, 30000);
