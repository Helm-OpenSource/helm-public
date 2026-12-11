// features/settings/membership-lifecycle-business-action.mysql.test.ts
// A member leaving ACTIVE loses their business-action approvals in the same
// transaction as the status change: pairing does not consume an approval, so a
// re-activated member must request again and be approved by someone else.
// Real action, real store, isolated MySQL; only the signed-in caller and
// Next's cache are stubbed.
//
//   MEMBER_MCP_DATABASE_URL=<disposable db> DATABASE_URL=<same> npm run test:member-mcp:mysql

import { MembershipStatus, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const caller = vi.hoisted(() => ({
  user: { id: "", name: "管理员" },
  workspace: { id: "", defaultLocale: "zh-CN" },
  membership: { id: "", role: "OWNER", userId: "" },
  failAfterRevoke: false,
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
// Fails the caller's transaction right after the real revoke, to prove the
// revoke ran inside it.
vi.mock("@/lib/ai-device/business-action-device", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-device/business-action-device")>();
  return {
    ...actual,
    revokeBusinessActionsOfDepartedMemberInTx: async (...args: Parameters<typeof actual.revokeBusinessActionsOfDepartedMemberInTx>) => {
      const revoked = await actual.revokeBusinessActionsOfDepartedMemberInTx(...args);
      if (caller.failAfterRevoke) throw new Error("injected failure after revoke");
      return revoked;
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
import {
  claimBusinessActionDevice,
  classifyBusinessActionAccessToken,
  requestBusinessActionPairing,
} from "@/lib/ai-device/business-action-device";
import { digestAiDeviceSecret } from "@/lib/ai-device/device-contract";
import {
  decideMemberAgentConnection,
  requestMemberAgentConnection,
  type MemberMcpActor,
} from "@/lib/member-mcp/connection-service";

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const mysql = databaseUrl ? describe.sequential : describe.skip;
const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
const offered = ["fixture.record.read", "fixture.record-change.submit"];
const flags = {
  memberMcp: true, memberMcpApprovedClients: ["codex"],
  sharedBusinessAiAccess: true, sharedBusinessAiDestinationPolicies: { codex: "fixture.managed.v1" },
  businessActionAccess: true, businessActionCapabilities: offered,
};

mysql("membership lifecycle revokes business-action approvals on MySQL", () => {
  let workspaceId = "";
  let network = 0;
  const people: Record<"owner" | "admin" | "leaving" | "bystander", { actor: MemberMcpActor; membershipId: string }> = {} as never;

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
    vi.stubEnv("HELM_BUSINESS_ACTION_RESOURCE", "https://site.example.test/business-actions");
    vi.stubEnv("APP_URL", "https://issuer.example.test");
    const workspace = await db.workspace.create({ data: {
      name: "Business lifecycle fixture", slug: `business-lifecycle-${suffix}`, featureFlagsJson: JSON.stringify(flags),
    } });
    workspaceId = workspace.id;
    for (const [key, role] of [
      ["owner", WorkspaceRole.OWNER], ["admin", WorkspaceRole.ADMIN], ["leaving", WorkspaceRole.OPERATOR], ["bystander", WorkspaceRole.OPERATOR],
    ] as const) {
      const user = await db.user.create({ data: { name: `Fixture ${key}`, email: `business-lifecycle-${key}-${suffix}@example.test` } });
      const membership = await db.membership.create({ data: { workspaceId, userId: user.id, status: MembershipStatus.ACTIVE, role } });
      people[key] = { actor: { userId: user.id, name: user.name, role, membershipActive: true }, membershipId: membership.id };
    }
    caller.user = { id: people.owner.actor.userId, name: people.owner.actor.name };
    caller.workspace.id = workspaceId;
    caller.membership = { id: people.owner.membershipId, role: "OWNER", userId: people.owner.actor.userId };
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  const request = (who: keyof typeof people, now: Date, resourceType: "business_action" | "shared_business_read" = "business_action") =>
    requestMemberAgentConnection(resourceType === "business_action"
      ? { workspaceId, membershipId: people[who].membershipId, actor: people[who].actor, clientType: "operator_cli",
        deviceLabel: "Fixture terminal", resourceType, scopeIds: offered, now }
      : { workspaceId, membershipId: people[who].membershipId, actor: people[who].actor, clientType: "codex",
        deviceLabel: "Fixture AI client", resourceType, scopeIds: ["identity.read"], now });
  const approve = (connectionId: string, now: Date, who: keyof typeof people = "admin") =>
    decideMemberAgentConnection({ workspaceId, connectionId, actor: people[who].actor, decision: "approve", now });
  const row = (id: string) => db.memberAgentConnection.findUniqueOrThrow({ where: { id } });
  const lifecycle = (nextStatus: MembershipStatus) =>
    updateOrganizationMembershipLifecycleAction({ membershipId: people.leaving.membershipId, nextStatus });

  // Pairs on a connection; the website step is covered by the device tests.
  async function claim(connectionId: string, now: Date) {
    const pair = await requestBusinessActionPairing({ deviceLabel: "Fixture laptop", source: `198.19.${++network}.11`, now });
    const connection = await row(connectionId);
    const [user, membership] = await Promise.all([
      db.user.findUniqueOrThrow({ where: { id: connection.userId } }),
      db.membership.findUniqueOrThrow({ where: { id: connection.membershipId } }),
    ]);
    await db.aiDevicePairing.update({
      where: { pollDigest: digestAiDeviceSecret(pair.pollSecret) },
      data: {
        status: "bound", boundConnectionId: connection.id, boundVersion: connection.version, codeDigest: null,
        passwordSetAt: user.passwordSetAt, membershipJoinedAt: membership.joinedAt,
      },
    });
    return claimBusinessActionDevice(pair.pollSecret, now);
  }

  it("revokes the member's business approvals and requests in the status change's transaction, and nothing else", async () => {
    const now = new Date();
    const approved = await request("leaving", now);
    await approve(approved.id, now);
    const pending = await request("leaving", now);
    const shared = await request("leaving", now, "shared_business_read");
    await approve(shared.id, now);
    const bystander = await request("bystander", now);
    await approve(bystander.id, now);
    const session = await claim(approved.id, now);
    if (session.status !== "claimed") throw new Error(`Missing fixture session: ${session.status}`);
    const untouched = await Promise.all([shared.id, bystander.id].map(row));

    caller.failAfterRevoke = true;
    try {
      await expect(lifecycle(MembershipStatus.INACTIVE)).rejects.toThrow("injected failure after revoke");
    } finally {
      caller.failAfterRevoke = false;
    }
    expect((await db.membership.findUniqueOrThrow({ where: { id: people.leaving.membershipId } })).status).toBe(MembershipStatus.ACTIVE);
    expect((await row(approved.id)).status).toBe("action_approved");
    expect((await row(pending.id)).status).toBe("action_requested");

    expect(await lifecycle(MembershipStatus.INACTIVE)).toMatchObject({ ok: true, status: MembershipStatus.INACTIVE });
    for (const id of [approved.id, pending.id]) {
      expect(await row(id)).toMatchObject({ status: "revoked", revokedByUserId: people.owner.actor.userId });
      const audit = await db.auditLog.findFirstOrThrow({ where: { targetId: id, actionType: "BUSINESS_ACTION_DEVICE_REVOKED" } });
      expect(audit.userId).toBe(people.owner.actor.userId);
      expect(JSON.parse(audit.payload ?? "{}")).toEqual({ reason: "membership_inactive", approvalRevoked: true });
    }
    expect(await Promise.all([shared.id, bystander.id].map(row))).toEqual(untouched);

    expect(await lifecycle(MembershipStatus.ACTIVE)).toMatchObject({ ok: true, status: MembershipStatus.ACTIVE });
    const later = new Date(Date.now() + 1000);
    expect(await classifyBusinessActionAccessToken(session.accessToken, { now: later })).toEqual({ ok: false, code: "credential_revoked" });
    // The old approval no longer pairs: the member requests again and someone else decides.
    expect(await claim(approved.id, later)).toEqual({ status: "expired" });
    const again = await request("leaving", later);
    expect(again).toMatchObject({ status: "requested", resourceType: "business_action" });
    await approve(again.id, later);
    expect(await claim(again.id, later)).toMatchObject({ status: "claimed", identity: { connectionId: again.id } });
  });

  it("refuses an approval that outlived a departure while member connections were off", async () => {
    const now = new Date();
    const approved = await request("leaving", now);
    await approve(approved.id, now);
    const session = await claim(approved.id, now);
    if (session.status !== "claimed") throw new Error(`Missing fixture session: ${session.status}`);
    vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "false");
    try {
      expect(await lifecycle(MembershipStatus.INACTIVE)).toMatchObject({ ok: true, status: MembershipStatus.INACTIVE });
      expect(await lifecycle(MembershipStatus.ACTIVE)).toMatchObject({ ok: true, status: MembershipStatus.ACTIVE });
    } finally {
      vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
    }
    // The switch was off, so the departure left the row as it was.
    expect((await row(approved.id)).status).toBe("action_approved");
    const later = new Date(Date.now() + 1000);
    expect(await classifyBusinessActionAccessToken(session.accessToken, { now: later })).toEqual({ ok: false, code: "standing_lost" });
    expect(await claim(approved.id, later)).toEqual({ status: "expired" });
  });
});
