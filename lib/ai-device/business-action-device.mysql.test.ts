import { MembershipStatus, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/formal-auth";
import {
  decideMemberAgentConnection,
  requestMemberAgentConnection,
  revokeMemberAgentConnection,
  type MemberMcpActor,
} from "@/lib/member-mcp/connection-service";
import { lookupAiDevicePairing } from "./binding";
import {
  bindBusinessActionPairing,
  claimBusinessActionDevice,
  lookupBusinessActionPairing,
  rejectBusinessActionPairing,
  requestBusinessActionPairing,
} from "./business-action-device";
import { digestAiDeviceSecret } from "./device-contract";
import { requestAiDevicePairing } from "./pairing";

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const mysql = databaseUrl ? describe.sequential : describe.skip;
const now = new Date("2026-12-10T08:00:00.000Z");
const at = (seconds: number) => new Date(now.getTime() + seconds * 1000);
const issuer = "https://issuer.example.test";
const audience = "https://site.example.test/business-actions";
const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
const fixturePassword = "FIXTURE_DEVICE_PASSWORD_PLACEHOLDER";
const offered = ["fixture.record.read", "fixture.record-change.submit", "fixture.record.approve"];
const flags = {
  memberMcp: true, memberMcpApprovedClients: ["codex"],
  sharedBusinessAiAccess: true, sharedBusinessAiDestinationPolicies: { codex: "fixture.managed.v1" },
  businessActionAccess: true, businessActionCapabilities: offered,
};

mysql("business action device pairing and claim", () => {
  let workspaceId: string;
  let member: MemberMcpActor;
  let approver: MemberMcpActor;
  let membershipId: string;
  let network = 0;

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
    vi.stubEnv("HELM_BUSINESS_ACTION_RESOURCE", audience);
    vi.stubEnv("HELM_SHARED_AI_DEVICE_ENABLED", "true");
    vi.stubEnv("HELM_SHARED_AI_DEVICE_RESOURCE", "https://site.example.test/mcp");
    vi.stubEnv("HELM_SHARED_AI_INTROSPECTION_SECRET", "a".repeat(43));
    vi.stubEnv("APP_URL", issuer);
    const workspace = await db.workspace.create({ data: {
      name: "Business device fixture", slug: `business-device-${suffix}`, featureFlagsJson: JSON.stringify(flags),
    } });
    workspaceId = workspace.id;
    const user = await db.user.create({ data: {
      name: "Fixture operator", email: `business-device-${suffix}@example.test`,
      passwordHash: hashPassword(fixturePassword), passwordSetAt: now,
    } });
    const admin = await db.user.create({ data: { name: "Fixture approver", email: `business-approver-${suffix}@example.test` } });
    membershipId = (await db.membership.create({
      data: { workspaceId, userId: user.id, status: MembershipStatus.ACTIVE, role: WorkspaceRole.OPERATOR },
    })).id;
    await db.membership.create({ data: { workspaceId, userId: admin.id, status: MembershipStatus.ACTIVE, role: WorkspaceRole.ADMIN } });
    member = { userId: user.id, name: user.name, role: WorkspaceRole.OPERATOR, membershipActive: true };
    approver = { userId: admin.id, name: admin.name, role: WorkspaceRole.ADMIN, membershipActive: true };
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  async function approved(resource: "business_action" | "shared_business_read" = "business_action") {
    const requested = await requestMemberAgentConnection(resource === "business_action"
      ? { workspaceId, membershipId, actor: member, clientType: "operator_cli", deviceLabel: "Fixture terminal",
        resourceType: resource, scopeIds: offered.slice(0, 2), now }
      : { workspaceId, membershipId, actor: member, clientType: "codex", deviceLabel: "Fixture AI client",
        resourceType: resource, scopeIds: ["identity.read"], now });
    await decideMemberAgentConnection({ workspaceId, connectionId: requested.id, actor: approver, decision: "approve", now });
    return db.memberAgentConnection.findUniqueOrThrow({ where: { id: requested.id } });
  }

  const pairAt = (when: Date) => requestBusinessActionPairing({ deviceLabel: "Fixture laptop", source: `198.19.${++network}.7`, now: when });

  // Isolates claim from the website step, which has its own test below.
  async function bound(connection: { id: string; version: number }, when = now) {
    const pair = await pairAt(when);
    const generations = {
      passwordSetAt: (await db.user.findUniqueOrThrow({ where: { id: member.userId } })).passwordSetAt,
      membershipJoinedAt: (await db.membership.findUniqueOrThrow({ where: { id: membershipId } })).joinedAt,
    };
    await db.aiDevicePairing.update({
      where: { pollDigest: digestAiDeviceSecret(pair.pollSecret) },
      data: { status: "bound", boundConnectionId: connection.id, boundVersion: connection.version, codeDigest: null, ...generations },
    });
    return pair;
  }

  async function passwordSession(label: string) {
    return db.authSession.create({ data: {
      userId: member.userId, activeWorkspaceId: workspaceId, providerType: "PASSWORD",
      sessionKeyHash: digestAiDeviceSecret(`${label}-${suffix}`), expiresAt: at(3600),
    } });
  }

  const outcome = <T>(promise: Promise<T>) => promise.then(
    (answer) => (answer && typeof answer === "object" && "status" in answer ? answer.status : "ok"),
    (error: { code?: string }) => error.code,
  );

  it("pairs only as the operator terminal and answers with this family's poll secret and page", async () => {
    const pair = await pairAt(now);
    expect(pair).toMatchObject({ verificationUri: `${issuer}/operator-device`, expiresIn: 600, interval: 5 });
    expect(pair.pollSecret).toMatch(/^hbp_[A-Za-z0-9_-]{43}$/);
    expect(await db.aiDevicePairing.findUniqueOrThrow({ where: { pollDigest: digestAiDeviceSecret(pair.pollSecret) } }))
      .toMatchObject({ audience, clientType: "operator_cli", status: "pending" });
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
    try {
      expect(await outcome(pairAt(now))).toBe("disabled");
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
    }
  });

  it("binds in a fresh password session and claims one 900-second credential inside a 12-hour session", async () => {
    const connection = await approved();
    const pair = await pairAt(now);
    const session = await passwordSession("bind");
    const input = {
      authSessionId: session.id, userId: member.userId, workspaceId, connectionId: connection.id,
      userCode: pair.userCode, source: "203.0.113.30", now,
    };
    const lookup = await lookupBusinessActionPairing(input);
    expect(lookup).toMatchObject({ connectionId: connection.id, clientType: "operator_cli", scopes: offered.slice(0, 2) });
    expect(lookup.destinationPolicyRef).toBeUndefined();
    const bind = { ...input, pairingId: lookup.pairingId, password: fixturePassword };
    expect(await outcome(bindBusinessActionPairing({ ...bind, workspaceId: "other-workspace" }))).toBe("forbidden");
    expect(await outcome(bindBusinessActionPairing({ ...bind, password: "FIXTURE_WRONG_PASSWORD_PLACEHOLDER" }))).toBe("password_invalid");
    expect(await claimBusinessActionDevice(pair.pollSecret, at(1))).toEqual({ status: "pending" });
    expect(await bindBusinessActionPairing(bind)).toEqual({ status: "bound" });
    const claimed = await claimBusinessActionDevice(pair.pollSecret, at(6));
    if (claimed.status !== "claimed") throw new Error(`Missing fixture credential: ${claimed.status}`);
    expect(claimed).toMatchObject({ expiresIn: 900, identity: {
      subjectId: member.userId, membershipId, workspaceId, connectionId: connection.id, audience, scopes: offered.slice(0, 2),
    } });
    expect(claimed.accessToken).toMatch(/^hba_/);
    expect(claimed.refreshToken).toMatch(/^hbr_/);
    const pairing = await db.aiDevicePairing.findUniqueOrThrow({ where: { pollDigest: digestAiDeviceSecret(pair.pollSecret) } });
    expect(await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: connection.id } })).toMatchObject({
      audience, accessDigest: digestAiDeviceSecret(claimed.accessToken), refreshDigest: digestAiDeviceSecret(claimed.refreshToken),
      expiresAt: new Date(pairing.createdAt.getTime() + 12 * 3600_000), accessExpiresAt: at(6 + 900),
    });
    const audits = await db.auditLog.findMany({ where: { targetId: connection.id }, orderBy: { createdAt: "asc" }, select: { actionType: true } });
    expect(audits.map((entry) => entry.actionType)).toEqual(expect.arrayContaining(["BUSINESS_ACTION_DEVICE_BOUND", "BUSINESS_ACTION_DEVICE_CLAIMED"]));
    // The approval is not consumed by the device.
    expect((await db.memberAgentConnection.findUniqueOrThrow({ where: { id: connection.id } })).status).toBe("action_approved");
    await revokeMemberAgentConnection({ workspaceId, connectionId: connection.id, actor: member, now });
  });

  it("binds a pairing code only inside its own family", async () => {
    const business = await approved();
    const shared = await approved("shared_business_read");
    const businessPair = await pairAt(now);
    const sharedPair = await requestAiDevicePairing({ clientType: "codex", deviceLabel: "Fixture AI client", source: "198.18.200.7", now });
    const session = await passwordSession("families");
    const base = { authSessionId: session.id, userId: member.userId, workspaceId, source: "203.0.113.31", now };
    expect(await outcome(lookupBusinessActionPairing({ ...base, connectionId: business.id, userCode: sharedPair.userCode }))).toBe("pairing_code_invalid");
    expect(await outcome(lookupAiDevicePairing({ ...base, connectionId: shared.id, userCode: businessPair.userCode }))).toBe("pairing_code_invalid");
    expect(await outcome(lookupBusinessActionPairing({ ...base, connectionId: shared.id, userCode: businessPair.userCode }))).toBe("forbidden");
    expect(await outcome(lookupAiDevicePairing({ ...base, connectionId: business.id, userCode: sharedPair.userCode }))).toBe("forbidden");
    const lookup = await lookupBusinessActionPairing({ ...base, connectionId: business.id, userCode: businessPair.userCode });
    expect(await rejectBusinessActionPairing({ ...base, connectionId: business.id, userCode: businessPair.userCode, pairingId: lookup.pairingId }))
      .toEqual({ status: "cancelled" });
    expect(await claimBusinessActionDevice(businessPair.pollSecret, now)).toEqual({ status: "cancelled" });
    for (const id of [business.id, shared.id]) await revokeMemberAgentConnection({ workspaceId, connectionId: id, actor: member, now });
  });

  it("claims once under contention", async () => {
    const connection = await approved();
    const pair = await bound(connection);
    const attempts = await Promise.all([0, 1].map(() => outcome(claimBusinessActionDevice(pair.pollSecret, now))));
    expect(attempts.filter((status) => status === "claimed")).toHaveLength(1);
    expect(await db.aiDeviceGrant.count({ where: { connectionId: connection.id } })).toBe(1);
    await revokeMemberAgentConnection({ workspaceId, connectionId: connection.id, actor: member, now });
  });

  it("pairs again after the session ends without a new approval, and the ended session's credentials are gone", async () => {
    const connection = await approved();
    const first = await claimBusinessActionDevice((await bound(connection)).pollSecret, now);
    if (first.status !== "claimed") throw new Error("Missing first session");
    const busy = await bound(connection, at(60));
    expect(await outcome(claimBusinessActionDevice(busy.pollSecret, at(61)))).toBe("state_conflict");
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: connection.id } })).accessDigest)
      .toBe(digestAiDeviceSecret(first.accessToken));
    const later = at(12 * 3600 + 60);
    const second = await claimBusinessActionDevice((await bound(connection, later)).pollSecret, new Date(later.getTime() + 1000));
    if (second.status !== "claimed") throw new Error(`Missing second session: ${second.status}`);
    const grants = await db.aiDeviceGrant.findMany({ where: { connectionId: connection.id } });
    expect(grants).toHaveLength(1);
    expect(grants[0]?.accessDigest).toBe(digestAiDeviceSecret(second.accessToken));
    for (const old of [first.accessToken, first.refreshToken]) {
      const digest = digestAiDeviceSecret(old);
      expect(await db.aiDeviceGrant.count({ where: { OR: [{ accessDigest: digest }, { refreshDigest: digest }] } })).toBe(0);
    }
    const audit = await db.auditLog.findFirst({
      where: { targetId: connection.id, actionType: "BUSINESS_ACTION_DEVICE_CLAIMED" }, orderBy: { createdAt: "desc" },
    });
    expect(JSON.parse(audit?.payload ?? "{}")).toMatchObject({ replacedEndedSession: true });
    await revokeMemberAgentConnection({ workspaceId, connectionId: connection.id, actor: member, now });
  });

  it("does not claim once the approval, password, membership, channel or capabilities no longer stand", async () => {
    const revoked = await approved();
    const revokedPair = await bound(revoked);
    await revokeMemberAgentConnection({ workspaceId, connectionId: revoked.id, actor: member, now });
    expect(await claimBusinessActionDevice(revokedPair.pollSecret, now)).toEqual({ status: "expired" });

    const recovered = await approved();
    const recoveredPair = await bound(recovered);
    await db.user.update({ where: { id: member.userId }, data: { passwordSetAt: at(1) } });
    try {
      expect(await claimBusinessActionDevice(recoveredPair.pollSecret, at(2))).toEqual({ status: "expired" });
    } finally {
      await db.user.update({ where: { id: member.userId }, data: { passwordSetAt: now } });
    }

    const rejoined = await approved();
    const rejoinedPair = await bound(rejoined);
    const membership = await db.membership.findUniqueOrThrow({ where: { id: membershipId } });
    await db.membership.update({ where: { id: membershipId }, data: { joinedAt: new Date(membership.joinedAt.getTime() + 1000) } });
    try {
      expect(await claimBusinessActionDevice(rejoinedPair.pollSecret, now)).toEqual({ status: "expired" });
    } finally {
      await db.membership.update({ where: { id: membershipId }, data: { joinedAt: membership.joinedAt } });
    }

    const withdrawn = await approved();
    const withdrawnPair = await bound(withdrawn);
    await db.workspace.update({ where: { id: workspaceId }, data: {
      featureFlagsJson: JSON.stringify({ ...flags, businessActionCapabilities: offered.slice(2) }),
    } });
    try {
      expect(await claimBusinessActionDevice(withdrawnPair.pollSecret, now)).toEqual({ status: "expired" });
    } finally {
      await db.workspace.update({ where: { id: workspaceId }, data: { featureFlagsJson: JSON.stringify(flags) } });
    }

    const switchedOff = await approved();
    const switchedOffPair = await bound(switchedOff);
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
    try {
      expect(await outcome(claimBusinessActionDevice(switchedOffPair.pollSecret, now))).toBe("disabled");
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
    }
    expect(await db.aiDeviceGrant.count({
      where: { connectionId: { in: [revoked.id, recovered.id, rejoined.id, withdrawn.id, switchedOff.id] } },
    })).toBe(0);
    for (const id of [recovered.id, rejoined.id, withdrawn.id, switchedOff.id]) {
      await revokeMemberAgentConnection({ workspaceId, connectionId: id, actor: member, now });
    }
  });
});
