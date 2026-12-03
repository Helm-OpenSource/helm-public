import { createHash, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { getSessionId } from "./session";

const trace = vi.hoisted(() => ({ count: 0, key: "" }));
vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  const client = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
  client.$on("query", () => { trace.count++; });
  return { db: client };
});
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => name === "helm-auth-session" ? { value: trace.key } : undefined,
  }),
}));

const required = process.env.PASSWORD_MANAGEMENT_MYSQL_REQUIRED === "1";
it.runIf(required)("keeps the session read within its SQL budget and observes permission changes", async () => {
  const url = new URL(process.env.DATABASE_URL!);
  if (process.env.DATABASE_URL !== process.env.PASSWORD_MANAGEMENT_DATABASE_URL ||
      !["127.0.0.1", "localhost"].includes(url.hostname) ||
      !["/password_test", "/helm_password_ci"].includes(url.pathname)) {
    throw new Error("Disposable session test database required");
  }

  const id = randomUUID(), userId = randomUUID(), workspaceId = randomUUID();
  trace.key = randomUUID();
  try {
    await db.workspace.create({ data: { id: workspaceId, name: "Synthetic", slug: workspaceId } });
    await db.user.create({ data: { id: userId, email: userId + "@example.test", name: "Synthetic" } });
    const member = await db.membership.create({ data: { workspaceId, userId, role: "MEMBER", status: "ACTIVE" } });
    await db.authSession.create({ data: {
      id, userId, activeWorkspaceId: workspaceId, providerType: "PASSWORD",
      sessionKeyHash: createHash("sha256").update(trace.key).digest("hex"),
      expiresAt: new Date(Date.now() + 300000),
    } });

    trace.count = 0;
    await expect(getSessionId()).resolves.toBe(id);
    // Baseline reads session, user, memberships and workspaces. Allow future consolidation.
    expect(trace.count).toBeGreaterThan(0);
    expect(trace.count).toBeLessThanOrEqual(4);
    await db.membership.update({ where: { id: member.id }, data: { accessScope: "unknown-surface" } });
    await expect(getSessionId()).resolves.toBeNull();
    await db.membership.update({ where: { id: member.id }, data: { accessScope: null } });
    await expect(getSessionId()).resolves.toBe(id);
    await db.authSession.update({ where: { id }, data: { expiresAt: new Date(0) } });
    await expect(getSessionId()).resolves.toBeNull();
    await db.authSession.update({ where: { id }, data: { expiresAt: new Date(Date.now() + 300000), revokedAt: new Date() } });
    await expect(getSessionId()).resolves.toBeNull();
  } finally {
    try {
      await db.authSession.deleteMany({ where: { id } });
      await db.membership.deleteMany({ where: { workspaceId, userId } });
      await db.user.deleteMany({ where: { id: userId } });
      await db.workspace.deleteMany({ where: { id: workspaceId } });
    } finally {
      await db.$disconnect();
    }
  }
});
