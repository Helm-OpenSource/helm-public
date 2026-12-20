import { randomBytes, randomUUID } from "node:crypto";
import { MembershipStatus, WorkspaceRole } from "@prisma/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "@/lib/auth/formal-auth";
import { db } from "@/lib/db";
import { __resetPackRegistryForTest, getRegisteredExternalMemberSurface, registerPackContributions, type ExternalMemberSurfaceContribution } from "@/lib/extensions/registry-contract";
import { decideMemberAgentConnection, requestMemberAgentConnection, revokeMemberAgentConnection, serializeMemberAgentConnection } from "@/lib/member-mcp/connection-service";
import { loadMemberContext } from "@/lib/seat-device/store-authorize";
import { bindAiDevicePairing, lookupAiDevicePairing } from "./binding";
import { resolveBusinessActionCaller } from "./business-action-caller";
import { BUSINESS_ACTION_EXTERNAL_APPROVAL_SCHEMA, readBusinessActionConfig } from "./business-action-contract";
import {
  bindBusinessActionPairing, claimBusinessActionDevice, classifyBusinessActionAccessToken,
  lookupBusinessActionPairing, readBusinessActionStanding, refreshBusinessActionDevice, requestBusinessActionPairing, revokeBusinessActionsOfDepartedMemberInTx,
} from "./business-action-device";
import { addBusinessMember, businessRequest, createBusinessWorkspace, databaseNow, enableBusinessActionChannel, type FixtureMember } from "./business-action.mysql-test-fixtures";
import { claimAiDevice, readAiDeviceIdentity } from "./grants";
import { requestAiDevicePairing } from "./pairing";

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
if (process.env.HELM_EXTERNAL_STANDING_MYSQL_TEST === "1" && !databaseUrl) {
  throw new Error("External standing tests require an isolated MySQL URL.");
}
const mysql = databaseUrl ? describe.sequential : describe.skip;
const surface = "fixture-surface";
const alternateSurface = "fixture-alternate";
const route = "fixture/records:GET";
const read = "fixture.record.read";
const update = "fixture.record.update";
const list = "fixture.record.list";
const archive = "fixture.record.archive";
const offered = [read, update, list, archive];
const password = `Fixture-${randomUUID()}`;

function registerSurface(
  capabilities?: readonly string[],
  scope = surface,
  check?: NonNullable<ExternalMemberSurfaceContribution["guardedBusinessActionCredential"]>["check"],
) {
  registerPackContributions(`fixture-pack-${scope}`, { externalMemberSurfaces: [{
    scope, landingPath: `/fixture-ext/${scope}`, pathPrefixes: [`/fixture-ext/${scope}`],
    ...(check && capabilities ? { guardedBusinessActionCredential: { capabilities, check } } : { businessActionCapabilities: capabilities }),
  }] });
}

mysql("external member business action standing against MySQL", () => {
  let now: Date, operator: FixtureMember, approver: FixtureMember, workspaceId: string, authSessionId: string;
  let sourceBucket = 0;
  const pairingSource = () => `198.18.${++sourceBucket}.7`;

  beforeEach(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel([route]);
    vi.stubEnv("HELM_SHARED_AI_DEVICE_ENABLED", "true");
    vi.stubEnv("HELM_SHARED_AI_DEVICE_RESOURCE", "https://site.example.test/mcp");
    vi.stubEnv("HELM_SHARED_AI_INTROSPECTION_SECRET", randomBytes(32).toString("base64url"));
    vi.stubEnv("HELM_SEAT_DEVICE_AUTH_ENABLED", "true");
    now = await databaseNow();
    const suffix = randomUUID();
    workspaceId = await createBusinessWorkspace(`fixture-external-${suffix}`, offered);
    await setOffered(offered);
    operator = await addBusinessMember(workspaceId, `operator-${suffix}@example.test`, WorkspaceRole.OPERATOR, now);
    approver = await addBusinessMember(workspaceId, `approver-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    await db.user.update({ where: { id: operator.actor.userId }, data: { passwordHash: hashPassword(password), passwordSetAt: now } });
    authSessionId = (await db.authSession.create({ data: {
      userId: operator.actor.userId, activeWorkspaceId: workspaceId, providerType: "PASSWORD",
      sessionKeyHash: randomUUID(), expiresAt: at(3600),
    } })).id;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    __resetPackRegistryForTest();
  });
  afterAll(() => db.$disconnect());

  const at = (seconds: number) => new Date(now.getTime() + 1000 * seconds);
  const classifyOnSurface = (token: string, seconds = 3) =>
    classifyBusinessActionAccessToken(token, { now: at(seconds), externalScope: surface });
  const setOffered = (businessActionCapabilities: readonly string[]) => db.workspace.update({
    where: { id: workspaceId }, data: { featureFlagsJson: JSON.stringify({
      memberMcp: true, memberMcpApprovedClients: ["codex"],
      businessActionAccess: true, businessActionCapabilities, seatDesktop: true,
      sharedBusinessAiAccess: true, sharedBusinessAiDestinationPolicies: { codex: "fixture.managed.v1" },
    }) },
  });
  const setScope = (accessScope: string | null) => db.membership.update({ where: { id: operator.membershipId }, data: { accessScope } });

  async function approve(resourceType: "business_action" | "shared_business_read" = "business_action") {
    const shared = resourceType === "shared_business_read";
    const requested = await requestMemberAgentConnection({
      workspaceId, membershipId: operator.membershipId, actor: operator.actor, resourceType,
      clientType: shared ? "codex" : "operator_cli", deviceLabel: "Fixture terminal",
      scopeIds: shared ? ["identity.read"] : [read, update, list], now,
    });
    await decideMemberAgentConnection({ workspaceId, connectionId: requested.id, actor: approver.actor, decision: "approve", now });
    return requested.id;
  }

  // Only a later, authorized external approval writer may persist this shape.
  // These tests create that intended fixture directly after exercising the old writer.
  async function approveExternalFixture() {
    const id = await approve();
    await db.memberAgentConnection.update({ where: { id }, data: { scopesJson: JSON.stringify({
      schema: BUSINESS_ACTION_EXTERNAL_APPROVAL_SCHEMA, externalScope: surface, capabilities: [read, update, list],
    }), version: { increment: 1 } } });
    await setScope(surface);
    return id;
  }

  function pairingInput(connectionId: string, userCode: string) {
    return { authSessionId, userId: operator.actor.userId, workspaceId, connectionId, userCode, now: at(1), source: null };
  }

  async function lookup(connectionId: string) {
    const pair = await requestBusinessActionPairing({ deviceLabel: "Fixture laptop", source: pairingSource(), now });
    const input = pairingInput(connectionId, pair.userCode);
    return { pair, input, preview: await lookupBusinessActionPairing(input) };
  }

  async function bind(connectionId: string) {
    const { pair, input, preview } = await lookup(connectionId);
    await bindBusinessActionPairing({ ...input, pairingId: preview.pairingId, password });
    return { pair, preview };
  }

  async function claim(connectionId: string) {
    const { pair, preview } = await bind(connectionId);
    const result = await claimBusinessActionDevice(pair.pollSecret, at(2));
    if (result.status !== "claimed") throw new Error("Expected a fixture grant.");
    return { ...result, preview };
  }

  it("keeps legacy approvals internal even after the member acquires a registered external scope", async () => {
    const id = await approve();
    const grant = await claim(id);
    expect(await classifyBusinessActionAccessToken(grant.accessToken, { now: at(3) })).toMatchObject({ ok: true, externalScope: null });
    registerSurface([read, update]);
    expect(await classifyOnSurface(grant.accessToken)).toEqual({ ok: false, code: "standing_lost" });
    await setScope(surface);
    await expect(lookup(id)).rejects.toMatchObject({ code: "forbidden" });
    expect(await classifyBusinessActionAccessToken(grant.accessToken, { now: at(3) })).toEqual({ ok: false, code: "standing_lost" });
    expect(await refreshBusinessActionDevice(grant.refreshToken, at(3))).toBeNull();
  });

  it("binds, claims and refreshes only the live intersection while Core routes still refuse", async () => {
    const id = await approveExternalFixture();
    registerSurface([read, update, archive]);
    await setOffered([read, list, archive]);
    const { preview, ...grant } = await claim(id);
    expect(preview.scopes).toEqual([read]);
    expect(preview).not.toHaveProperty("externalScope");
    expect(grant.identity.scopes).toEqual([read]);
    expect(grant.identity).not.toHaveProperty("externalScope");
    const row = await db.memberAgentConnection.findUniqueOrThrow({ where: { id } });
    const receipt = serializeMemberAgentConnection(row, now);
    expect(receipt).toMatchObject({ scopes: [read, update, list], destinationPolicyRef: null });
    expect(receipt).not.toHaveProperty("externalScope");
    expect(receipt).not.toHaveProperty("scopesJson");
    const refused = { ok: false, code: "standing_lost" };
    registerSurface([read], alternateSurface);
    expect(await classifyBusinessActionAccessToken(grant.accessToken, { now: at(3) })).toEqual(refused);
    expect(await classifyBusinessActionAccessToken(grant.accessToken, { now: at(3), externalScope: alternateSurface })).toEqual(refused);
    const config = readBusinessActionConfig();
    if (!config) throw new Error("Expected a fixture channel.");
    await db.$transaction(async tx => {
      expect(await readBusinessActionStanding(tx, row, config.audience, at(3))).toBeNull();
      expect(await classifyBusinessActionAccessToken(grant.accessToken, { client: tx, now: at(3) })).toEqual(refused);
      expect(await classifyBusinessActionAccessToken(grant.accessToken, { client: tx, now: at(3), externalScope: surface })).toMatchObject({
        ok: true, externalScope: surface, scopes: [read],
      });
    });
    const denied = await resolveBusinessActionCaller(
      businessRequest("https://site.example.test/api/fixture/records", grant.accessToken), route, { table: { [route]: read } },
    );
    expect(denied).toMatchObject({ kind: "refused", response: { status: 401 } });
    const rotated = await refreshBusinessActionDevice(grant.refreshToken, at(3));
    expect(rotated?.identity.scopes).toEqual([read]);
    expect(rotated?.identity).not.toHaveProperty("externalScope");
  });

  it("requires opt-in even for the correctly bound member scope", async () => {
    const id = await approveExternalFixture();
    await expect(lookup(id)).rejects.toMatchObject({ code: "forbidden" });
    registerSurface();
    await expect(lookup(id)).rejects.toMatchObject({ code: "forbidden" });
    __resetPackRegistryForTest();
    registerSurface([archive]);
    await expect(lookup(id)).rejects.toMatchObject({ code: "forbidden" });
    __resetPackRegistryForTest();
    registerSurface([read]);
    const { pair } = await bind(id);
    __resetPackRegistryForTest();
    await expect(claimBusinessActionDevice(pair.pollSecret, at(2))).resolves.toEqual({ status: "expired" });
    expect(await db.aiDeviceGrant.count({ where: { connectionId: id } })).toBe(0);
  });

  it("checks current extension eligibility when issuing or renewing a credential", async () => {
    const id = await approveExternalFixture();
    const where = { id: operator.membershipId };
    const check: NonNullable<ExternalMemberSurfaceContribution["guardedBusinessActionCredential"]>["check"] = async (tx, subject) => {
      expect(tx).not.toBe(db);
      expect(subject).toEqual({ workspaceId, membershipId: operator.membershipId, userId: operator.actor.userId });
      const membership = await tx.membership.findUniqueOrThrow({ where: { id: subject.membershipId }, select: { groupTag: true } });
      return membership.groupTag === "eligible-fixture";
    };
    registerSurface([read], surface, check);
    const { pair } = await bind(id);
    expect(await claimBusinessActionDevice(pair.pollSecret, at(2))).toEqual({ status: "expired" });
    expect(await db.aiDeviceGrant.count({ where: { connectionId: id } })).toBe(0);

    await db.membership.update({ where, data: { groupTag: "eligible-fixture" } });
    const grant = await claim(id);
    const renewed = await refreshBusinessActionDevice(grant.refreshToken, at(3));
    if (!renewed) throw new Error("Expected a renewed fixture credential.");
    const before = await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: id } });
    await db.membership.update({ where, data: { groupTag: null } });
    expect(await refreshBusinessActionDevice(renewed.refreshToken, at(14))).toBeNull();
    expect(await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: id } })).toEqual(before);
  });

  it("keeps the browser surface available when the guarded offer is invalid", async () => {
    const id = await approveExternalFixture();
    const prefix = `/fixture-ext/${surface}`;
    const paths = { scope: surface, landingPath: prefix, pathPrefixes: [prefix] };
    for (const contribution of [
      { ...paths, guardedBusinessActionCredential: { capabilities: [read] } },
      { ...paths, businessActionCapabilities: [read], guardedBusinessActionCredential: { capabilities: [read], check: async () => true } },
    ]) {
      __resetPackRegistryForTest();
      registerPackContributions("fixture-pack", { externalMemberSurfaces: [contribution as ExternalMemberSurfaceContribution] });
      expect(getRegisteredExternalMemberSurface(surface)).toEqual(paths);
      await expect(lookup(id)).rejects.toMatchObject({ code: "forbidden" });
    }
  });

  it("removes narrowed capabilities on the next read and refuses an empty intersection", async () => {
    const id = await approveExternalFixture();
    registerSurface([read, update]);
    const grant = await claim(id);
    expect(grant.identity.scopes).toEqual([read, update]);
    // Replace the process registration to represent a new deployment declaration.
    __resetPackRegistryForTest();
    registerSurface([update]);
    expect(await classifyOnSurface(grant.accessToken)).toMatchObject({ ok: true, scopes: [update] });
    const rotated = await refreshBusinessActionDevice(grant.refreshToken, at(3));
    if (!rotated) throw new Error("Expected a narrowed fixture grant.");
    expect(rotated.identity.scopes).toEqual([update]);
    await setOffered([read, list]);
    expect(await classifyOnSurface(rotated.accessToken, 4)).toEqual({ ok: false, code: "standing_lost" });
    expect(await refreshBusinessActionDevice(rotated.refreshToken, at(14))).toBeNull();
    await setOffered(offered);
    __resetPackRegistryForTest();
    expect(await classifyOnSurface(rotated.accessToken, 4)).toEqual({ ok: false, code: "standing_lost" });
    expect(await refreshBusinessActionDevice(rotated.refreshToken, at(14))).toBeNull();
  });

  it("never converts an external approval into an internal one or another registered scope", async () => {
    const id = await approveExternalFixture();
    registerSurface([read]);
    registerSurface([read], alternateSurface);
    const grant = await claim(id);
    for (const changed of [null, alternateSurface]) {
      await setScope(changed);
      await expect(lookup(id)).rejects.toMatchObject({ code: "forbidden" });
      expect(await classifyOnSurface(grant.accessToken)).toEqual({ ok: false, code: "standing_lost" });
      expect(await refreshBusinessActionDevice(grant.refreshToken, at(3))).toBeNull();
    }
  });

  it("revokes external approvals on departure and does not restore them on re-entry", async () => {
    const id = await approveExternalFixture();
    registerSurface([read]);
    const grant = await claim(id);
    const where = { id: operator.membershipId };
    const revoked = await db.$transaction(async tx => {
      await tx.membership.update({ where, data: { status: MembershipStatus.INACTIVE } });
      return revokeBusinessActionsOfDepartedMemberInTx(tx, {
        workspaceId, userId: operator.actor.userId, now: at(4),
        by: { userId: approver.actor.userId, name: approver.actor.name },
      });
    });
    expect(revoked).toBe(1);
    expect((await db.memberAgentConnection.findUniqueOrThrow({ where: { id } })).status).toBe("revoked");
    await db.membership.update({ where, data: { status: MembershipStatus.ACTIVE, joinedAt: at(5) } });
    expect(await classifyOnSurface(grant.accessToken, 6)).toEqual({ ok: false, code: "credential_revoked" });
    expect(await refreshBusinessActionDevice(grant.refreshToken, at(6))).toBeNull();
  });

  it("permanently closes standing when the external member withdraws their connection", async () => {
    const id = await approveExternalFixture();
    registerSurface([read]);
    const grant = await claim(id);
    await revokeMemberAgentConnection({ workspaceId, connectionId: id, actor: operator.actor, now: at(4) });
    expect(await classifyOnSurface(grant.accessToken, 5)).toEqual({ ok: false, code: "credential_revoked" });
    expect(await refreshBusinessActionDevice(grant.refreshToken, at(5))).toBeNull();
    await expect(lookup(id)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("still refuses external members on the shared-read and seat device families", async () => {
    const id = await approve("shared_business_read");
    const pair = await requestAiDevicePairing({ clientType: "codex", deviceLabel: "Fixture desktop", source: pairingSource(), now });
    const input = pairingInput(id, pair.userCode);
    const preview = await lookupAiDevicePairing(input);
    await bindAiDevicePairing({ ...input, pairingId: preview.pairingId, password });
    const issued = await claimAiDevice(pair.pollSecret, at(2));
    if (issued.status !== "claimed") throw new Error("Expected a fixture shared-read grant.");
    expect(await readAiDeviceIdentity(issued.accessToken, at(3))).toMatchObject({ connectionId: id });
    expect(await loadMemberContext(authSessionId, operator.actor.userId, at(3))).toMatchObject({ membershipId: operator.membershipId });
    registerSurface([read]);
    await setScope(surface);
    expect(await readAiDeviceIdentity(issued.accessToken, at(3))).toBeNull();
    await expect(loadMemberContext(authSessionId, operator.actor.userId, at(3))).rejects.toMatchObject({ code: "forbidden" });
  });
});
