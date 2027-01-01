import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
const request = vi.hoisted(() => ({ values: new Map<string, string>(), headers: vi.fn(async () => new Headers()) }));
vi.mock("next/headers", () => ({
  headers: request.headers,
  cookies: async () => ({ get: (name: string) => request.values.has(name) ? { value: request.values.get(name)! } : undefined,
    set: (name: string, value: string) => { request.values.set(name, value); }, delete: (name: string) => request.values.delete(name) }),
}));
import { db } from "@/lib/db";
import { createSession, rotateCurrentAuthSession } from "./session";
import { isWorkspacePagePathname, shouldRedirectMissingWorkspaceSession } from "./workspace-route-guard";
import * as audit from "@/lib/audit";
import { hashPassword, verifyPassword } from "./formal-auth";
import * as credentials from "./formal-auth";
import { registerManagedReset, resolveReset } from "./managed-reset";
import { changeMemberPassword } from "./password-management";
import { hashLoginIdentifier } from "./login-rate-limit";
import { mintSeatDeviceToken } from "@/lib/seat-device/contract";
import { classifySeatDeviceAccessToken } from "@/lib/seat-device/store-tokens";
import { registerSeatDeviceRevocationObserver, type SeatDeviceRevocationNotice } from "@/lib/seat-device/revocation-observer";
import { devicePasswordProofMatches, verifyDeviceConfirmationPassword } from "@/lib/seat-device/store-authorize";
import { isAuthSessionPasswordFresh } from "./session-password-freshness";

const enabled = process.env.PASSWORD_MANAGEMENT_MYSQL_REQUIRED === "1";
if (enabled && !process.env.PASSWORD_MANAGEMENT_DATABASE_URL) throw new Error("Password management requires an isolated MySQL URL");
if (enabled) {
  const url = new URL(process.env.PASSWORD_MANAGEMENT_DATABASE_URL!);
  if (process.env.DATABASE_URL !== url.href && process.env.DATABASE_URL !== process.env.PASSWORD_MANAGEMENT_DATABASE_URL) throw new Error("Integration database mismatch");
  if (!["127.0.0.1", "localhost"].includes(url.hostname) || !["/password_test", "/helm_password_ci"].includes(url.pathname)) throw new Error("Disposable loopback database required");
}
const run = enabled ? describe.sequential : describe.skip;
it("protects the account security page before any workspace page data is read", () => {
  expect(isWorkspacePagePathname("/account/security")).toBe(true);
  expect(shouldRedirectMissingWorkspaceSession({ pathname: "/account/security", hasAuthSessionCookie: false })).toBe(true);
  expect(shouldRedirectMissingWorkspaceSession({ pathname: "/account/security", hasAuthSessionCookie: true })).toBe(false);
});
const old = "OldPassword123", next = "NewPassword456", alternative = "AnotherPassword789";
const notices: SeatDeviceRevocationNotice[] = [];
registerSeatDeviceRevocationObserver(rows => notices.push(...rows));
run("transactional password management on MySQL", () => {
  const users: string[] = [], workspaces: string[] = [];
  let workspaceId: string, actor: Awaited<ReturnType<typeof member>>, target: Awaited<ReturnType<typeof member>>;
  async function member(role: "OWNER" | "ADMIN" | "MEMBER" = "MEMBER", ws = workspaceId) {
    const user = await db.user.create({ data: { email: `${randomUUID()}@example.test`, name: "Synthetic member", passwordHash: hashPassword(old), passwordSetAt: new Date("2026-01-01") } });
    users.push(user.id);
    const m = await db.membership.create({ data: { workspaceId: ws, userId: user.id, role } });
    const key = randomUUID();
    const s = await db.authSession.create({ data: { userId: user.id, activeWorkspaceId: ws, providerType: "PASSWORD", sessionKeyHash: createHash("sha256").update(key).digest("hex"), expiresAt: new Date(Date.now() + 60000) } });
    return { user, m, key, context: { userId: user.id, workspaceId: ws, sessionId: s.id } };
  }
  beforeEach(async () => {
    vi.restoreAllMocks(); notices.length = 0; request.values.clear(); request.headers.mockImplementation(async () => new Headers());
    const w = await db.workspace.create({ data: { name: "Synthetic password workspace", slug: `password-${randomUUID()}` } });
    workspaces.push(w.id); workspaceId = w.id;
    actor = await member("OWNER"); target = await member();
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await db.seatDeviceAuthorization.deleteMany({ where: { userId: { in: users } } });
    await db.memberActivationToken.deleteMany({ where: { userId: { in: users } } });
    await db.auditLog.deleteMany({ where: { workspaceId: { in: workspaces } } });
    await db.authSession.deleteMany({ where: { userId: { in: users } } });
    await db.failedLoginAttempt.deleteMany({ where: { identifierHash: { in: (await db.user.findMany({ where: { id: { in: users } }, select: { email: true } })).map(u => hashLoginIdentifier(u.email)) } } });
    await db.membership.deleteMany({ where: { userId: { in: users } } });
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.workspace.deleteMany({ where: { id: { in: workspaces } } });
    await db.$disconnect();
  });
  const command = () => ({ currentPassword: old, newPassword: next });
  async function unchanged() {
    expect(verifyPassword(old, (await db.user.findUniqueOrThrow({ where: { id: target.user.id } })).passwordHash)).toBe(true);
    expect((await db.authSession.findUniqueOrThrow({ where: { id: target.context.sessionId } })).revokedAt).toBeNull();
  }
  it("changes own password, strictly advances stamp, revokes all sessions and emits secret-free audit", async () => {
    const future = new Date(Date.now() + 5000);
    await db.user.update({ where: { id: actor.user.id }, data: { passwordSetAt: future } });
    expect(await changeMemberPassword(actor.context, command())).toEqual({ ok: true, signInRequired: true });
    const u = await db.user.findUniqueOrThrow({ where: { id: actor.user.id } });
    expect(verifyPassword(next, u.passwordHash)).toBe(true); expect(u.passwordSetAt!.getTime()).toBe(future.getTime() + 1);
    expect((await db.authSession.findUniqueOrThrow({ where: { id: actor.context.sessionId } })).revokedAt).not.toBeNull();
    const log = await db.auditLog.findFirstOrThrow({ where: { workspaceId, actionType: "PASSWORD_CHANGED" } });
    for (const secret of [old, next, u.passwordHash!]) expect(JSON.stringify(log)).not.toContain(secret);
    await expect(changeMemberPassword(actor.context, command())).rejects.toThrow();
  });
  it("does not turn a reset into first credential issuance", async () => {
    await db.membership.update({ where: { id: actor.m.id }, data: { role:"OWNER" } });
    await db.user.update({ where: {id:target.user.id}, data: {passwordHash:null,passwordSetAt:null} });
    await expect(changeMemberPassword(actor.context,{...command(),membershipId:target.m.id})).rejects.toThrow();
    expect((await db.user.findUniqueOrThrow({where:{id:target.user.id}})).passwordHash).toBeNull();
  });
  it.each(["OWNER", "ADMIN"] as const)("%s resets a member and revokes active/approved devices after commit", async role => {
    await db.membership.update({ where: { id: actor.m.id }, data: { role } });
    const access = mintSeatDeviceToken("access");
    for (const status of ["active", "approved"]) await db.seatDeviceAuthorization.create({ data: {
      clientType: "desktop", deviceLabel: "Synthetic device", status, ...(status === "active" ? { accessTokenHash: access.tokenHash } : {}), pollTokenHash: randomUUID().replaceAll("-", "").padEnd(64, "0"),
      requestedAt: new Date(), requestExpiresAt: new Date(Date.now() + 60000), workspaceId, userId: target.user.id, membershipId: target.m.id,
    } });
    expect(await changeMemberPassword(actor.context, { ...command(), membershipId: target.m.id })).toEqual({ ok: true, signInRequired: false });
    expect(await db.seatDeviceAuthorization.count({ where: { userId: target.user.id, status: "revoked", revokeReason: "password_reset" } })).toBe(2);
    await vi.waitFor(() => expect(notices).toHaveLength(2));
    expect(await classifySeatDeviceAccessToken(access.token)).toEqual({ ok: false, code: "device_revoked" });
    expect((await db.authSession.findUniqueOrThrow({ where: { id: actor.context.sessionId } })).revokedAt).toBeNull();
  });
  it.each(["OWNER", "ADMIN"] as const)("Admin cannot reset %s", async role => {
    await db.membership.update({ where: { id: actor.m.id }, data: { role: "ADMIN" } });
    await db.membership.update({ where: { id: target.m.id }, data: { role } });
    await expect(changeMemberPassword(actor.context, { ...command(), membershipId: target.m.id })).rejects.toThrow(); await unchanged();
  });
  it("Owner can reset another Owner, but own account uses self change", async () => {
    await db.membership.update({ where: { id: target.m.id }, data: { role: "OWNER" } });
    await changeMemberPassword(actor.context, { ...command(), membershipId: target.m.id });
    await expect(changeMemberPassword(actor.context, { ...command(), membershipId: actor.m.id })).rejects.toThrow();
  });
  it("refuses inactive targets and unchanged passwords", async () => {
    await expect(changeMemberPassword(actor.context, { ...command(), newPassword: old })).rejects.toThrow();
    await db.membership.update({ where: { id: target.m.id }, data: { status: "INACTIVE" } });
    await expect(changeMemberPassword(actor.context, { ...command(), membershipId: target.m.id })).rejects.toThrow(); await unchanged();
  });
  it("ordinary members cannot reset others", async () => {
    await db.membership.update({ where: { id: actor.m.id }, data: { role: "MEMBER" } });
    await expect(changeMemberPassword(actor.context, { ...command(), membershipId: target.m.id })).rejects.toThrow(); await unchanged();
  });
  it("checks the managed seat again on submit and denies a privileged or unbound identity", async ({ onTestFinished }) => {
    const managing = workspaceId;
    const other = await db.workspace.create({ data: { name: "Synthetic seat", slug: `seat-${randomUUID()}` } });
    workspaces.push(other.id);
    await db.membership.update({ where: { id: target.m.id }, data: { workspaceId: other.id } });
    await db.membership.update({ where: { id: actor.m.id }, data: { role: "ADMIN" } });
    let bound = true;
    const policyKey = Symbol.for("helm.managed-reset");
    expect(Reflect.has(globalThis, policyKey)).toBe(false);
    onTestFinished(() => { Reflect.deleteProperty(globalThis, policyKey); });
    registerManagedReset({
      manages: id => id === managing,
      authorize: async (tx, input) => bound && input.userId === target.user.id &&
        !!await tx.membership.findUnique({ where: { id: input.memberships[0].id } }),
    });
    const lookup = () => db.$transaction(tx => resolveReset(tx, actor.context, { email: target.user.email }));
    const submit = () => changeMemberPassword(actor.context, { ...command(), membershipId: target.m.id });
    expect(await lookup()).toMatchObject({ ok: true, cross: true });
    bound = false;
    expect(await lookup()).toEqual({ ok: false, reason: "permission" });
    await expect(submit()).rejects.toThrow();
    await unchanged();
    bound = true;
    const elevated = await db.membership.create({ data: { userId: target.user.id, workspaceId, role: "ADMIN" } });
    await expect(submit()).rejects.toThrow();
    await unchanged();
    await db.membership.update({ where: { id: elevated.id }, data: { role: "MEMBER" } });
    expect(await lookup()).toMatchObject({ ok: true, target: { id: elevated.id, workspaceId } });
    await db.membership.update({ where: { id: actor.m.id }, data: { role: "MEMBER" } });
    await expect(submit()).rejects.toThrow();
    await db.membership.update({ where: { id: actor.m.id }, data: { role: "ADMIN" } });
    expect(await submit()).toEqual({ ok: true, signInRequired: false });
    expect((await db.authSession.findUniqueOrThrow({ where: { id: target.context.sessionId } })).revokedAt).not.toBeNull();
    expect(verifyPassword(next, (await db.user.findUniqueOrThrow({ where: { id: target.user.id } })).passwordHash)).toBe(true);
  });
  it.each(["OWNER", "MEMBER"] as const)("does not disclose other workspace memberships on reset (%s)", async role => {
    const check = () => db.$transaction(tx => resolveReset(tx, actor.context, { membershipId: target.m.id }));
    expect((await check()).ok).toBe(true);
    const w = await db.workspace.create({ data: {
      name: "Other synthetic workspace", slug: `password-${randomUUID()}`,
      personalOwnerUserId: role === "OWNER" ? target.user.id : null,
    } });
    workspaces.push(w.id);
    await db.membership.create({ data: { workspaceId: w.id, userId: target.user.id, role, status: "ACTIVE" } });
    expect(await check()).toEqual({ ok: false, reason: "permission" });
    await expect(changeMemberPassword(actor.context, { ...command(), membershipId: target.m.id })).rejects.toThrow();
    await unchanged();
  });
  it("refuses cross-workspace targets and shared identities", async () => {
    const w = await db.workspace.create({ data: { name: "Other synthetic workspace", slug: `password-${randomUUID()}` } }); workspaces.push(w.id);
    const foreign = await member("MEMBER", w.id);
    await expect(changeMemberPassword(actor.context, { ...command(), membershipId: foreign.m.id })).rejects.toThrow();
    await db.membership.create({ data: { workspaceId: w.id, userId: target.user.id, role: "MEMBER", status: "INVITED" } });
    await expect(changeMemberPassword(actor.context, { ...command(), membershipId: target.m.id })).rejects.toThrow(); await unchanged();
  });
  it.each(["revoked", "expired", "provider", "suspended", "inactive", "scoped"])("refuses stale authority: %s", async kind => {
    if (kind === "revoked") await db.authSession.update({ where: { id: actor.context.sessionId }, data: { revokedAt: new Date() } });
    if (kind === "expired") await db.authSession.update({ where: { id: actor.context.sessionId }, data: { expiresAt: new Date(0) } });
    if (kind === "provider") await db.authSession.update({ where: { id: actor.context.sessionId }, data: { providerType: "PHONE_CODE" } });
    if (kind === "suspended") await db.workspace.update({ where: { id: workspaceId }, data: { status: "SUSPENDED" } });
    if (kind === "inactive") await db.membership.update({ where: { id: actor.m.id }, data: { status: "INACTIVE" } });
    if (kind === "scoped") await db.membership.update({ where: { id: actor.m.id }, data: { accessScope: "synthetic-external" } });
    await expect(changeMemberPassword(actor.context, { ...command(), membershipId: target.m.id })).rejects.toThrow(); await unchanged();
  });
  it("persists eight wrong step-ups and refuses a correct password while locked", async () => {
    for (let i = 0; i < 8; i++) await expect(changeMemberPassword(actor.context, { currentPassword: "wrong", newPassword: next })).rejects.toThrow();
    const counter = await db.failedLoginAttempt.findUniqueOrThrow({ where: { identifierHash: hashLoginIdentifier(actor.user.email) } });
    expect(counter.attemptCount).toBe(8); expect(counter.lockedUntil).not.toBeNull();
    await expect(changeMemberPassword(actor.context, command())).rejects.toThrow();
  });
  it("counts every verified guess under concurrent wrong-password bursts", async () => {
    const verify = vi.spyOn(credentials, "verifyPassword");
    for (let wave = 0; wave < 2; wave++) await Promise.allSettled(Array.from({ length: 16 }, () => changeMemberPassword(actor.context, { currentPassword: "wrong", newPassword: next })));
    const counter = await db.failedLoginAttempt.findUniqueOrThrow({ where: { identifierHash: hashLoginIdentifier(actor.user.email) } });
    expect(counter.attemptCount).toBe(verify.mock.calls.length);
    expect(verify.mock.calls.length).toBeLessThanOrEqual(8);
  });
  it("rolls back password and session revocation if audit fails; sends no notices", async () => {
    vi.spyOn(audit, "writeAuditLog").mockRejectedValueOnce(new Error("synthetic audit failure"));
    await expect(changeMemberPassword(actor.context, { ...command(), membershipId: target.m.id })).rejects.toThrow(); await unchanged(); expect(notices).toEqual([]);
  });
  it("serializes competing changes: one old password cannot authorize two new passwords", async () => {
    const results = await Promise.allSettled([changeMemberPassword(actor.context, command()), changeMemberPassword(actor.context, { ...command(), newPassword: alternative })]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(await db.auditLog.count({ where: { workspaceId, actionType: "PASSWORD_CHANGED" } })).toBe(1);
  });
  function latch() {
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    return { ready, release };
  }
  async function bounded(ready: Promise<void>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([ready, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Database barrier timeout")), 5000); })]); }
    finally { clearTimeout(timer); }
  }
  // Only scheduling is intercepted: all model calls, isolation, locks and COMMIT/ROLLBACK use real MySQL.
  function transactions(pauseAfter: string, observeBefore: string) {
    const held = latch(), blocked = latch(), release = latch();
    const original = db.$transaction.bind(db);
    let sequence = 0;
    type Callback = (tx: Prisma.TransactionClient) => Promise<unknown>;
    const spy = vi.spyOn(db, "$transaction").mockImplementation(((callback: Callback, options: { isolationLevel: "Serializable" }) => {
      const order = ++sequence;
      return original(async tx => callback(new Proxy(tx, { get(client, modelName) {
        const model = Reflect.get(client, modelName, client);
        if (modelName === "$executeRaw") return async (sql: TemplateStringsArray, ...args: unknown[]) => {
          const credential = /^UPDATE User SET passwordHash/.test(sql[0]);
          if (credential && order === 2 && observeBefore === "credential.update") blocked.release();
          const result = await client.$executeRaw(sql, ...args);
          if (credential && order === 1 && pauseAfter === "credential.update") { held.release(); await bounded(release.ready); }
          return result;
        };
        if (modelName !== "user" && modelName !== "authSession") return typeof model === "function" ? model.bind(client) : model;
        return new Proxy(model, { get(delegate, method) {
          const operation = Reflect.get(delegate, method, delegate);
          if (typeof operation !== "function") return operation;
          return async (...args: unknown[]) => {
            const name = `${String(modelName)}.${String(method)}`;
            if (order === 2 && name === observeBefore) blocked.release();
            const result = await Reflect.apply(operation, delegate, args);
            if (order === 1 && name === pauseAfter) { held.release(); await bounded(release.ready); }
            return result;
          };
        } });
      } })), options);
    }) as typeof db.$transaction);
    return { held: held.ready, blocked: blocked.ready, release: release.release, restore: () => spy.mockRestore() };
  }
  const resetTarget = () => changeMemberPassword(actor.context, { ...command(), membershipId: target.m.id });
  const loginTarget = () => createSession({ userId: target.user.id, email: target.user.email, workspaceId, providerType: "PASSWORD", expectedPasswordHash: target.user.passwordHash! });
  it("real login creation waits for reset commit and refuses the previously verified password", async () => {
    expect(verifyPassword(old, target.user.passwordHash)).toBe(true);
    const gate = transactions("credential.update", "user.findUnique");
    const reset = resetTarget(); let login: Promise<unknown> | undefined;
    try {
      await bounded(gate.held); login = loginTarget(); const result = Promise.allSettled([reset, login]);
      await bounded(gate.blocked); gate.release();
      expect((await result).map(r => r.status)).toEqual(["fulfilled", "rejected"]);
      expect(await db.authSession.count({ where: { userId: target.user.id, revokedAt: null } })).toBe(0);
    } finally { gate.release(); await Promise.allSettled([reset, ...(login ? [login] : [])]); gate.restore(); }
  });
  it.each(["login", "rotation"] as const)("reset after real %s commit revokes the newly created session", async kind => {
    if (kind === "rotation") request.values.set("helm-auth-session", target.key);
    const gate = transactions(kind === "login" ? "authSession.create" : "authSession.update", "credential.update");
    const first = kind === "login" ? loginTarget() : rotateCurrentAuthSession(); let reset: Promise<unknown> | undefined;
    try {
      await bounded(gate.held); reset = resetTarget(); const result = Promise.allSettled([first, reset]);
      await bounded(gate.blocked); gate.release();
      expect((await result).map(r => r.status)).toEqual(["fulfilled", "fulfilled"]);
      const created = await first as { id?: string; sessionId?: string };
      const createdId = created.id ?? created.sessionId; expect(createdId).toBeTruthy();
      expect((await db.authSession.findUniqueOrThrow({ where: { id: createdId! } })).revokedAt).not.toBeNull();
      expect(await db.authSession.count({ where: { userId: target.user.id, revokedAt: null } })).toBe(0);
      expect(verifyPassword(next, (await db.user.findUniqueOrThrow({ where: { id: target.user.id } })).passwordHash)).toBe(true);
    } finally { gate.release(); await Promise.allSettled([first, ...(reset ? [reset] : [])]); gate.restore(); }
  });
  it("reset commit invalidates a real rotation that already loaded the old session snapshot", async () => {
    request.values.set("helm-auth-session", target.key);
    const held = latch(), release = latch();
    request.headers.mockImplementationOnce(async () => { held.release(); await bounded(release.ready); return new Headers(); });
    const rotation = rotateCurrentAuthSession(); const result = Promise.allSettled([rotation]);
    try {
      await bounded(held.ready); await resetTarget(); release.release();
      expect((await result)[0].status).toBe("rejected");
      expect(await db.authSession.count({ where: { userId: target.user.id, revokedAt: null } })).toBe(0);
    } finally { release.release(); await result; }
  });
  it.each(["login", "rotation"] as const)("failed reset after real %s commit leaves no partial password/session changes", async kind => {
    if (kind === "rotation") request.values.set("helm-auth-session", target.key);
    const gate = transactions(kind === "login" ? "authSession.create" : "authSession.update", "credential.update");
    const write = audit.writeAuditLog;
    vi.spyOn(audit, "writeAuditLog").mockImplementation((input, options) => {
      if (input.actionType === "MEMBER_PASSWORD_RESET") return Promise.reject(new Error("Synthetic reset audit failure"));
      return write(input, options);
    });
    const first = kind === "login" ? loginTarget() : rotateCurrentAuthSession(); let reset: Promise<unknown> | undefined;
    try {
      await bounded(gate.held); reset = resetTarget(); const result = Promise.allSettled([first, reset]);
      await bounded(gate.blocked); gate.release();
      expect((await result).map(r => r.status)).toEqual(["fulfilled", "rejected"]);
      const created = await first as { id?: string; sessionId?: string };
      const createdId = created.id ?? created.sessionId; expect(createdId).toBeTruthy();
      expect((await db.authSession.findUniqueOrThrow({ where: { id: createdId! } })).revokedAt).toBeNull();
      expect((await db.user.findUniqueOrThrow({ where: { id: target.user.id } })).passwordSetAt).toEqual(target.user.passwordSetAt);
      expect(verifyPassword(old, (await db.user.findUniqueOrThrow({ where: { id: target.user.id } })).passwordHash)).toBe(true);
      expect(await db.auditLog.count({ where: { workspaceId, actionType: "MEMBER_PASSWORD_RESET" } })).toBe(0);
    } finally { gate.release(); await Promise.allSettled([first, ...(reset ? [reset] : [])]); gate.restore(); }
  });
  it.each(["short", "onlyletters", "123456789", "a1".repeat(129)])("rejects invalid password without changing credentials: %s", async newPassword => {
    await expect(changeMemberPassword(actor.context, { ...command(), newPassword, membershipId: target.m.id })).rejects.toThrow(); await unchanged();
  });

  // Session password stamp (passwordVerifiedAt + passwordSetAt): written by password login and a successful
  // password re-check only, copied unchanged by rotation, null everywhere else.
  const stampOf = async (id: string) => db.authSession.findUniqueOrThrow({ where: { id }, select: { passwordVerifiedAt: true, passwordSetAt: true } });
  const reverify = (userId: string, authSessionId: string, password = old, now = new Date()) =>
    verifyDeviceConfirmationPassword({ userId, authSessionId, password, stampSession: true, now });
  it("refuses a password re-check without the website session it stamps, before counting an attempt", async () => {
    const counted = () => db.failedLoginAttempt.count();
    const before = await counted();
    for (const authSessionId of ["", undefined, null, 7]) {
      await expect(reverify(target.user.id, authSessionId as unknown as string, "FIXTURE_INVALID_REVERIFY_PASSWORD")).rejects.toBeInstanceOf(TypeError);
    }
    expect(await counted()).toBe(before);
  });
  it("a session created without a password login carries no stamp", async () => {
    expect(await stampOf(target.context.sessionId)).toEqual({ passwordVerifiedAt: null, passwordSetAt: null });
    // The email entry is off by default; its sessions exist only where a deployment turns it on.
    vi.stubEnv("HELM_AUTH_EMAIL_ENTRY_ENABLED", "true");
    try {
      for (const providerType of ["PHONE_CODE", "EMAIL_ENTRY", "PASSWORD"] as const) {
        request.values.clear();
        // PASSWORD without the verified hash is not a password login either.
        const created = await createSession({ userId: target.user.id, email: target.user.email, workspaceId, providerType });
        expect(await stampOf(created.id)).toEqual({ passwordVerifiedAt: null, passwordSetAt: null });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("password login stamps the new session with its time and the current password generation", async () => {
    const before = Date.now();
    const created = await loginTarget();
    const stamp = await stampOf(created.id);
    expect(stamp.passwordSetAt).toEqual(target.user.passwordSetAt);
    expect(stamp.passwordVerifiedAt!.getTime()).toBeGreaterThanOrEqual(before - 1);
    expect(stamp.passwordVerifiedAt!.getTime()).toBeLessThanOrEqual(Date.now() + 1);
  });
  it("password login and a re-check without a given time stamp on the database clock, whatever the server clock says", async () => {
    const dbNow = async () => (await db.$queryRaw<Array<{ now: Date }>>`SELECT UTC_TIMESTAMP(3) AS now`)[0].now.getTime();
    const within = async (run: () => Promise<string>) => {
      const before = await dbNow();
      const id = await run();
      const after = await dbNow();
      const stamped = (await stampOf(id)).passwordVerifiedAt!.getTime();
      expect(stamped).toBeGreaterThanOrEqual(before);
      expect(stamped).toBeLessThanOrEqual(after);
    };
    // The application server runs 30 minutes behind the database; the freshness window is judged on the database clock.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() - 30 * 60_000));
    try {
      await within(async () => (await loginTarget()).id);
      await within(async () => {
        await verifyDeviceConfirmationPassword({ userId: actor.user.id, authSessionId: actor.context.sessionId, password: old, stampSession: true });
        return actor.context.sessionId;
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it("a re-check made for something else, such as a price approval, proves the password without stamping the session", async () => {
    const before = await stampOf(target.context.sessionId);
    const proof = await verifyDeviceConfirmationPassword({
      userId: target.user.id, authSessionId: target.context.sessionId, password: old, stampSession: false,
    });
    expect(devicePasswordProofMatches(proof, target.user.id, target.user.passwordSetAt, new Date())).toBe(true);
    expect(await stampOf(target.context.sessionId)).toEqual(before);
    // The choice is explicit: a caller that does not state it is refused before any attempt is counted.
    const counted = await db.failedLoginAttempt.count();
    await expect(verifyDeviceConfirmationPassword({
      userId: target.user.id, authSessionId: target.context.sessionId, password: "FIXTURE_INVALID_REVERIFY_PASSWORD",
    } as unknown as Parameters<typeof verifyDeviceConfirmationPassword>[0])).rejects.toBeInstanceOf(TypeError);
    expect(await db.failedLoginAttempt.count()).toBe(counted);
  });
  it("a successful password re-check stamps only the caller's live password session", async () => {
    const at = new Date(Date.now() - 5000);
    await reverify(target.user.id, target.context.sessionId, old, at);
    expect(await stampOf(target.context.sessionId)).toEqual({ passwordVerifiedAt: at, passwordSetAt: target.user.passwordSetAt });
    // Wrong password: refused, nothing written.
    await expect(reverify(actor.user.id, actor.context.sessionId, "WrongPassword000")).rejects.toMatchObject({ code: "password_invalid" });
    expect(await stampOf(actor.context.sessionId)).toEqual({ passwordVerifiedAt: null, passwordSetAt: null });
    // Another user's session id: the proof is the caller's, the other session stays unstamped.
    await reverify(target.user.id, actor.context.sessionId);
    expect(await stampOf(actor.context.sessionId)).toEqual({ passwordVerifiedAt: null, passwordSetAt: null });
    // Revoked, expired or non-password sessions of the same user are not stamped.
    const extra = async (data: Partial<Prisma.AuthSessionUncheckedCreateInput>) => (await db.authSession.create({ data: {
      userId: target.user.id, activeWorkspaceId: workspaceId, providerType: "PASSWORD", sessionKeyHash: createHash("sha256").update(randomUUID()).digest("hex"),
      expiresAt: new Date(Date.now() + 60000), ...data,
    } })).id;
    for (const id of [await extra({ revokedAt: new Date() }), await extra({ expiresAt: new Date(Date.now() - 1000) }), await extra({ providerType: "PHONE_CODE" })]) {
      await reverify(target.user.id, id);
      expect(await stampOf(id)).toEqual({ passwordVerifiedAt: null, passwordSetAt: null });
    }
  });
  it("rotation copies the stamp unchanged instead of writing the rotation time", async () => {
    const at = new Date(Date.now() - 120000);
    await reverify(target.user.id, target.context.sessionId, old, at);
    request.values.set("helm-auth-session", target.key);
    const rotated = await rotateCurrentAuthSession();
    if (!rotated.ok) throw new Error("rotation failed");
    expect(rotated.sessionId).not.toBe(target.context.sessionId);
    expect(await stampOf(rotated.sessionId)).toEqual({ passwordVerifiedAt: at, passwordSetAt: target.user.passwordSetAt });
    expect((await db.authSession.findUniqueOrThrow({ where: { id: target.context.sessionId } })).revokedAt).not.toBeNull();
    // An unstamped session stays unstamped across rotation.
    request.values.set("helm-auth-session", actor.key);
    const plain = await rotateCurrentAuthSession();
    if (!plain.ok) throw new Error("rotation failed");
    expect(await stampOf(plain.sessionId)).toEqual({ passwordVerifiedAt: null, passwordSetAt: null });
  });
  it("a password change makes every earlier stamp stale by generation, even on a session left alive", async () => {
    await reverify(target.user.id, target.context.sessionId);
    const before = await db.authSession.findUniqueOrThrow({ where: { id: target.context.sessionId } });
    expect(isAuthSessionPasswordFresh(before, target.user, new Date())).toBe(true);
    // Admin reset: the session is revoked, and its generation no longer matches either.
    await changeMemberPassword(actor.context, { ...command(), membershipId: target.m.id });
    const changed = await db.user.findUniqueOrThrow({ where: { id: target.user.id } });
    const after = await db.authSession.findUniqueOrThrow({ where: { id: target.context.sessionId } });
    expect(after.revokedAt).not.toBeNull();
    expect(after.passwordSetAt).toEqual(target.user.passwordSetAt);
    expect(after.passwordSetAt!.getTime()).not.toBe(changed.passwordSetAt!.getTime());
    expect(isAuthSessionPasswordFresh({ ...after, revokedAt: null }, changed, new Date())).toBe(false);
    // A path that sets a new password without revoking sessions (written here directly) leaves the session
    // alive; the generation alone refuses it.
    await reverify(actor.user.id, actor.context.sessionId);
    await db.user.update({ where: { id: actor.user.id }, data: { passwordSetAt: new Date(actor.user.passwordSetAt!.getTime() + 1) } });
    const alive = await db.authSession.findUniqueOrThrow({ where: { id: actor.context.sessionId } });
    expect(alive.revokedAt).toBeNull();
    expect(isAuthSessionPasswordFresh(alive, await db.user.findUniqueOrThrow({ where: { id: actor.user.id } }), new Date())).toBe(false);
  });
  it("a stored stamp counts for ten minutes and not one second more", async () => {
    const at = new Date(Date.now() - 1000);
    // Outlive the window so only the stamp's age decides.
    await db.authSession.update({ where: { id: target.context.sessionId }, data: { expiresAt: new Date(Date.now() + 3_600_000) } });
    await reverify(target.user.id, target.context.sessionId, old, at);
    const row = await db.authSession.findUniqueOrThrow({ where: { id: target.context.sessionId } });
    expect(isAuthSessionPasswordFresh(row, target.user, new Date(at.getTime() + 600_000))).toBe(true);
    expect(isAuthSessionPasswordFresh(row, target.user, new Date(at.getTime() + 601_000))).toBe(false);
  });
});
