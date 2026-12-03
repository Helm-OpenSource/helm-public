// features/settings/membership-lifecycle-mail.mysql.test.ts
// A member leaving ACTIVE has their personal mailbox put into disconnect in the
// same transaction as the status change. Real action and real
// store on the disposable mail MySQL (lib/mail/testing/mysql-fixture.ts); only
// the signed-in caller and Next's cache are stubbed. The action runs on the
// app's own client; the hook itself is also run through the web identity's
// transaction, which is the identity the web process holds in a deployment
// with per-table grants.

import { MembershipStatus, WorkspaceRole, type PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const caller = vi.hoisted(() => ({
  user: { id: "", name: "管理员" },
  workspace: { id: "", defaultLocale: "zh-CN" },
  membership: { id: "", role: "OWNER", userId: "" },
  failAfterDisconnect: false,
  disconnectCalls: 0,
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// Counts the hook's calls and can fail the caller's transaction right after it,
// to prove the disconnect ran inside that transaction.
vi.mock("@/lib/mail/connect", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mail/connect")>();
  return {
    ...actual,
    disconnectMailboxesForDepartedMember: async (...args: Parameters<typeof actual.disconnectMailboxesForDepartedMember>) => {
      caller.disconnectCalls += 1;
      const count = await actual.disconnectMailboxesForDepartedMember(...args);
      if (caller.failAfterDisconnect) throw new Error("injected failure after mailbox disconnect");
      return count;
    },
  };
});
vi.mock("@/lib/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/session")>()),
  requireCurrentUser: async () => caller.user,
  getCurrentWorkspace: async () => caller.workspace,
  getCurrentMembership: async () => caller.membership,
}));

import { updateOrganizationMembershipLifecycleAction } from "@/features/settings/actions";
import { db } from "@/lib/db";
import { MailConfigError } from "@/lib/mail/config";
import { disconnectMailboxesForDepartedMember } from "@/lib/mail/connect";
import { closeMailTestClients, mailMysqlConfigured, mailTestClients, type MailTestClients } from "@/lib/mail/testing/mysql-fixture";

const describeMysql = mailMysqlConfigured() ? describe.sequential : describe.skip;
const MAIL_TABLES = ["MailAttachment", "MailMessageBody", "MailMessage", "MailboxFolderState", "MailboxAccess", "Mailbox"];
const SEEDED_AT = new Date("2026-11-01T00:00:00.000Z");

describeMysql("membership lifecycle disconnects the member's personal mailbox on MySQL", () => {
  let clients: MailTestClients | undefined;
  let admin: PrismaClient;
  let mailAdmin: PrismaClient;
  let web: PrismaClient;
  let workspaceId = "";
  let count = 0;
  const previousFlag = process.env.HELM_MEMBER_MAIL_ENABLED;
  const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;

  async function member(role: WorkspaceRole = WorkspaceRole.MEMBER) {
    count += 1;
    const user = await admin.user.create({ data: { email: `mail-lifecycle-${count}-${suffix}@example.com`, name: `成员 ${count}` } });
    const membership = await admin.membership.create({ data: { workspaceId, userId: user.id, role, status: MembershipStatus.ACTIVE } });
    return { userId: user.id, membershipId: membership.id };
  }

  async function personalMailbox(userId: string, status = "ACTIVE") {
    const id = `mbx-${userId}`;
    await mailAdmin.$executeRaw`INSERT INTO Mailbox
      (id, workspaceId, kind, address, ownerUserId, status, credentialRef, consentVersion, consentAt, consentByUserId, updatedAt)
      VALUES (${id}, ${workspaceId}, 'PERSONAL', ${`${id}@example.com`}, ${userId}, ${status}, 'fixture-ref', 'v1',
       ${SEEDED_AT}, ${userId}, ${SEEDED_AT})`;
    return id;
  }
  const mailbox = (id: string) => mailAdmin.mailbox.findUniqueOrThrow({ where: { id } });

  beforeAll(async () => {
    ({ admin, web, mailAdmin } = clients = mailTestClients());
    const workspace = await admin.workspace.create({ data: { name: `邮箱成员状态 ${suffix}`, slug: `mail-lifecycle-${suffix}` } });
    workspaceId = workspace.id;
    const owner = await member(WorkspaceRole.OWNER);
    caller.user.id = owner.userId;
    caller.workspace.id = workspaceId;
    caller.membership = { id: owner.membershipId, role: "OWNER", userId: owner.userId };
  });

  beforeEach(async () => {
    process.env.HELM_MEMBER_MAIL_ENABLED = "true";
    caller.failAfterDisconnect = false;
    caller.disconnectCalls = 0;
    for (const table of MAIL_TABLES) await mailAdmin.$executeRawUnsafe(`DELETE FROM \`${table}\``);
  });

  afterAll(async () => {
    if (previousFlag === undefined) delete process.env.HELM_MEMBER_MAIL_ENABLED;
    else process.env.HELM_MEMBER_MAIL_ENABLED = previousFlag;
    if (admin) {
      for (const table of MAIL_TABLES) await mailAdmin.$executeRawUnsafe(`DELETE FROM \`${table}\``);
      const memberships = await admin.membership.findMany({ where: { workspaceId }, select: { userId: true } });
      await admin.workspace.deleteMany({ where: { id: workspaceId } });
      await admin.membership.deleteMany({ where: { userId: { in: memberships.map((row) => row.userId) } } });
      await admin.user.deleteMany({ where: { id: { in: memberships.map((row) => row.userId) } } });
    }
    await db?.$disconnect();
    await closeMailTestClients(clients ?? {});
  });

  it("a member leaving ACTIVE has their personal mailbox put into disconnect in the same transaction", async () => {
    const leaving = await member();
    const bystander = await member();
    const leavingMailbox = await personalMailbox(leaving.userId);
    const bystanderMailbox = await personalMailbox(bystander.userId);

    // A failure after the hook rolls back both the status change and the disconnect.
    caller.failAfterDisconnect = true;
    await expect(
      updateOrganizationMembershipLifecycleAction({ membershipId: leaving.membershipId, nextStatus: MembershipStatus.INACTIVE }),
    ).rejects.toThrow("injected failure after mailbox disconnect");
    expect(caller.disconnectCalls).toBe(1);
    expect(await admin.membership.findUniqueOrThrow({ where: { id: leaving.membershipId } })).toMatchObject({ status: MembershipStatus.ACTIVE });
    expect(await mailbox(leavingMailbox)).toMatchObject({ status: "ACTIVE", disconnectRequestedAt: null });

    caller.failAfterDisconnect = false;
    await expect(
      updateOrganizationMembershipLifecycleAction({ membershipId: leaving.membershipId, nextStatus: MembershipStatus.INACTIVE }),
    ).resolves.toStrictEqual({ ok: true, status: MembershipStatus.INACTIVE });
    const disconnected = await mailbox(leavingMailbox);
    expect(disconnected.status).toBe("DISCONNECTING");
    expect(disconnected.disconnectRequestedAt).toBeInstanceOf(Date);
    expect(disconnected.updatedAt.getTime()).toBe(disconnected.disconnectRequestedAt!.getTime());
    expect(await mailbox(bystanderMailbox)).toMatchObject({ status: "ACTIVE", disconnectRequestedAt: null });
  });

  it("with member mail on but no mail database configured, leaving ACTIVE fails as a whole and changes nothing", async () => {
    const leaving = await member();
    const leavingMailbox = await personalMailbox(leaving.userId);
    const previous = process.env.HELM_MEMBER_MAIL_DATABASE;
    process.env.HELM_MEMBER_MAIL_DATABASE = "";
    try {
      await expect(
        updateOrganizationMembershipLifecycleAction({ membershipId: leaving.membershipId, nextStatus: MembershipStatus.INACTIVE }),
      ).rejects.toBeInstanceOf(MailConfigError);
    } finally {
      process.env.HELM_MEMBER_MAIL_DATABASE = previous;
    }
    expect(await admin.membership.findUniqueOrThrow({ where: { id: leaving.membershipId } })).toMatchObject({ status: MembershipStatus.ACTIVE });
    expect(await mailbox(leavingMailbox)).toMatchObject({ status: "ACTIVE", disconnectRequestedAt: null });
  });

  it("the departure hook runs in a transaction of the web identity and leaves a disconnecting mailbox as it is", async () => {
    const leaving = await member();
    const other = await member();
    const pending = await personalMailbox(leaving.userId, "AUTH_FAILED");
    const alreadyLeaving = await personalMailbox(other.userId, "DISCONNECTING");
    const now = new Date("2026-12-02T10:00:00.000Z");

    expect(await web.$transaction((tx) => disconnectMailboxesForDepartedMember(tx, { workspaceId, userId: leaving.userId, now }))).toBe(1);
    expect(await mailbox(pending)).toMatchObject({ status: "DISCONNECTING", disconnectRequestedAt: now, updatedAt: now });

    expect(await web.$transaction((tx) => disconnectMailboxesForDepartedMember(tx, { workspaceId, userId: other.userId, now }))).toBe(0);
    expect(await mailbox(alreadyLeaving)).toMatchObject({ status: "DISCONNECTING", disconnectRequestedAt: null, updatedAt: SEEDED_AT });
    // Another workspace's id addresses nothing.
    expect(await web.$transaction((tx) => disconnectMailboxesForDepartedMember(tx, { workspaceId: "other-workspace", userId: leaving.userId, now }))).toBe(0);
  });

  it("with the flag off the mail tables are not touched", async () => {
    process.env.HELM_MEMBER_MAIL_ENABLED = "false";
    const leaving = await member();
    const leavingMailbox = await personalMailbox(leaving.userId);

    await expect(
      updateOrganizationMembershipLifecycleAction({ membershipId: leaving.membershipId, nextStatus: MembershipStatus.INACTIVE }),
    ).resolves.toStrictEqual({ ok: true, status: MembershipStatus.INACTIVE });
    expect(caller.disconnectCalls).toBe(0);
    expect(await mailbox(leavingMailbox)).toMatchObject({ status: "ACTIVE", disconnectRequestedAt: null, updatedAt: SEEDED_AT });
  });
});
