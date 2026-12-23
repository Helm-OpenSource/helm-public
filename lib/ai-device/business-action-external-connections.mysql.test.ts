import { createHash, randomUUID } from "node:crypto";
import { MembershipStatus, WorkspaceRole } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AiAccessPage from "@/app/(workspace)/settings/ai-access/page";
import { GET as listConnections, POST as changeConnection } from "@/app/api/settings/member-agent-connections/route";
import { POST as confirmAction } from "@/app/api/settings/operator-device/confirmations/[confirmationRef]/route";
import { POST as pairDevice } from "@/app/api/settings/operator-device/route";
import { getSessionId } from "@/lib/auth/session";
import { ACTIVE_WORKSPACE_COOKIE, SESSION_ID_COOKIE } from "@/lib/auth/session-cookies";
import { db } from "@/lib/db";
import { __resetPackRegistryForTest, registerPackContributions } from "@/lib/extensions/registry-contract";
import {
  decideMemberAgentConnection, grantMemberApprover, listApprovableMemberAgentConnections, requestMemberAgentConnection,
} from "@/lib/member-mcp/connection-service";
import { BUSINESS_ACTION_EXTERNAL_APPROVAL_SCHEMA } from "./business-action-contract";
import { addBusinessMember, createBusinessWorkspace, databaseNow, enableBusinessActionChannel, type FixtureMember } from "./business-action.mysql-test-fixtures";

const cookie = vi.hoisted(() => ({ key: "", workspaceId: "" }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get(name: string) {
      if (name === SESSION_ID_COOKIE) return { value: cookie.key };
      if (name === ACTIVE_WORKSPACE_COOKIE) return { value: cookie.workspaceId };
    },
  }),
}));

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
if (process.env.HELM_EXTERNAL_STANDING_MYSQL_TEST === "1" && !databaseUrl) {
  throw new Error("External connection tests require an isolated MySQL URL.");
}
const mysql = databaseUrl ? describe.sequential : describe.skip;
const surface = "fixture-surface";
const alternate = "fixture-alternate";
const groupTag = "fixture-group";
const read = "fixture.record.read";
const update = "fixture.record.update";
const list = "fixture.record.list";
const issuer = "https://issuer.example.test";

function registerSurface(capabilities?: readonly string[], scope = surface) {
  registerPackContributions(scope, { externalMemberSurfaces: [{
    scope, landingPath: `/fixture/${scope}`, pathPrefixes: [`/fixture/${scope}`], businessActionCapabilities: capabilities,
  }] });
}

mysql("external member connection requests and decisions against MySQL", () => {
  let now: Date, workspaceId: string, external: FixtureMember, internal: FixtureMember, owner: FixtureMember;
  let admin: FixtureMember, delegate: FixtureMember;
  const requestBody = {
    action: "request", resourceType: "business_action", clientType: "operator_cli", deviceLabel: "Fixture terminal", scopeIds: [read, update],
  } as const;

  beforeEach(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel([]);
    now = await databaseNow();
    const suffix = randomUUID();
    workspaceId = await createBusinessWorkspace(`external-connection-${suffix}`, [read, update, list]);
    const member = (name: string, role: WorkspaceRole) => addBusinessMember(workspaceId, `${name}-${suffix}@example.test`, role, now);
    [external, internal, owner, admin, delegate] = await Promise.all([
      member("external", WorkspaceRole.MEMBER), member("internal", WorkspaceRole.MEMBER), member("owner", WorkspaceRole.OWNER),
      member("admin", WorkspaceRole.ADMIN), member("delegate", WorkspaceRole.OPERATOR),
    ]);
    await changeMember({ accessScope: surface, groupTag });
    await db.membership.update({ where: { id: internal.membershipId }, data: { groupTag } });
    cookie.workspaceId = workspaceId;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    __resetPackRegistryForTest();
  });
  afterAll(() => db.$disconnect());

  const changeMember = (data: Parameters<typeof db.membership.update>[0]["data"]) =>
    db.membership.update({ where: { id: external.membershipId }, data });
  const setOffered = (businessActionCapabilities: readonly string[]) => db.workspace.update({
    where: { id: workspaceId },
    data: { featureFlagsJson: JSON.stringify({
      memberMcp: true, memberMcpApprovedClients: ["codex"],
      sharedBusinessAiAccess: true, sharedBusinessAiDestinationPolicies: { codex: "fixture.read" },
      businessActionAccess: true, businessActionCapabilities,
    }) },
  });

  async function signIn(member: FixtureMember) {
    cookie.key = randomUUID();
    return db.authSession.create({ data: {
      userId: member.actor.userId, activeWorkspaceId: workspaceId, providerType: "PASSWORD",
      sessionKeyHash: createHash("sha256").update(cookie.key).digest("hex"), expiresAt: new Date(now.getTime() + 3_600_000),
    } });
  }

  const request = (member: FixtureMember, overrides: Partial<Parameters<typeof requestMemberAgentConnection>[0]> = {}) =>
    requestMemberAgentConnection({ ...requestBody, ...member, now, ...overrides });

  // An extension resolves the session on its own surface and supplies its
  // server-owned surface name and the membership seated in that session.
  async function requestFromSurface() {
    const sessionId = await getSessionId({ externalMemberSurface: surface });
    if (!sessionId) throw new Error("The fixture member must authenticate on the registered surface.");
    const session = await db.authSession.findUniqueOrThrow({ where: { id: sessionId } });
    if (!session.activeWorkspaceId) throw new Error("Expected a workspace-bound fixture session.");
    const membership = await db.membership.findUniqueOrThrow({
      where: { workspaceId_userId: { workspaceId: session.activeWorkspaceId, userId: session.userId } }, include: { user: true },
    });
    return request({
      workspaceId: membership.workspaceId, membershipId: membership.id,
      actor: { userId: membership.userId, name: membership.user.name, role: membership.role, membershipActive: membership.status === "ACTIVE" },
    }, { externalMemberSurface: surface });
  }

  const decide = (member: FixtureMember, connectionId: string, decision: "approve" | "reject" = "approve") =>
    decideMemberAgentConnection({ workspaceId, connectionId, actor: member.actor, decision, now });
  const stored = (id: string) => db.memberAgentConnection.findUniqueOrThrow({ where: { id } });
  const audits = (id: string) => db.auditLog.findMany({ where: { targetId: id }, orderBy: { createdAt: "asc" } });

  function post(path: string, body: object) {
    return new Request(issuer + path, {
      method: "POST", headers: { origin: issuer, "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: JSON.stringify(body),
    });
  }

  it("approves exactly the opted-in request once, through the existing approval API, with an atomic audit", async () => {
    registerSurface([read, update, list]);
    const session = await signIn(external);
    expect(await getSessionId()).toBeNull();
    expect(await getSessionId({ externalMemberSurface: alternate })).toBeNull();
    expect(await getSessionId({ externalMemberSurface: surface })).toBe(session.id);
    const row = await requestFromSurface();
    expect(row).toMatchObject({ status: "requested", scopes: [read, update] });
    const pending = await stored(row.id);
    expect(JSON.parse(pending.scopesJson)).toEqual({
      schema: BUSINESS_ACTION_EXTERNAL_APPROVAL_SCHEMA, externalScope: surface, capabilities: [read, update],
    });
    await signIn(admin);
    const queue = await (await listConnections()).json();
    expect(queue.approvable.connections).toEqual([
      expect.objectContaining({ id: row.id, scopes: [read, update], externalMemberScope: surface }),
    ]);
    const body = { action: "approve", connectionId: row.id };
    expect((await changeConnection(post("/api/settings/member-agent-connections", body))).status).toBe(200);
    await expect(decide(owner, row.id)).rejects.toMatchObject({ code: "STATE_CONFLICT" });
    expect(await stored(row.id)).toMatchObject({ status: "action_approved", scopesJson: pending.scopesJson, version: pending.version + 1 });
    const entries = await audits(row.id);
    expect(entries.map(entry => entry.actionType)).toEqual(["MEMBER_AGENT_CONNECTION_REQUESTED", "MEMBER_AGENT_CONNECTION_APPROVED"]);
    expect(entries.map(entry => JSON.parse(entry.payload ?? "{}"))).toEqual([
      expect.objectContaining({ scopes: [read, update], externalMemberScope: surface }),
      expect.objectContaining({ scopes: [read, update], externalMemberScope: surface, basis: "workspace_capability" }),
    ]);
    expect(await db.aiDeviceGrant.count({ where: { connectionId: row.id } })).toBe(0);
  });

  it("checks additional external eligibility in the connection request transaction", async () => {
    registerSurface([read, update]);
    const application = { ...requestBody, ...external, externalMemberSurface: surface, now };
    await db.membership.update({ where: { id: external.membershipId }, data: { groupTag: null } });
    const before = await db.auditLog.count({ where: { workspaceId } });
    await expect(requestMemberAgentConnection(application, async (tx) => {
      expect(tx).not.toBe(db);
      const membership = await tx.membership.findUniqueOrThrow({
        where: { id: external.membershipId }, select: { groupTag: true },
      });
      return membership.groupTag === groupTag;
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await db.memberAgentConnection.count({ where: { workspaceId } })).toBe(0);
    expect(await db.auditLog.count({ where: { workspaceId } })).toBe(before);
    const row = await requestMemberAgentConnection(application, async () => true);
    expect(row).toMatchObject({ status: "requested" });
    expect(await db.aiDeviceGrant.count({ where: { connectionId: row.id } })).toBe(0);
  });

  it("keeps the internal capability catalog requestable after a member leaves an external surface", async () => {
    const approvedScope = "platform.blocker.list", pendingScope = "platform.commitment.list";
    registerSurface([approvedScope, pendingScope]);
    await setOffered([approvedScope, pendingScope]);
    const originalMember = await db.membership.findUniqueOrThrow({ where: { id: external.membershipId } });
    const onSurface = { externalMemberSurface: surface };
    const approved = await request(external, { ...onSurface, scopeIds: [approvedScope] });
    await decide(admin, approved.id);
    const pending = await request(external, { ...onSurface, scopeIds: [pendingScope] });
    const priorRows = await Promise.all([stored(approved.id), stored(pending.id)]);

    const internalMember = await changeMember({ accessScope: null });
    expect(internalMember.id).toBe(originalMember.id);
    expect(internalMember.joinedAt).toEqual(originalMember.joinedAt);
    await signIn(external);
    const catalog = async () => {
      const response = await listConnections();
      expect(response.status).toBe(200);
      return (await response.json()).capabilityCatalog.business.map(({ id, state }: { id: string; state: string }) => [id, state]);
    };
    expect(await catalog()).toEqual([[approvedScope, "unapproved"], [pendingScope, "unapproved"]]);

    const internalRequest = await changeConnection(post("/api/settings/member-agent-connections", {
      ...requestBody, scopeIds: [approvedScope],
    }));
    expect(internalRequest.ok).toBe(true);
    expect(await catalog()).toEqual([[approvedScope, "pending"], [pendingScope, "unapproved"]]);

    const added = await db.memberAgentConnection.findFirstOrThrow({
      where: { membershipId: originalMember.id, id: { notIn: [approved.id, pending.id] } },
    });
    await decide(admin, added.id);
    expect(await catalog()).toEqual([[approvedScope, "approved"], [pendingScope, "unapproved"]]);
    expect(await Promise.all([stored(approved.id), stored(pending.id)])).toEqual(priorRows);
  });

  it("commits one approval and one approval audit when workspace approvers compete", async () => {
    registerSurface([read, update]);
    await signIn(external);
    const { id } = await requestFromSurface();
    const decisions = await Promise.allSettled([decide(owner, id), decide(admin, id)]);
    expect(decisions.filter(result => result.status === "fulfilled")).toEqual([
      expect.objectContaining({ value: expect.objectContaining({ status: "approved" }) }),
    ]);
    expect(decisions.filter(result => result.status === "rejected")).toEqual([
      expect.objectContaining({ reason: expect.objectContaining({ code: "STATE_CONFLICT" }) }),
    ]);
    expect((await audits(id)).filter(entry => entry.actionType === "MEMBER_AGENT_CONNECTION_APPROVED")).toHaveLength(1);
  });

  it("refuses unknown, unconfigured, mismatched and over-broad requests without writing a connection", async () => {
    const denied = { code: "FORBIDDEN" };
    const optIn = { externalMemberSurface: surface };
    await expect(request(external, optIn)).rejects.toMatchObject(denied);
    registerSurface();
    await expect(request(external, optIn)).rejects.toMatchObject(denied);
    __resetPackRegistryForTest();
    registerSurface([read, update]);
    registerSurface([read, update], alternate);
    await setOffered([read, update, list]);
    await expect(request(internal, optIn)).rejects.toMatchObject(denied);
    for (const overrides of [
      {}, { externalMemberSurface: alternate }, { ...optIn, membershipId: internal.membershipId },
      { ...optIn, scopeIds: [read, list] }, { ...optIn, resourceType: "shared_business_read", clientType: "codex", scopeIds: ["identity.read"] },
      { ...optIn, resourceType: "member_collaboration", clientType: "codex", scopeIds: undefined },
    ] satisfies Partial<Parameters<typeof requestMemberAgentConnection>[0]>[]) {
      await expect(request(external, overrides)).rejects.toMatchObject(denied);
    }
    await changeMember({ status: MembershipStatus.INACTIVE });
    await expect(request(external, optIn)).rejects.toMatchObject(denied);
    await changeMember({ status: MembershipStatus.ACTIVE });
    await db.workspace.update({ where: { id: workspaceId }, data: { status: "SUSPENDED" } });
    await expect(request(external, optIn)).rejects.toMatchObject(denied);
    await db.workspace.update({ where: { id: workspaceId }, data: { status: "ACTIVE" } });
    await setOffered([read, list]);
    await expect(request(external, optIn)).rejects.toMatchObject(denied);
    await setOffered([read, update]);
    await changeMember({ accessScope: null });
    await expect(request(external, optIn)).rejects.toMatchObject(denied);
    expect(await db.memberAgentConnection.count({ where: { workspaceId } })).toBe(0);
    expect(await db.auditLog.count({ where: { workspaceId, targetType: "MemberAgentConnection" } })).toBe(0);
  });

  it("preserves delegated internal approval while denying external targets and external approvers", async () => {
    registerSurface([read, update]);
    await grantMemberApprover({ workspaceId, actor: owner.actor, approverUserId: delegate.actor.userId, groupTag, now });
    await signIn(external);
    const ext = await requestFromSurface();
    const ordinary = await request(internal);
    expect(await listApprovableMemberAgentConnections(workspaceId, delegate.actor, now)).toMatchObject({
      scope: "group", connections: [expect.objectContaining({ id: ordinary.id, externalMemberScope: null })],
    });
    for (const decision of ["approve", "reject"] as const) {
      await expect(decide(delegate, ext.id, decision)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(decide(external, ext.id, decision)).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    await changeMember({ role: WorkspaceRole.ADMIN });
    await expect(decide(external, ordinary.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(decide(delegate, ordinary.id)).resolves.toMatchObject({ status: "approved" });
    expect((await stored(ext.id)).status).toBe("action_requested");
    expect(await audits(ext.id)).toHaveLength(1);
    await changeMember({ accessScope: null, role: WorkspaceRole.MEMBER });
    expect((await listApprovableMemberAgentConnections(workspaceId, delegate.actor, now)).connections.map(row => row.id)).toEqual([ordinary.id]);
    await expect(decide(delegate, ext.id, "reject")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(decide(owner, ext.id, "reject")).resolves.toMatchObject({ status: "rejected" });
  });

  it("refuses membership or policy drift without changing state, approval capabilities or the audit", async () => {
    await signIn(external);
    registerSurface([read, update]);
    registerSurface([read, update], alternate);
    const externalRequest = await requestFromSurface();
    const internalRequest = await request(internal);
    const original = await stored(externalRequest.id);
    for (const changed of [
      { accessScope: alternate }, { accessScope: null }, { accessScope: surface, status: MembershipStatus.INACTIVE },
      { status: MembershipStatus.ACTIVE, joinedAt: new Date(now.getTime() + 1000) },
    ]) {
      await changeMember(changed);
      await expect(decide(admin, original.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await stored(original.id)).toMatchObject({ status: original.status, version: original.version, scopesJson: original.scopesJson, decidedAt: null });
    }
    await changeMember({ joinedAt: now });
    await db.membership.update({ where: { id: internal.membershipId }, data: { accessScope: surface } });
    await expect(decide(owner, internalRequest.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    __resetPackRegistryForTest();
    await expect(decide(admin, original.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    registerSurface([read, list]);
    await expect(decide(admin, original.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    __resetPackRegistryForTest();
    registerSurface([read, update, list]);
    await setOffered([read, list]);
    await expect(decide(admin, original.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await stored(original.id)).toMatchObject({ status: original.status, version: original.version, scopesJson: original.scopesJson, decidedAt: null });
    expect(await audits(original.id)).toHaveLength(1);
    expect(await audits(internalRequest.id)).toHaveLength(1);
    await expect(decide(admin, original.id, "reject")).resolves.toMatchObject({ status: "rejected" });
  });

  it("keeps Core pages and public confirmation entries closed and rejects any HTTP surface override", async () => {
    registerSurface([read, update]);
    await signIn(external);
    expect(await getSessionId({ externalMemberSurface: surface })).not.toBeNull();
    const redirect = { digest: expect.stringContaining(`/fixture/${surface}`) };
    await expect(AiAccessPage()).rejects.toMatchObject(redirect);
    await expect(listConnections()).rejects.toMatchObject(redirect);
    const requestPath = "/api/settings/member-agent-connections";
    await expect(changeConnection(post(requestPath, requestBody))).rejects.toMatchObject(redirect);
    expect((await pairDevice(post("/api/settings/operator-device", { action: "lookup" }))).status).toBe(401);
    const deniedConfirmation = await confirmAction(post("/api/settings/operator-device/confirmations/fixture-ref", { kind: "confirm" }), {
      params: Promise.resolve({ confirmationRef: "fixture-ref" }),
    });
    expect(deniedConfirmation.status).toBe(404);
    expect(await deniedConfirmation.text()).toBe("");
    await signIn(owner);
    const invalid = await changeConnection(post(requestPath, { ...requestBody, externalMemberSurface: surface }));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: "INVALID_INPUT" });
    expect(await db.memberAgentConnection.count({ where: { workspaceId } })).toBe(0);
  });
});
