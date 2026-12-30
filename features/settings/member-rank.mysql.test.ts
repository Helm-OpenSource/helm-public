// The role hierarchy is decided on rows the writing transaction has locked. Real actions and commands on isolated
// MySQL; only the signed-in caller, Next's request context and the confirmation ticket are stubbed.
// Runs with npm run test:seat-device:mysql.
import { randomUUID } from "node:crypto";
import type { WorkspaceRole } from "@prisma/client";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const caller = vi.hoisted(() => ({ user: { id: "", name: "Caller" }, workspace: {} as Record<string, unknown>, role: "ADMIN" }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: async () => new Headers() }));
vi.mock("@/lib/auth/trusted-public-origin", () => ({ resolveTrustedPublicOrigin: () => "https://example.invalid" }));
vi.mock("@/lib/auth/session", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/auth/session")>(),
  requireCurrentUser: async () => caller.user,
  getCurrentWorkspace: async () => caller.workspace,
  getCurrentMembership: async () => ({ role: caller.role }),
}));
vi.mock("@/lib/ai-device/business-action-confirmation", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/ai-device/business-action-confirmation")>(),
  prepareBusinessActionConfirmation: async () => ({ state: "pending" }),
}));

import { db } from "@/lib/db";
import { directoryRefSql } from "@/lib/auth/member-directory";
import { memberWriteScopes } from "@/lib/auth/member-action-policy";
import {
  addOrganizationMemberAction, updateMemberBasicsAction, updateMemberGroupTagAction,
  updateOrganizationMembershipLifecycleAction, updateOrganizationMembershipRoleAction,
} from "./actions";
import { changeMember } from "./member-change";
import { MemberConflict, memberCommand } from "./member-commands";

const enabled = process.env.SEAT_DEVICE_MYSQL_REQUIRED === "1";
if (enabled && (!process.env.SEAT_DEVICE_DATABASE_URL || process.env.DATABASE_URL !== process.env.SEAT_DEVICE_DATABASE_URL)) {
  throw Error("Isolated membership database required");
}

describe.runIf(enabled).sequential("member role hierarchy on MySQL", () => {
  let workspaceId = "";
  const add = async (role: WorkspaceRole, status: "ACTIVE" | "INACTIVE" = "ACTIVE") => {
    const user = await db.user.create({ data: { name: "Test", email: `${randomUUID()}@example.test` } });
    return { user, id: (await db.membership.create({ data: { workspaceId, userId: user.id, role, status } })).id };
  };
  type Member = Awaited<ReturnType<typeof add>>;
  const row = (member: Member) => db.membership.findUniqueOrThrow({ where: { id: member.id }, include: { user: true } });
  const signIn = async (role: WorkspaceRole) => {
    const member = await add(role);
    caller.user.id = member.user.id; caller.role = role;
    return member;
  };
  const edits = (member: Member, role: "ADMIN" | "MEMBER" | "OWNER") => {
    const expected = { name: "Test", email: member.user.email, title: "", role, groupTag: "" };
    return {
      status: () => updateOrganizationMembershipLifecycleAction({ membershipId: member.id, nextStatus: "INACTIVE" }),
      role: () => updateOrganizationMembershipRoleAction({ membershipId: member.id, nextRole: "REVIEWER" }),
      group: () => updateMemberGroupTagAction({ membershipId: member.id, groupTag: "A" }),
      basics: () => updateMemberBasicsAction({ ...expected, expected, membershipId: member.id, title: "Lead" }),
      add: () => addOrganizationMemberAction({ email: member.user.email, role: "REVIEWER" }),
    };
  };
  const terminal = async (member: Member) => {
    const [{ memberRef }] = await db.$queryRaw<{ memberRef: string }[]>`SELECT ${directoryRefSql} AS memberRef FROM Membership m WHERE m.id=${member.id}`;
    return db.$transaction(tx => memberCommand(tx, { workspaceId, userId: caller.user.id, route: "members.update-group-tag",
      capability: memberWriteScopes["members.update-group-tag"] } as never,
    { phase: "prepare", operationKey: randomUUID(), input: { memberRef, groupTag: "A" } }, "binding", () => undefined),
    { isolationLevel: "Serializable" });
  };
  /** Changes a role in a transaction left open until `work` is waiting on it, then commits and returns its outcome. */
  async function during<T>(member: Member, role: WorkspaceRole, work: () => Promise<T>) {
    let release = () => {}, changed = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { changed = resolve; });
    const concurrent = db.$transaction(async tx => {
      await tx.membership.update({ where: { id: member.id }, data: { role } });
      changed();
      await held;
    }, { timeout: 15000 });
    await ready;
    let settled = false;
    const outcome = work().finally(() => { settled = true; });
    outcome.catch(() => undefined);
    await new Promise(resolve => setTimeout(resolve, 400));
    const waited = !settled;
    release();
    await concurrent;
    expect(waited, "the check must wait for the open role change").toBe(true);
    return outcome;
  }

  beforeEach(async () => {
    const workspace = await db.workspace.create({ data: { name: "Hierarchy", slug: `hierarchy-${randomUUID()}` } });
    workspaceId = workspace.id;
    caller.workspace = { ...workspace };
    await add("OWNER");
  });
  afterAll(() => db.$disconnect());

  it("leaves a member above the caller, and the caller's own role, untouched", async () => {
    const admin = await signIn("ADMIN");
    const owner = await add("OWNER");
    const before = [await row(owner), await row(admin)];
    for (const [name, edit] of Object.entries(edits(owner, "OWNER"))) expect((await edit()).ok, name).toBe(false);
    await expect(terminal(owner)).rejects.toThrow(MemberConflict);
    expect((await updateOrganizationMembershipRoleAction({ membershipId: admin.id, nextRole: "MEMBER" })).ok).toBe(false);
    expect((await addOrganizationMemberAction({ email: admin.user.email, role: "MEMBER" })).ok).toBe(false);
    expect([await row(owner), await row(admin)]).toEqual(before);
    expect(await db.auditLog.count({ where: { workspaceId } })).toBe(0);
  });

  it("creates no account when the assigned role is above the caller", async () => {
    await signIn("BILLING_ADMIN");
    const email = `${randomUUID()}@example.test`;
    expect((await addOrganizationMemberAction({ email, role: "ADMIN" })).ok).toBe(false);
    expect(await db.user.count({ where: { email } })).toBe(0);
    expect(await addOrganizationMemberAction({ email, role: "BILLING_ADMIN" })).toMatchObject({ ok: true, member: { role: "BILLING_ADMIN", status: "INVITED" } });
  });

  it("lets equal roles and owners manage members", async () => {
    await signIn("ADMIN");
    const peer = await add("ADMIN");
    expect(await edits(peer, "ADMIN").basics()).toEqual({ ok: true });
    expect(await terminal(peer)).toEqual({ state: "pending" });
    expect(await edits(peer, "ADMIN").role()).toMatchObject({ ok: true, role: "REVIEWER" });
    await signIn("OWNER");
    const admin = await add("ADMIN");
    expect(await edits(admin, "ADMIN").add()).toMatchObject({ ok: true, member: { role: "REVIEWER", status: "ACTIVE" } });
    expect(await edits(admin, "ADMIN").status()).toMatchObject({ ok: true, status: "INACTIVE" });
  });

  it.each(["status", "role", "group", "basics", "add"] as const)("%s waits for a concurrent role change and follows it", async name => {
    const me = await signIn("ADMIN");
    const target = await add("ADMIN");
    expect((await during(me, "BILLING_ADMIN", edits(target, "ADMIN")[name])).ok, "caller lowered").toBe(false);
    await signIn("ADMIN");
    const raised = await add("MEMBER");
    expect((await during(raised, "OWNER", edits(raised, "MEMBER")[name])).ok, "target raised").toBe(false);
    expect(await row(target)).toMatchObject({ role: "ADMIN", status: "ACTIVE", title: null, groupTag: null });
    expect(await row(raised)).toMatchObject({ role: "OWNER", status: "ACTIVE", title: null, groupTag: null });
  });

  it("the terminal waits for a concurrent role change and follows it", async () => {
    const me = await signIn("ADMIN");
    const target = await add("ADMIN");
    await expect(during(me, "BILLING_ADMIN", () => terminal(target))).rejects.toThrow(MemberConflict);
  });

  it("audits the role the transaction read, and the previous role of a member added again", async () => {
    await signIn("OWNER");
    const member = await add("MEMBER");
    expect((await during(member, "REVIEWER", edits(member, "MEMBER").status)).ok).toBe(true);
    const admin = await add("ADMIN");
    expect((await edits(admin, "ADMIN").add()).ok).toBe(true);
    const payload = async (actionType: string) => JSON.parse(
      (await db.auditLog.findFirstOrThrow({ where: { workspaceId, actionType } })).payload!);
    expect(await payload("ORGANIZATION_MEMBER_LIFECYCLE_UPDATED")).toMatchObject({ targetRole: "REVIEWER", nextStatus: "INACTIVE" });
    expect(await payload("ORGANIZATION_MEMBER_ADDED")).toMatchObject({ previousRole: "ADMIN", role: "REVIEWER" });
  });

  it("asks for a refresh when raw queries deadlock", async () => {
    const [first, second] = [await add("MEMBER"), await add("MEMBER")];
    let holding = 0, proceed = () => {};
    const bothHold = new Promise<void>(resolve => { proceed = resolve; });
    const codes: unknown[] = [];
    const cross = (mine: Member, other: Member) => changeMember(false, async tx => {
      await tx.$executeRaw`UPDATE Membership SET title = 'Lead' WHERE id = ${mine.id}`;
      if (++holding === 2) proceed();
      await bothHold;
      await tx.$executeRaw`UPDATE Membership SET title = 'Lead' WHERE id = ${other.id}`.catch(error => {
        codes.push([error.code, error.meta?.code]);
        throw error;
      });
    });
    const results = await Promise.all([cross(first, second), cross(second, first)]);
    expect(codes).toEqual([["P2010", "1213"]]);
    expect(results.filter(result => result.ok)).toHaveLength(1);
    expect(results).toContainEqual({ ok: false, error: "成员资料已变化，请刷新后重试。" });
  });

  it("reports a transaction that ran out of time as unconfirmed", async () => {
    const member = await add("MEMBER");
    expect(await changeMember(false, async tx => {
      await tx.membership.update({ where: { id: member.id }, data: { title: "Lead" } });
      await new Promise(resolve => setTimeout(resolve, 5500));
      return tx.membership.count({ where: { id: member.id } });
    })).toEqual({ ok: false, error: "结果未确认，请刷新核对后再操作。" });
  }, 15000);

  it("two owners lowering each other leave one owner", async () => {
    const first = await signIn("OWNER");
    const second = await add("OWNER");
    const lower = (by: Member, target: Member) => {
      caller.user = { id: by.user.id, name: "Caller" };
      return updateOrganizationMembershipRoleAction({ membershipId: target.id, nextRole: "ADMIN" });
    };
    const results = await Promise.all([lower(first, second), lower(second, first)]);
    expect(results.filter(result => result.ok).length).toBeLessThanOrEqual(1);
    expect([(await row(first)).role, (await row(second)).role]).toContain("OWNER");
  });
});
