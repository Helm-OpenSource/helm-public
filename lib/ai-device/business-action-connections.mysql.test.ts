import { MembershipStatus, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import {
  decideMemberAgentConnection,
  listApprovableMemberAgentConnections,
  listMyMemberAgentConnections,
  requestMemberAgentConnection,
  revokeMemberAgentConnection,
  type MemberMcpActor,
} from "@/lib/member-mcp/connection-service";
import { MEMBER_MCP_CLIENT_TYPES } from "@/lib/member-mcp/client-types";

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const mysql = databaseUrl ? describe.sequential : describe.skip;
const now = new Date("2026-12-10T08:00:00.000Z");
const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
const offered = ["fixture.record.read", "fixture.record-change.submit", "fixture.record.approve"];
const flags = {
  memberMcp: true, memberMcpApprovedClients: ["codex"],
  sharedBusinessAiAccess: true, sharedBusinessAiDestinationPolicies: { codex: "fixture.managed.v1" },
  businessActionAccess: true, businessActionCapabilities: offered,
};

mysql("business action connection request and approval", () => {
  let workspaceId: string;
  const members: Record<"owner" | "admin" | "operator", { actor: MemberMcpActor; membershipId: string }> = {} as never;

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
    vi.stubEnv("APP_URL", "https://issuer.example.test");
    vi.stubEnv("HELM_BUSINESS_ACTION_RESOURCE", "https://site.example.test/business-actions");
    const workspace = await db.workspace.create({ data: {
      name: "Business action fixture", slug: `business-action-${suffix}`, featureFlagsJson: JSON.stringify(flags),
    } });
    workspaceId = workspace.id;
    for (const [key, role] of [["owner", WorkspaceRole.OWNER], ["admin", WorkspaceRole.ADMIN], ["operator", WorkspaceRole.OPERATOR]] as const) {
      const user = await db.user.create({ data: { name: `Fixture ${key}`, email: `business-${key}-${suffix}@example.test` } });
      const membership = await db.membership.create({ data: { workspaceId, userId: user.id, status: MembershipStatus.ACTIVE, role } });
      members[key] = { actor: { userId: user.id, name: user.name, role, membershipActive: true }, membershipId: membership.id };
    }
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  const request = (who: keyof typeof members, overrides: Partial<Parameters<typeof requestMemberAgentConnection>[0]> = {}) =>
    requestMemberAgentConnection({
      workspaceId, membershipId: members[who].membershipId, actor: members[who].actor, clientType: "operator_cli",
      deviceLabel: "Fixture terminal", resourceType: "business_action", scopeIds: offered.slice(0, 2), now, ...overrides,
    });
  const decide = (who: keyof typeof members, connectionId: string, decision: "approve" | "reject" = "approve") =>
    decideMemberAgentConnection({ workspaceId, connectionId, actor: members[who].actor, decision, now });
  const outcome = (promise: Promise<unknown>) => promise.then(() => "ok", (error: { code?: string }) => error.code);

  it("records the named capabilities, lets another approver decide and audits both steps", async () => {
    const requested = await request("operator");
    expect(requested).toMatchObject({
      resourceType: "business_action", clientType: "operator_cli", status: "requested",
      scopes: offered.slice(0, 2), destinationPolicyRef: null,
    });
    const listed = { id: requested.id, resourceType: "business_action", clientType: "operator_cli", scopes: offered.slice(0, 2) };
    expect((await listApprovableMemberAgentConnections(workspaceId, members.admin.actor, now)).connections)
      .toContainEqual(expect.objectContaining({ ...listed, status: "requested" }));
    const approved = await decide("admin", requested.id);
    expect(approved).toMatchObject({ status: "approved", decidedByUserId: members.admin.actor.userId });
    expect(await listMyMemberAgentConnections(workspaceId, members.operator.actor.userId, now))
      .toContainEqual(expect.objectContaining({ ...listed, status: "approved" }));
    const row = await db.memberAgentConnection.findUniqueOrThrow({ where: { id: requested.id } });
    expect(row.status).toBe("action_approved");
    expect(row.claimDeadlineAt?.getTime()).toBe(now.getTime() + 30 * 86_400_000);
    const audits = await db.auditLog.findMany({ where: { targetId: requested.id }, orderBy: { createdAt: "asc" } });
    expect(audits.map((entry) => entry.actionType)).toEqual(["MEMBER_AGENT_CONNECTION_REQUESTED", "MEMBER_AGENT_CONNECTION_APPROVED"]);
    expect(JSON.parse(audits[1]?.payload ?? "{}")).toMatchObject({
      resourceType: "business_action", clientType: "operator_cli", scopes: offered.slice(0, 2), basis: "workspace_capability",
    });
    expect(await revokeMemberAgentConnection({ workspaceId, connectionId: requested.id, actor: members.operator.actor, now }))
      .toMatchObject({ status: "revoked" });
  });

  it("refuses a decision on one's own business request, owner included", async () => {
    for (const who of ["owner", "admin"] as const) {
      const own = await request(who);
      expect(await outcome(decide(who, own.id))).toBe("FORBIDDEN");
      expect(await outcome(decide(who, own.id, "reject"))).toBe("FORBIDDEN");
      expect((await db.memberAgentConnection.findUniqueOrThrow({ where: { id: own.id } })).status).toBe("action_requested");
      expect(await decide(who === "owner" ? "admin" : "owner", own.id)).toMatchObject({ status: "approved" });
    }
  });

  it("re-reads the approver's role inside the decision", async () => {
    const requested = await request("operator");
    await db.membership.update({ where: { id: members.admin.membershipId }, data: { role: WorkspaceRole.OPERATOR } });
    try {
      expect(await outcome(decide("admin", requested.id))).toBe("FORBIDDEN");
    } finally {
      await db.membership.update({ where: { id: members.admin.membershipId }, data: { role: WorkspaceRole.ADMIN } });
    }
    expect(await decide("admin", requested.id, "reject")).toMatchObject({ status: "rejected" });
  });

  it("admits only the operator terminal to business actions, at request and at approval", async () => {
    for (const clientType of MEMBER_MCP_CLIENT_TYPES) {
      expect(await outcome(request("operator", { clientType })), clientType).toBe("CLIENT_NOT_APPROVED");
    }
    for (const other of [
      { resourceType: "shared_business_read", scopeIds: ["identity.read"] },
      { resourceType: "member_collaboration", scopeIds: undefined },
    ]) expect(await outcome(request("operator", other))).toBe("CLIENT_NOT_APPROVED");
    // Rows the request path can no longer produce, as left by an older binary or a direct write.
    const base = {
      workspaceId, userId: members.operator.actor.userId, membershipId: members.operator.membershipId,
      deviceLabel: "Fixture row", requestedAt: now,
    };
    const aiOnBusiness = await Promise.all(MEMBER_MCP_CLIENT_TYPES.map((clientType) => db.memberAgentConnection.create({ data: {
      ...base, clientType, deviceRef: `device:${clientType}-on-business-${suffix}`, resourceType: "business_action",
      scopesJson: JSON.stringify(offered.slice(0, 1)), status: "action_requested",
    } })));
    const terminalOnShared = await db.memberAgentConnection.create({ data: {
      ...base, clientType: "operator_cli", deviceRef: `device:terminal-on-shared-${suffix}`, resourceType: "shared_business_read",
      destinationPolicyRef: "fixture.managed.v1", scopesJson: JSON.stringify(["identity.read"]), status: "shared_requested",
    } });
    for (const row of [...aiOnBusiness, terminalOnShared]) {
      expect(await outcome(decide("admin", row.id)), row.clientType).toBe("CLIENT_NOT_APPROVED");
    }
    const ids = [...aiOnBusiness.map((row) => row.id), terminalOnShared.id];
    for (const id of ids) {
      expect((await db.memberAgentConnection.findUniqueOrThrow({ where: { id } })).decidedAt).toBeNull();
    }
    // Directly written fixture rows; they would otherwise count against the member's open requests.
    await db.memberAgentConnection.deleteMany({ where: { id: { in: ids } } });
  });

  it("stores and reads back 512 approved capabilities of 80 characters from a 1024-capability workspace list", async () => {
    // Letters only (capability IDs take no digits), each padded to 80 characters.
    const letters = (n: number): string => (n < 26 ? "" : letters(Math.floor(n / 26))) + String.fromCharCode(97 + (n % 26));
    const ids = Array.from({ length: 1024 }, (_, index) => {
      const tail = `.${letters(index)}`;
      return `fixture.${"x".repeat(80 - "fixture.".length - tail.length)}${tail}`;
    });
    await db.workspace.update({ where: { id: workspaceId }, data: {
      featureFlagsJson: JSON.stringify({ ...flags, businessActionCapabilities: ids }),
    } });
    try {
      const requested = await request("operator", { scopeIds: ids.slice(0, 512) });
      expect(await decide("admin", requested.id)).toMatchObject({ status: "approved" });
      const row = await db.memberAgentConnection.findUniqueOrThrow({ where: { id: requested.id } });
      expect(row.scopesJson.length).toBe(512 * 83 + 1);
      expect(JSON.parse(row.scopesJson)).toEqual(ids.slice(0, 512));
      expect(await listMyMemberAgentConnections(workspaceId, members.operator.actor.userId, now))
        .toContainEqual(expect.objectContaining({ id: requested.id, status: "approved", scopes: ids.slice(0, 512) }));
      await revokeMemberAgentConnection({ workspaceId, connectionId: requested.id, actor: members.operator.actor, now });
    } finally {
      await db.workspace.update({ where: { id: workspaceId }, data: { featureFlagsJson: JSON.stringify(flags) } });
    }
  });

  it("keeps requests and approvals inside the offered capabilities and the deployment switch", async () => {
    expect(await outcome(request("operator", { scopeIds: ["fixture.record.delete"] }))).toBe("FORBIDDEN");
    expect(await outcome(request("operator", { scopeIds: ["fixture.*"] }))).toBe("INVALID_INPUT");
    expect(await outcome(request("operator", { includeWrite: true }))).toBe("INVALID_INPUT");
    const withdrawn = await request("operator");
    const switchedOff = await request("operator");
    await db.workspace.update({ where: { id: workspaceId }, data: {
      featureFlagsJson: JSON.stringify({ ...flags, businessActionCapabilities: offered.slice(1) }),
    } });
    try {
      expect(await outcome(decide("admin", withdrawn.id))).toBe("FORBIDDEN");
    } finally {
      await db.workspace.update({ where: { id: workspaceId }, data: { featureFlagsJson: JSON.stringify(flags) } });
    }
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
    try {
      expect(await outcome(request("operator"))).toBe("RUNTIME_DISABLED");
      expect(await outcome(decide("admin", switchedOff.id))).toBe("RUNTIME_DISABLED");
      // Closing stays possible while the channel is off.
      expect(await decide("admin", switchedOff.id, "reject")).toMatchObject({ status: "rejected" });
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
    }
    expect(await revokeMemberAgentConnection({ workspaceId, connectionId: withdrawn.id, actor: members.admin.actor, now }))
      .toMatchObject({ status: "revoked" });
  });
});
