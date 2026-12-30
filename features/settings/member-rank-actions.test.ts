import { Prisma, type Workspace, type WorkspaceRole } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = { id: string; workspaceId: string; userId: string; role: WorkspaceRole; status: string; accessScope: null;
  title: null; groupTag: null; rolePresetKey: null; joinedAt: Date; updatedAt: Date };
const mocks = vi.hoisted(() => ({
  user: vi.fn(), workspace: vi.fn(), membership: vi.fn(), audit: vi.fn(), explicit: vi.fn(), invite: vi.fn(),
  db: {} as Record<string, unknown>,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: vi.fn() }));
vi.mock("@/lib/db", () => ({ db: mocks.db }));
vi.mock("@/lib/audit", () => ({ writeAuditLog: mocks.audit, insertAuditLog: mocks.audit }));
vi.mock("@/lib/auth/trusted-public-origin", () => ({ resolveTrustedPublicOrigin: () => "https://example.invalid" }));
vi.mock("@/lib/auth/workspace-invitations", () => ({ explicitInvitationsEnabled: mocks.explicit, inviteExisting: mocks.invite }));
vi.mock("@/lib/auth/session", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/auth/session")>(),
  requireCurrentUser: mocks.user, getCurrentWorkspace: mocks.workspace, getCurrentMembership: mocks.membership,
  getSessionId: async () => "s-actor",
}));
vi.mock("@/lib/ai-device/business-action-confirmation", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/ai-device/business-action-confirmation")>(),
  consumeBusinessActionConfirmation: vi.fn(), readBusinessActionConfirmation: () => ({ state: "consumed" }),
  prepareBusinessActionConfirmation: () => ({ state: "pending" }),
}));

import {
  addOrganizationMemberAction, revokeOrganizationAuthSessionAction, revokeOrganizationAuthSessionsByScopeAction, updateMemberBasicsAction, updateMemberGroupTagAction, updateOrganizationMemberGoalProfileAction,
  updateOrganizationMembershipLifecycleAction, updateOrganizationMembershipRoleAction,
} from "./actions";
import { MemberConflict, memberCommand } from "./member-commands";
import { memberWriteScopes } from "@/lib/auth/member-action-policy";

const workspace = { id: "ws", name: "Test", defaultLocale: "zh-CN", personalOwnerUserId: null, configuration: null } as unknown as Workspace;
const refused = { ok: false, error: "不能修改自己的角色，也不能管理或授予高于自己的角色。" };
const person = (id: string) => ({ id, name: "Test", email: `${id}@example.test`, phone: null, title: null, updatedAt: new Date(0) });
let rows: Row[];
const write = vi.fn();
const member = (userId: string, role: WorkspaceRole, status = "ACTIVE"): Row => ({
  id: `m-${userId}`, workspaceId: "ws", userId, role, status, accessScope: null, title: null, groupTag: null,
  rolePresetKey: null, joinedAt: new Date(0), updatedAt: new Date(0),
});
type Where = { id?: string; workspaceId_userId?: { userId: string } };
const find = ({ where }: { where: Where }) => {
  const row = rows.find(item => where.workspaceId_userId ? item.userId === where.workspaceId_userId.userId : item.id === where.id);
  return row ? { ...row, user: person(row.userId) } : null;
};
const recorded = (name: string) => async (input: { where?: Where; update?: object; data?: object }) => {
  write(name);
  return { ...(input.where ? find({ where: input.where }) : member("created", "MEMBER")), ...input.update, ...input.data };
};
const tx = {
  membership: {
    findUnique: async (input: { where: Where }) => find(input), findUniqueOrThrow: async (input: { where: Where }) => find(input)!,
    findFirst: async (input: { where: Where }) => find(input),
    findMany: async () => rows.filter(row => row.role === "OWNER" && row.status === "ACTIVE"),
    count: async (input: { where: { userId?: unknown } }) => typeof input.where.userId === "string" ? 1
      : rows.filter(row => row.role === "OWNER" && row.status === "ACTIVE").length,
    update: recorded("membership.update"), upsert: recorded("membership.upsert"), create: recorded("membership.create"),
  },
  user: {
    findUnique: async ({ where }: { where: { email?: string } }) => {
      const row = rows.find(item => `${item.userId}@example.test` === where.email);
      return row ? person(row.userId) : null;
    },
    findUniqueOrThrow: async () => ({ id: "actor", name: "Actor" }),
    create: recorded("user.create"), update: recorded("user.update"),
  },
  workspace: { findUniqueOrThrow: async () => workspace },
  accountHold: { findFirst: async () => null },
  connector: { findMany: async () => [] }, dingTalkDirectoryInviteSnapshot: { findMany: async () => [] },
  authSession: { updateMany: recorded("authSession.updateMany") },
  businessActionConfirmation: { findUnique: async () => ({ id: "ticket" }) },
  $queryRaw: async () => [{ id: "m-target" }],
};
/** The signed-in session, and the same person's row as the transaction reads it. */
function given(actor: WorkspaceRole, target: WorkspaceRole, status?: string, current = actor) {
  rows = [member("actor", current), member("target", target, status), member("spare-owner", "OWNER")];
  mocks.membership.mockResolvedValue({ role: actor });
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.user.mockResolvedValue({ id: "actor", name: "Actor" });
  mocks.workspace.mockResolvedValue(workspace);
  mocks.explicit.mockReturnValue(false);
  Object.assign(mocks.db, tx, {
    $transaction: async (work: (client: typeof tx) => unknown) => work(tx),
    membership: { ...tx.membership, findMany: async (input: { where: Where }) => [find(input)].filter(Boolean) },
    user: { ...tx.user, findMany: async () => rows.map(row => person(row.userId)) },
  });
});
function expectNoWrites() {
  expect(write).not.toHaveBeenCalled();
  expect(mocks.audit).not.toHaveBeenCalled();
}

const basics = (userId: string, role: "OWNER" | "ADMIN" | "BILLING_ADMIN" | "MEMBER", change: object) => {
  const expected = { name: "Test", email: `${userId}@example.test`, title: "", role, groupTag: "" };
  return updateMemberBasicsAction({ ...expected, expected, membershipId: `m-${userId}`, ...change });
};
const id = "m-target";
const webEdits = {
  "set inactive": () => updateOrganizationMembershipLifecycleAction({ membershipId: id, nextStatus: "INACTIVE" }),
  "change role": () => updateOrganizationMembershipRoleAction({ membershipId: id, nextRole: "MEMBER" }),
  "edit goals": () => updateOrganizationMemberGoalProfileAction({ membershipId: id, goalTitle: "Goal" }),
  "edit group": () => updateMemberGroupTagAction({ membershipId: id, groupTag: "A" }),
  "add again": () => addOrganizationMemberAction({ email: "target@example.test", role: "MEMBER" }),
};

describe("website member changes follow the role hierarchy", () => {
  it.each(Object.entries(webEdits))("%s: refused above the caller, allowed for equals and for owners", async (_, run) => {
    for (const [actor, target] of [["BILLING_ADMIN", "ADMIN"], ["BILLING_ADMIN", "OWNER"], ["ADMIN", "OWNER"]] as const) {
      given(actor, target);
      expect(await run(), `${actor} on ${target}`).toEqual(refused);
      expectNoWrites();
    }
    for (const [actor, target] of [["ADMIN", "ADMIN"], ["BILLING_ADMIN", "BILLING_ADMIN"], ["ADMIN", "BILLING_ADMIN"], ["OWNER", "ADMIN"], ["OWNER", "OWNER"]] as const) {
      given(actor, target); write.mockClear();
      expect((await run()).ok, `${actor} on ${target}`).toBe(true);
      expect(write).toHaveBeenCalled();
      mocks.audit.mockClear(); write.mockClear();
    }
  });

  it.each(Object.entries(webEdits))("%s: uses the caller's current role, not the session's", async (_, run) => {
    given("ADMIN", "ADMIN", "ACTIVE", "BILLING_ADMIN");
    expect(await run()).toEqual(refused);
    given("ADMIN", "MEMBER", "ACTIVE", "MEMBER");
    if (run !== webEdits["change role"]) expect(await run()).toEqual(refused);
    expectNoWrites();
  });

  it.each(["ACTIVE", "INVITED"] as const)("restoring to %s is refused above the caller", async nextStatus => {
    given("BILLING_ADMIN", "ADMIN", "INACTIVE");
    expect(await updateOrganizationMembershipLifecycleAction({ membershipId: id, nextStatus })).toEqual(refused);
    expectNoWrites();
    given("ADMIN", "ADMIN", "INACTIVE");
    expect(await updateOrganizationMembershipLifecycleAction({ membershipId: id, nextStatus })).toMatchObject({ ok: true });
  });

  it("refuses assigning a role above the caller", async () => {
    given("BILLING_ADMIN", "MEMBER");
    expect(await updateOrganizationMembershipRoleAction({ membershipId: id, nextRole: "ADMIN" })).toEqual(refused);
    expect(await addOrganizationMemberAction({ email: "new@example.test", role: "ADMIN" })).toEqual(refused);
    expect(await addOrganizationMemberAction({ email: "target@example.test", role: "ADMIN" })).toEqual(refused);
    expect((await basics("target", "MEMBER", { role: "ADMIN" })).ok).toBe(false);
    mocks.explicit.mockReturnValue(true);
    expect(await addOrganizationMemberAction({ email: "target@example.test", role: "ADMIN" })).toEqual(refused);
    expect(mocks.invite).not.toHaveBeenCalled();
    expectNoWrites();
    expect(await addOrganizationMemberAction({ email: "target@example.test", role: "BILLING_ADMIN" })).toEqual({ ok: true, submitted: true });
    expect(await updateOrganizationMembershipRoleAction({ membershipId: id, nextRole: "BILLING_ADMIN" })).toMatchObject({ ok: true });
  });

  it.each(["OWNER", "ADMIN", "BILLING_ADMIN"] as const)("%s cannot change their own role but can edit their own details", async role => {
    given(role, "MEMBER");
    expect(await updateOrganizationMembershipRoleAction({ membershipId: "m-actor", nextRole: "MEMBER" })).toEqual(refused);
    expect(await addOrganizationMemberAction({ email: "actor@example.test", role: "MEMBER" })).toEqual(refused);
    expect((await basics("actor", role, { role: "MEMBER" })).ok).toBe(false);
    expectNoWrites();
    expect(await basics("actor", role, { title: "Lead", name: "New" })).toEqual({ ok: true });
    expect((await updateMemberGroupTagAction({ membershipId: "m-actor", groupTag: "A" })).ok).toBe(true);
  });

  it("refuses editing the details of a member above the caller", async () => {
    for (const [actor, target] of [["BILLING_ADMIN", "ADMIN"], ["ADMIN", "OWNER"]] as const) {
      for (const change of [{ title: "Lead" }, { name: "New" }, { groupTag: "A" }]) {
        given(actor, target);
        expect((await basics("target", target, change)).ok).toBe(false);
      }
    }
    expectNoWrites();
    given("ADMIN", "ADMIN");
    expect(await basics("target", "ADMIN", { title: "Lead" })).toEqual({ ok: true });
    given("OWNER", "ADMIN");
    expect(await basics("target", "ADMIN", { email: "changed@example.test", role: "MEMBER" })).toEqual({ ok: true });
  });

  const failWith = (error: unknown) => {
    given("ADMIN", "MEMBER");
    const attempt = vi.fn().mockRejectedValue(error);
    Object.assign(mocks.db, { $transaction: attempt });
    return attempt;
  };
  const known = (code: string, message = "failed", meta?: Record<string, unknown>) =>
    new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: "test", meta });
  const conflict = { "zh-CN": "成员资料已变化，请刷新后重试。", "en-US": "Member details changed. Refresh and retry." };
  const unconfirmed = { "zh-CN": "结果未确认，请刷新核对后再操作。", "en-US": "Result unconfirmed. Refresh and check before trying again." };

  it.each([
    ["a write conflict", known("P2034"), conflict],
    ["a raw query deadlock", known("P2010", "Raw query failed", { code: "1213" }), conflict],
    ["a changed record", known("P2010", "Record has changed since last read", { code: "1020" }), conflict],
    ["a transaction timeout", known("P2028"), unconfirmed],
  ])("reports %s once, in both languages", async (_, error, message) => {
    for (const locale of ["zh-CN", "en-US"] as const) {
      const attempt = failWith(error);
      mocks.workspace.mockResolvedValue({ ...workspace, defaultLocale: locale });
      expect(await updateMemberGroupTagAction({ membershipId: id, groupTag: "A" })).toEqual({ ok: false, error: message[locale] });
      expect(attempt).toHaveBeenCalledTimes(1);
    }
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it.each([
    ["a write conflict", known("P2034"), 3, conflict],
    ["a transaction timeout", known("P2028"), 1, unconfirmed],
  ])("reports %s while ending sessions, in both languages", async (_, error, attempts, message) => {
    const session = { id: "s-target", userId: "target", activeWorkspaceId: "ws", revokedAt: null, expiresAt: new Date(Date.now() + 60_000) };
    for (const locale of ["zh-CN", "en-US"] as const) {
      const attempt = failWith(error);
      Object.assign(mocks.db, { authSession: { findUnique: async () => session, findMany: async () => [session] } });
      mocks.workspace.mockResolvedValue({ ...workspace, defaultLocale: locale });
      expect(await revokeOrganizationAuthSessionAction({ sessionId: session.id })).toEqual({ ok: false, error: message[locale] });
      expect(await revokeOrganizationAuthSessionsByScopeAction({ scope: "OTHER_ACTIVE" })).toEqual({ ok: false, error: message[locale] });
      expect(attempt).toHaveBeenCalledTimes(2 * attempts);
    }
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("does not present other raw query failures as a conflict", async () => {
    const error = known("P2010", "Raw query failed", { code: "1142" });
    failWith(error);
    await expect(updateMemberGroupTagAction({ membershipId: id, groupTag: "A" })).rejects.toBe(error);
  });

  /** The row read before the transaction differs from the one the transaction reads. */
  const readBefore = (stale: Partial<Row>) => Object.assign(mocks.db, { membership: { ...tx.membership,
    findMany: async (input: { where: Where }) => [{ ...find(input)!, ...stale }] } });
  const audited = () => mocks.audit.mock.calls.map(([entry]) => entry.payload);

  it("audits the role and status read in the transaction", async () => {
    given("OWNER", "REVIEWER");
    readBefore({ role: "MEMBER" });
    expect((await webEdits["set inactive"]()).ok).toBe(true);
    expect(audited()).toEqual([{ previousStatus: "ACTIVE", nextStatus: "INACTIVE", targetRole: "REVIEWER" }]);
    mocks.audit.mockClear();
    readBefore({ role: "ADMIN", status: "INVITED" });
    expect((await webEdits["change role"]()).ok).toBe(true);
    expect(audited()).toEqual([{ previousRole: "REVIEWER", nextRole: "MEMBER", membershipStatus: "ACTIVE" }]);
  });

  it("audits the previous role when an existing member is added again", async () => {
    given("OWNER", "ADMIN");
    expect((await webEdits["add again"]()).ok).toBe(true);
    expect(audited()).toEqual([expect.objectContaining({ previousRole: "ADMIN", role: "MEMBER" })]);
    mocks.audit.mockClear();
    expect((await addOrganizationMemberAction({ email: "new@example.test", role: "MEMBER" })).ok).toBe(true);
    expect(audited()).toEqual([expect.not.objectContaining({ previousRole: expect.anything() })]);
  });
});

describe("terminal member commands follow the role hierarchy", () => {
  const memberRef = "mem:" + "a".repeat(64);
  const run = (route: keyof typeof memberWriteScopes, input: object, phase: "prepare" | "execute" = "execute") => memberCommand(
    tx as never, { workspaceId: "ws", userId: "actor", route, capability: memberWriteScopes[route] } as never,
    { phase, operationKey: "00000000-0000-4000-8000-000000000000", input, ...(phase === "execute" ? { confirmationRef: "ticket" } : {}) },
    "binding", () => undefined);
  const edits: [keyof typeof memberWriteScopes, object, string?][] = [
    ["members.edit", { title: "Lead" }], ["members.edit", { name: "New" }], ["members.update-group-tag", { groupTag: "A" }],
    ["members.change-role", { role: "MEMBER" }], ["members.deactivate", {}],
    ["members.reactivate", { nextStatus: "ACTIVE" }, "INACTIVE"], ["members.reactivate", { nextStatus: "INVITED" }, "INACTIVE"],
  ];

  it.each(edits)("%s %j is refused above the caller and allowed for equals and owners", async (route, input, status) => {
    for (const [actor, target] of [["BILLING_ADMIN", "ADMIN"], ["ADMIN", "OWNER"]] as const) {
      given(actor, target, status);
      for (const phase of ["prepare", "execute"] as const) {
        await expect(run(route, { ...input, memberRef }, phase), `${actor} on ${target}`).rejects.toThrow(MemberConflict);
      }
      expectNoWrites();
    }
    for (const [actor, target] of [["ADMIN", "ADMIN"], ["BILLING_ADMIN", "BILLING_ADMIN"], ["OWNER", "ADMIN"]] as const) {
      given(actor, target, status); write.mockClear();
      await run(route, { ...input, memberRef });
      expect(write, `${actor} on ${target}`).toHaveBeenCalled();
      mocks.audit.mockClear(); write.mockClear();
    }
  });

  it("refuses assigning a role above the caller", async () => {
    given("BILLING_ADMIN", "MEMBER");
    await expect(run("members.change-role", { memberRef, role: "ADMIN" })).rejects.toThrow(MemberConflict);
    await expect(run("members.add", { email: "new@example.test", name: "New", role: "ADMIN" })).rejects.toThrow(MemberConflict);
    expectNoWrites();
    await run("members.add", { email: "new@example.test", name: "New", role: "BILLING_ADMIN" });
    expect(write.mock.calls).toEqual([["user.create"], ["membership.create"]]);
  });

  it("refuses changing the caller's own role", async () => {
    given("ADMIN", "MEMBER");
    vi.spyOn(tx, "$queryRaw").mockResolvedValue([{ id: "m-actor" }]);
    await expect(run("members.change-role", { memberRef, role: "MEMBER" })).rejects.toThrow(MemberConflict);
    expectNoWrites();
    await run("members.edit", { memberRef, title: "Lead" });
    expect(write.mock.calls).toEqual([["membership.update"]]);
    vi.restoreAllMocks();
  });
});
