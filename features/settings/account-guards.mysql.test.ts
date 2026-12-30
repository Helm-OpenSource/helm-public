// Account management, session and device revocation follow the member role hierarchy, on roles the writing transaction
// has locked. Real functions on isolated MySQL; only the signed-in caller and Next's request context are stubbed.
// Runs with npm run test:seat-device:mysql.
import { randomUUID } from "node:crypto";
import type { MembershipStatus, WorkspaceRole } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const caller = vi.hoisted(() => ({ user: { id: "", name: "Caller" }, workspace: {} as Record<string, unknown>, role: "ADMIN", sessionId: "" }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: async () => new Headers() }));
vi.mock("@/lib/auth/session", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/auth/session")>(),
  requireCurrentUser: async () => caller.user,
  getCurrentWorkspace: async () => caller.workspace,
  getCurrentMembership: async () => ({ role: caller.role }),
  getSessionId: async () => caller.sessionId,
}));

import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/formal-auth";
import { registerAccountPolicy } from "@/lib/auth/platform-account-authority";
import { hashSeatDeviceToken, mintSeatDeviceToken } from "@/lib/seat-device/contract";
import { revokeSeatDeviceByMember } from "@/lib/seat-device/store-tokens";
import { revokeOrganizationAuthSessionAction, revokeOrganizationAuthSessionsByScopeAction } from "./actions";
import { changeAccount, listAccounts, type AccountCommand } from "./platform-accounts";

const enabled = process.env.SEAT_DEVICE_MYSQL_REQUIRED === "1";
if (enabled && (!process.env.SEAT_DEVICE_DATABASE_URL || process.env.DATABASE_URL !== process.env.SEAT_DEVICE_DATABASE_URL)) {
  throw Error("Isolated membership database required");
}

const password = `${randomUUID()}A7`;
const passwordHash = hashPassword(password);
/** The platform workspace, and for sessions and devices the caller's own workspace. */
let home = "";
registerAccountPolicy({ workspace: () => home, allowed: async () => true });

const newWorkspace = async () => (await db.workspace.create({ data: { name: "Guards", slug: `guards-${randomUUID()}` } })).id;
const newUser = () => db.user.create({ data: { name: "Test", email: `${randomUUID()}@example.test`, passwordHash } });
const join = (userId: string, workspaceId: string, role: WorkspaceRole, status: MembershipStatus = "ACTIVE") =>
  db.membership.create({ data: { workspaceId, userId, role, status } });
const signIn = (userId: string, activeWorkspaceId = home) => db.authSession.create({ data: { userId, activeWorkspaceId,
  sessionKeyHash: randomUUID(), providerType: "PASSWORD", sourcePage: "/login", lastWorkspaceSwitchAt: new Date(),
  expiresAt: new Date(Date.now() + 600_000) } });
/** A member of the caller's workspace, signed in there. */
async function member(role: WorkspaceRole, status?: MembershipStatus) {
  const user = await newUser();
  const membership = await join(user.id, home, role, status);
  return { userId: user.id, membershipId: membership.id, sessionId: (await signIn(user.id)).id };
}
type Member = Awaited<ReturnType<typeof member>>;
const revoked = async (sessionId: string) => (await db.authSession.findUniqueOrThrow({ where: { id: sessionId } })).revokedAt !== null;

/** Changes a role in a transaction left open until `work` is waiting on it, then commits and returns its outcome. */
async function during<T>(membershipId: string, role: WorkspaceRole, work: () => Promise<T>) {
  let release = () => {}, changed = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { changed = resolve; });
  const concurrent = db.$transaction(async tx => {
    await tx.membership.update({ where: { id: membershipId }, data: { role } });
    changed();
    await held;
  }, { timeout: 15000 });
  await ready;
  let settled = false;
  const outcome = work().finally(() => { settled = true; });
  outcome.catch(() => undefined);
  await new Promise(resolve => setTimeout(resolve, 600));
  const waited = !settled;
  release();
  await concurrent;
  expect(waited, "the check must wait for the open role change").toBe(true);
  return outcome;
}

describe.runIf(enabled).sequential("account guards on MySQL", () => {
  beforeEach(async () => { home = await newWorkspace(); });
  afterAll(() => db.$disconnect());

  describe("platform accounts", () => {
    let elsewhere = "";
    beforeEach(async () => {
      elsewhere = await newWorkspace();
      // A second owner, so that the last-owner rule never decides these cases.
      await join((await newUser()).id, elsewhere, "OWNER");
    });
    const account = async (role: WorkspaceRole, status?: MembershipStatus) => {
      const user = await newUser();
      return { userId: user.id, membershipId: (await join(user.id, elsewhere, role, status)).id, sessionId: (await signIn(user.id, elsewhere)).id };
    };
    type Account = Awaited<ReturnType<typeof account>>;
    const operator = (by: Member) => ({ workspaceId: home, ...by });
    const listed = async (by: Member, target: Account) => {
      const { email } = await db.user.findUniqueOrThrow({ where: { id: target.userId } });
      const pages = await Promise.all([false, true].map(deleted => listAccounts(operator(by), { page: 1, deleted, search: email })));
      return pages.flatMap(page => page.rows)[0];
    };
    const run = async (by: Member, target: Account, action: AccountCommand["action"]) => {
      const { revision } = await listed(by, target);
      return changeAccount(operator(by), { id: target.userId, revision, action, password, ...(action === "rename" ? { name: "Renamed" } : {}) });
    };
    const state = (target: Account) => Promise.all([
      db.user.findUniqueOrThrow({ where: { id: target.userId }, include: { memberships: true, accountHold: true } }),
      db.authSession.findUniqueOrThrow({ where: { id: target.sessionId } }),
      db.auditLog.count({ where: { workspaceId: home } }),
    ]);
    const refuses = async (by: Member, target: Account, action: AccountCommand["action"]) => {
      const before = await state(target);
      expect((await listed(by, target)).locked, `${action} listed as locked`).toBe(true);
      await expect(run(by, target, action), action).rejects.toThrow("account_unavailable");
      expect(await state(target)).toEqual(before);
    };

    it("leaves an account that owns a workspace to platform owners", async () => {
      const [admin, owner] = [await member("ADMIN"), await member("OWNER")];
      for (const status of ["ACTIVE", "INVITED"] as const) {
        const target = await account("OWNER", status);
        for (const action of ["rename", "disable", "delete"] as const) await refuses(admin, target, action);
        expect((await listed(owner, target)).locked).toBe(false);
        expect(await run(owner, target, "rename")).toBe(true);
        expect(await run(owner, target, "disable")).toBe(true);
        for (const action of ["resume", "delete"] as const) await refuses(admin, target, action);
        expect(await run(owner, target, "delete")).toBe(true);
        await refuses(admin, target, "undelete");
        expect(await run(owner, target, "undelete")).toBe(true);
        expect(await run(owner, target, "resume")).toBe(true);
        expect((await state(target))[0].memberships).toMatchObject([{ role: "OWNER", status }]);
      }
    });

    it("counts a platform role above the operator even while it is inactive", async () => {
      const admin = await member("ADMIN");
      await refuses(admin, await member("OWNER", "INACTIVE"), "rename");
      expect(await run(admin, await member("ADMIN"), "rename")).toBe(true);
    });

    it("reads a held account's level from the record of the hold, and as an owner's when that is unclear", async () => {
      const [admin, owner] = [await member("ADMIN"), await member("OWNER")];
      const raised = await account("MEMBER");
      expect(await run(admin, raised, "disable")).toBe(true);
      const { members } = await db.accountHold.findUniqueOrThrow({ where: { userId: raised.userId } });
      for (const record of ["broken", "[]", "{}", members.replace("MEMBER", "OWNER"), members.replace("MEMBER", "UNKNOWN")]) {
        await db.accountHold.update({ where: { userId: raised.userId }, data: { members: record } });
        for (const action of ["resume", "delete"] as const) await refuses(admin, raised, action);
      }
      expect(await run(owner, raised, "delete")).toBe(true);
      await refuses(admin, raised, "undelete");
      await db.accountHold.update({ where: { userId: raised.userId }, data: { members } });
      expect(await run(admin, raised, "undelete")).toBe(true);
      await db.membership.update({ where: { id: raised.membershipId }, data: { role: "OWNER" } });
      await refuses(admin, raised, "resume");
      // The owner role was already inactive when the account was held.
      const former = await account("OWNER", "INACTIVE");
      expect(await run(owner, former, "disable")).toBe(true);
      await refuses(admin, former, "resume");
      expect(await run(owner, former, "resume")).toBe(true);
    });

    it("lets a platform admin manage accounts that own no workspace", async () => {
      const admin = await member("ADMIN");
      for (const target of [await account("ADMIN"), await account("MEMBER"), await account("OWNER", "INACTIVE")]) {
        expect((await listed(admin, target)).locked).toBe(false);
        expect(await run(admin, target, "rename")).toBe(true);
      }
      const target = await account("ADMIN");
      for (const action of ["disable", "delete", "undelete", "resume"] as const) expect(await run(admin, target, action), action).toBe(true);
      expect((await state(target))[0].memberships).toMatchObject([{ role: "ADMIN", status: "ACTIVE" }]);
    });

    it("waits for a concurrent role change and follows it", async () => {
      const [lowered, owner] = [await member("OWNER"), await account("OWNER")];
      await expect(during(lowered.membershipId, "ADMIN", () => run(lowered, owner, "rename"))).rejects.toThrow("account_unavailable");
      const [admin, target] = [await member("ADMIN"), await account("MEMBER")];
      const { revision } = await listed(admin, target);
      await expect(during(target.membershipId, "OWNER", () =>
        changeAccount(operator(admin), { id: target.userId, revision, action: "disable", password }))).rejects.toThrow("account_unavailable");
      expect((await state(target))[0]).toMatchObject({ accountHold: null, memberships: [{ role: "OWNER", status: "ACTIVE" }] });
      expect((await state(owner))[0].name).toBe("Test");
      expect(await revoked(target.sessionId)).toBe(false);
    });

    it("keeps the operator's own account and a sole owner out of reach of a platform owner", async () => {
      const owner = await member("OWNER");
      await member("OWNER");
      await expect(run(owner, owner, "rename")).rejects.toThrow("account_unavailable");
      const sole = await account("MEMBER");
      const only = await newWorkspace();
      await join(sole.userId, only, "OWNER");
      await expect(run(owner, sole, "disable")).rejects.toThrow("last_owner");
      expect((await state(sole))[0].accountHold).toBeNull();
    });
  });

  describe("sign-in sessions", () => {
    async function as(role: WorkspaceRole) {
      const me = await member(role);
      Object.assign(caller, { user: { id: me.userId, name: "Caller" }, workspace: { id: home, defaultLocale: "zh-CN" }, role, sessionId: me.sessionId });
      return me;
    }
    const end = (sessionId: string) => revokeOrganizationAuthSessionAction({ sessionId });
    const endOthers = () => revokeOrganizationAuthSessionsByScopeAction({ scope: "OTHER_ACTIVE" });
    const refusal = { ok: false, error: "不能撤销级别高于自己的成员的会话，请联系组织负责人处理。" };

    it.each([["ADMIN", "OWNER"], ["BILLING_ADMIN", "ADMIN"], ["BILLING_ADMIN", "OWNER"]] as const)("%s cannot end the sessions of %s", async (role, above) => {
      const me = await as(role);
      const targets = [await member(above), await member(above, "INACTIVE")];
      for (const { sessionId } of targets) expect(await end(sessionId)).toEqual(refusal);
      const [peer, lower, mine] = [await member(role), await member("MEMBER"), await signIn(me.userId)];
      expect(await endOthers()).toEqual({ ok: true, revokedCount: 3, skippedCount: 2 });
      for (const { sessionId } of targets) expect(await revoked(sessionId)).toBe(false);
      for (const id of [peer.sessionId, lower.sessionId, mine.id]) expect(await revoked(id)).toBe(true);
      expect(await revoked(me.sessionId)).toBe(false);
      const audits = await db.auditLog.findMany({ where: { workspaceId: home }, select: { actionType: true, targetId: true, payload: true } });
      expect(audits.filter(row => row.actionType === "AUTH_SESSION_REVOKED").map(row => row.targetId).sort())
        .toEqual([peer.sessionId, lower.sessionId, mine.id].sort());
      expect(JSON.parse(audits.find(row => row.actionType === "AUTH_SESSION_SCOPE_REVOKED")!.payload!))
        .toMatchObject({ previewEligibleSessionCount: 5, revokedCount: 3, skippedAboveRoleCount: 2 });
    });

    it("ends the sessions of equal and lower roles, and the caller's own", async () => {
      const me = await as("ADMIN");
      for (const id of [(await member("ADMIN")).sessionId, (await member("BILLING_ADMIN")).sessionId, (await signIn(me.userId)).id]) {
        expect(await end(id)).toEqual({ ok: true });
        expect(await revoked(id)).toBe(true);
      }
      await as("OWNER");
      expect(await end((await member("OWNER")).sessionId)).toEqual({ ok: true });
    });

    it("leaves a session without a member record in the workspace to owners", async () => {
      const stray = await signIn((await newUser()).id);
      await as("ADMIN");
      expect(await end(stray.id)).toEqual(refusal);
      expect(await endOthers()).toEqual({ ok: true, revokedCount: 0, skippedCount: 1 });
      expect(await revoked(stray.id)).toBe(false);
      await as("OWNER");
      expect(await end(stray.id)).toEqual({ ok: true });
    });

    it("waits for a concurrent role change and follows it", async () => {
      await as("ADMIN");
      const target = await member("MEMBER");
      expect(await during(target.membershipId, "OWNER", () => end(target.sessionId))).toEqual(refusal);
      const other = await member("MEMBER");
      expect(await during(other.membershipId, "OWNER", endOthers)).toMatchObject({ ok: true, skippedCount: 2 });
      const lowered = await as("ADMIN");
      const peer = await member("ADMIN");
      expect(await during(lowered.membershipId, "BILLING_ADMIN", () => end(peer.sessionId))).toEqual(refusal);
      await db.membership.update({ where: { id: lowered.membershipId }, data: { role: "ADMIN" } });
      expect((await during(lowered.membershipId, "MEMBER", endOthers)).ok).toBe(false);
      const denied = await during(lowered.membershipId, "MEMBER", () => end(peer.sessionId));
      expect(denied.ok).toBe(false);
      expect(denied).not.toEqual(refusal);
      for (const { sessionId } of [target, other, peer]) expect(await revoked(sessionId)).toBe(false);
    });
  });

  describe("seat devices", () => {
    beforeEach(() => { vi.stubEnv("HELM_SEAT_DEVICE_AUTH_ENABLED", "true"); });
    afterEach(() => { vi.unstubAllEnvs(); });
    const device = async (owner: { userId: string; membershipId: string }) => {
      const now = new Date();
      return (await db.seatDeviceAuthorization.create({ data: {
        clientType: "seat_desktop", deviceLabel: "Front desk", status: "active", workspaceId: home, userId: owner.userId, membershipId: owner.membershipId,
        pollTokenHash: hashSeatDeviceToken(mintSeatDeviceToken("poll").token),
        refreshTokenHash: hashSeatDeviceToken(mintSeatDeviceToken("refresh").token),
        requestedAt: now, requestExpiresAt: now, issuedAt: now, expiresAt: new Date(now.getTime() + 3_600_000),
      } })).id;
    };
    const end = (by: Member, deviceId: string) => revokeSeatDeviceByMember({ authSessionId: by.sessionId, userId: by.userId, deviceId });
    const status = async (id: string) => (await db.seatDeviceAuthorization.findUniqueOrThrow({ where: { id } })).status;
    const forbidden = { name: "SeatDeviceAuthError", code: "forbidden" };

    it("an admin cannot revoke an owner's device, but can revoke an equal's, a lower member's and their own", async () => {
      const [admin, owner] = [await member("ADMIN"), await member("OWNER")];
      const above = [await device(owner), await device(await member("OWNER", "INACTIVE")), await device({ userId: (await newUser()).id, membershipId: randomUUID() })];
      for (const id of above) {
        await expect(end(admin, id)).rejects.toMatchObject(forbidden);
        expect(await status(id)).toBe("active");
      }
      for (const who of [await member("ADMIN"), await member("MEMBER"), await member("MEMBER", "INACTIVE"), admin]) {
        expect(await end(admin, await device(who))).toEqual({ revoked: true });
      }
      for (const id of above) expect(await end(owner, id)).toEqual({ revoked: true });
    });

    it("waits for a concurrent role change and follows it", async () => {
      const [admin, target] = [await member("ADMIN"), await member("MEMBER")];
      const id = await device(target);
      await expect(during(target.membershipId, "OWNER", () => end(admin, id))).rejects.toMatchObject(forbidden);
      const lower = await device(await member("MEMBER"));
      await expect(during(admin.membershipId, "MEMBER", () => end(admin, lower))).rejects.toMatchObject(forbidden);
      expect([await status(id), await status(lower)]).toEqual(["active", "active"]);
    });
  });
});
