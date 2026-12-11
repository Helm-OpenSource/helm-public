import { createHash, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { completeFirstLoginIdentityCompletionAction } from "@/features/auth/actions";
import { db } from "@/lib/db";
import { verifyPassword } from "./formal-auth";
import { getCurrentUser, getCurrentWorkspaceSession, getSessionId, userHasPassword } from "./session";

const trace = vi.hoisted(() => ({ count: 0, key: "", queries: [] as string[], identitySetupPending: false }));
vi.mock("@/lib/db", async () => {
  const { PrismaClient } = await import("@prisma/client");
  const client = new PrismaClient({ log: [{ emit: "event", level: "query" }] });
  client.$on("query", (event) => { trace.count++; trace.queries.push(event.query); });
  return { db: client };
});
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => name === "helm-auth-session" ? { value: trace.key }
      : name === "helm-first-login-identity-setup" && trace.identitySetupPending ? { value: "1" } : undefined,
    delete: (name: string) => { if (name === "helm-first-login-identity-setup") trace.identitySetupPending = false; },
  }),
}));

// True when a SELECT's own column list (before its FROM) names the stored
// credential; a WHERE-only test such as userHasPassword's count does not match.
function selectsStoredCredential(sql: string) {
  return /SELECT\s(?:(?!\bFROM\b)[\s\S])*passwordHash/iu.test(sql);
}

const required = process.env.PASSWORD_MANAGEMENT_MYSQL_REQUIRED === "1";
function assertDisposableDatabase() {
  const url = new URL(process.env.DATABASE_URL!);
  if (process.env.DATABASE_URL !== process.env.PASSWORD_MANAGEMENT_DATABASE_URL ||
      !["127.0.0.1", "localhost"].includes(url.hostname) ||
      !["/password_test", "/helm_password_ci"].includes(url.pathname)) {
    throw new Error("Disposable session test database required");
  }
}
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

it.runIf(required)("hands callers the signed-in user without the stored credential", async () => {
  assertDisposableDatabase();
  const id = randomUUID(), userId = randomUUID(), workspaceId = randomUUID();
  const storedCredential = `synthetic-credential-${randomUUID()}`;
  trace.key = randomUUID();
  try {
    await db.workspace.create({ data: { id: workspaceId, name: "Synthetic", slug: workspaceId } });
    await db.user.create({ data: { id: userId, email: userId + "@example.test", name: "Synthetic", passwordHash: storedCredential } });
    await db.membership.create({ data: { workspaceId, userId, role: "MEMBER", status: "ACTIVE" } });
    await db.authSession.create({ data: {
      id, userId, activeWorkspaceId: workspaceId, providerType: "PASSWORD",
      sessionKeyHash: createHash("sha256").update(trace.key).digest("hex"),
      expiresAt: new Date(Date.now() + 300000),
    } });

    const user = await getCurrentUser();
    expect(user?.id).toBe(userId);
    expect.soft(user && "passwordHash" in user).toBe(false);
    expect.soft(JSON.stringify(user)).not.toContain(storedCredential);
    const session = await getCurrentWorkspaceSession();
    expect(session.user.id).toBe(userId);
    expect.soft("passwordHash" in session.user).toBe(false);
    expect.soft(JSON.stringify(session)).not.toContain(storedCredential);
    await expect(userHasPassword(userId)).resolves.toBe(true);
    await db.user.update({ where: { id: userId }, data: { passwordHash: null } });
    await expect(userHasPassword(userId)).resolves.toBe(false);
  } finally {
    try {
      await db.auditLog.deleteMany({ where: { workspaceId } });
      await db.authSession.deleteMany({ where: { id } });
      await db.membership.deleteMany({ where: { workspaceId, userId } });
      await db.user.deleteMany({ where: { id: userId } });
      await db.workspace.deleteMany({ where: { id: workspaceId } });
    } finally {
      await db.$disconnect();
    }
  }
});

it.runIf(required)("completes first-login identity setup without reading the stored credential", async () => {
  assertDisposableDatabase();
  const id = randomUUID(), userId = randomUUID(), workspaceId = randomUUID();
  const storedCredential = `synthetic-credential-${randomUUID()}`;
  const email = `${userId}@example.test`, phone = "+8613800000000";
  trace.key = randomUUID();
  try {
    await db.workspace.create({ data: { id: workspaceId, name: "Synthetic", slug: workspaceId } });
    await db.user.create({ data: { id: userId, email, phone, name: "Synthetic", passwordHash: storedCredential } });
    await db.membership.create({ data: { workspaceId, userId, role: "MEMBER", status: "ACTIVE" } });
    await db.authSession.create({ data: {
      id, userId, activeWorkspaceId: workspaceId, providerType: "PASSWORD",
      sessionKeyHash: createHash("sha256").update(trace.key).digest("hex"),
      expiresAt: new Date(Date.now() + 300000),
    } });

    // Identity already complete and a password on file: nothing left to set.
    trace.identitySetupPending = true;
    trace.queries = [];
    const complete = await completeFirstLoginIdentityCompletionAction({ email, phone, locale: "en-US" });
    expect(complete.ok).toBe(true);
    expect(trace.identitySetupPending).toBe(false);
    expect(trace.queries.length).toBeGreaterThan(0);
    expect(trace.queries.filter(selectsStoredCredential)).toEqual([]);

    // No password on file: the member must still set one before continuing.
    await db.user.update({ where: { id: userId }, data: { passwordHash: null } });
    trace.identitySetupPending = true;
    trace.queries = [];
    const missing = await completeFirstLoginIdentityCompletionAction({ email, phone, locale: "en-US" });
    expect(missing).toEqual({ ok: false, error: "Please set and confirm a valid password." });
    expect(trace.queries.filter(selectsStoredCredential)).toEqual([]);
    const chosen = "SyntheticPassw0rd";
    const set = await completeFirstLoginIdentityCompletionAction({ email, phone, password: chosen, confirmPassword: chosen, locale: "en-US" });
    expect(set.ok).toBe(true);
    const saved = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { passwordHash: true } });
    expect(verifyPassword(chosen, saved.passwordHash!)).toBe(true);
  } finally {
    trace.identitySetupPending = false;
    try {
      await db.auditLog.deleteMany({ where: { workspaceId } });
      await db.authSession.deleteMany({ where: { id } });
      await db.membership.deleteMany({ where: { workspaceId, userId } });
      await db.user.deleteMany({ where: { id: userId } });
      await db.workspace.deleteMany({ where: { id: workspaceId } });
    } finally {
      await db.$disconnect();
    }
  }
});
