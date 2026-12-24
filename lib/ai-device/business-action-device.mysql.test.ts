import { MembershipStatus, type Prisma, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The settings route reads the signed-in member; the tests sign in fixture members.
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, getCurrentWorkspaceSession: vi.fn(actual.getCurrentWorkspaceSession) };
});

import * as settingsRoute from "@/app/api/settings/member-agent-connections/route";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/formal-auth";
import { changeMemberPassword } from "@/lib/auth/password-management";
import { mintSeatDeviceToken } from "@/lib/seat-device/contract";
import { mintBusinessActionSecret } from "./business-action-contract";
import {
  decideMemberAgentConnection,
  endBusinessActionSession,
  requestMemberAgentConnection,
  revokeMemberAgentConnection,
  type MemberMcpActor,
} from "@/lib/member-mcp/connection-service";
import { lookupAiDevicePairing } from "./binding";
import {
  bindBusinessActionPairing,
  claimBusinessActionDevice,
  classifyBusinessActionAccessToken,
  lookupBusinessActionPairing,
  readLiveBusinessSessions,
  refreshBusinessActionDevice,
  rejectBusinessActionPairing,
  requestBusinessActionPairing,
  revokeBusinessActionDevice,
} from "./business-action-device";
import { handleBusinessActionDeviceRequest } from "./business-action-routes";
import { digestAiDeviceSecret, mintAiDeviceSecret } from "./device-contract";
import { claimAiDevice, readAiDeviceIdentity, refreshAiDevice, revokeAiDevice } from "./grants";
import { introspectAiDeviceRequest } from "./introspection";
import { cancelAiDevicePairing, requestAiDevicePairing } from "./pairing";
import { handleBusinessActionWebsiteRequest } from "./website-routes";

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const mysql = databaseUrl ? describe.sequential : describe.skip;
// Relative to the wall clock, which the one-off database shares: password changes
// judge the website session against the database clock.
const now = new Date();
const at = (seconds: number) => new Date(now.getTime() + seconds * 1000);
// Default limits: 7 days absolute, 24 hours idle.
const SESSION = 7 * 86400;
const IDLE = 86400;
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
    // Joined before every fixture approval, which the business standing requires.
    membershipId = (await db.membership.create({
      data: { workspaceId, userId: user.id, status: MembershipStatus.ACTIVE, role: WorkspaceRole.OPERATOR, joinedAt: at(-86_400) },
    })).id;
    await db.membership.create({ data: { workspaceId, userId: admin.id, status: MembershipStatus.ACTIVE, role: WorkspaceRole.ADMIN } });
    member = { userId: user.id, name: user.name, role: WorkspaceRole.OPERATOR, membershipActive: true };
    approver = { userId: admin.id, name: admin.name, role: WorkspaceRole.ADMIN, membershipActive: true };
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  async function approved(resource: "business_action" | "shared_business_read" = "business_action", when = now) {
    const requested = await requestMemberAgentConnection(resource === "business_action"
      ? { workspaceId, membershipId, actor: member, clientType: "operator_cli", deviceLabel: "Fixture terminal",
        resourceType: resource, scopeIds: offered.slice(0, 2), now: when }
      : { workspaceId, membershipId, actor: member, clientType: "codex", deviceLabel: "Fixture AI client",
        resourceType: resource, scopeIds: ["identity.read"], now: when });
    await decideMemberAgentConnection({ workspaceId, connectionId: requested.id, actor: approver, decision: "approve", now: when });
    return db.memberAgentConnection.findUniqueOrThrow({ where: { id: requested.id } });
  }

  const pairAt = (when: Date) => requestBusinessActionPairing({ deviceLabel: "Fixture laptop", source: `198.19.${++network}.7`, now: when });
  const sharedPairAt = (when: Date) => requestAiDevicePairing({
    clientType: "codex", deviceLabel: "Fixture AI client", source: `198.18.${++network}.9`, now: when,
  });

  // Isolates claim from the website step, which has its own test below.
  async function bound(connection: { id: string; version: number }, when = now, pairing: typeof pairAt = pairAt) {
    const pair = await pairing(when);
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

  it("binds in a fresh password session and claims one 900-second credential inside a 7-day session", async () => {
    const connection = await approved();
    const pair = await pairAt(now);
    const session = await passwordSession("bind");
    const input = {
      authSessionId: session.id, userId: member.userId, workspaceId, connectionId: connection.id,
      userCode: pair.userCode, source: "203.0.113.30", now,
    };
    let accessStillAllowed = true;
    const checkAccess = vi.fn(async (tx: Prisma.TransactionClient) => {
      expect(tx).not.toBe(db);
      await tx.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { id: true } });
      return accessStillAllowed;
    });
    const lookup = await lookupBusinessActionPairing(input, checkAccess);
    expect(lookup).toMatchObject({ connectionId: connection.id, clientType: "operator_cli", scopes: offered.slice(0, 2) });
    expect(lookup.destinationPolicyRef).toBeUndefined();
    const bind = { ...input, pairingId: lookup.pairingId, password: fixturePassword };
    expect(await outcome(bindBusinessActionPairing({ ...bind, workspaceId: "other-workspace" }))).toBe("forbidden");
    expect(await outcome(bindBusinessActionPairing({ ...bind, password: "FIXTURE_WRONG_PASSWORD_PLACEHOLDER" }))).toBe("password_invalid");
    accessStillAllowed = false;
    expect(await outcome(lookupBusinessActionPairing(input, checkAccess))).toBe("forbidden");
    expect(await outcome(bindBusinessActionPairing(bind, checkAccess))).toBe("forbidden");
    expect(await outcome(rejectBusinessActionPairing({ ...input, pairingId: lookup.pairingId }, checkAccess))).toBe("forbidden");
    expect(checkAccess).toHaveBeenCalledTimes(4);
    expect(await claimBusinessActionDevice(pair.pollSecret, at(1))).toEqual({ status: "pending" });
    accessStillAllowed = true;
    expect(await bindBusinessActionPairing(bind, checkAccess)).toEqual({ status: "bound" });
    expect(checkAccess).toHaveBeenCalledTimes(5);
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
      expiresAt: new Date(pairing.createdAt.getTime() + SESSION * 1000), accessExpiresAt: at(6 + 900),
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
    const checkAccess = vi.fn(async () => true);
    expect(await rejectBusinessActionPairing(
      { ...base, connectionId: business.id, userCode: businessPair.userCode, pairingId: lookup.pairingId }, checkAccess,
    ))
      .toEqual({ status: "cancelled" });
    expect(checkAccess).toHaveBeenCalledOnce();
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

  it("takes the Secret Service class at its own pairing entry and caps the session at 24 hours", async () => {
    const routed = await handleBusinessActionDeviceRequest("pair", new Request(`${issuer}/api/public-auth/business-action/pair`, {
      method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "198.19.241.7" },
      body: JSON.stringify({ clientType: "operator_cli", deviceLabel: "Fixture laptop", storageClass: "linux-secret-service" }),
    }));
    expect(routed.status).toBe(200);
    const { pollSecret } = await routed.json() as { pollSecret: string };
    expect((await db.aiDevicePairing.findUniqueOrThrow({ where: { pollDigest: digestAiDeviceSecret(pollSecret) } })).storageClass)
      .toBe("linux-secret-service");
    await cancelAiDevicePairing(pollSecret);

    const connection = await approved();
    const pair = await bound(connection, now, (when: Date) => requestBusinessActionPairing({
      deviceLabel: "Fixture laptop", source: `198.19.${++network}.7`, storageClass: "linux-secret-service", now: when,
    }));
    const claimed = await claimBusinessActionDevice(pair.pollSecret, at(6));
    if (claimed.status !== "claimed") throw new Error(`Missing declared session: ${claimed.status}`);
    const pairing = await db.aiDevicePairing.findUniqueOrThrow({ where: { pollDigest: digestAiDeviceSecret(pair.pollSecret) } });
    const end = new Date(pairing.createdAt.getTime() + 24 * 3600_000);
    expect(claimed).toMatchObject({ storageClass: "linux-secret-service", refreshExpiresAt: end.toISOString() });
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: connection.id } })).expiresAt).toEqual(end);
    await revokeBusinessActionDevice(claimed.refreshToken, at(8));
  });

  it("takes a declared storage class at its own pairing entry, applies the 24-hour cap and records the class in the claim audit", async () => {
    const pairRoute = (body: unknown) => handleBusinessActionDeviceRequest("pair", new Request(`${issuer}/api/public-auth/business-action/pair`, {
      method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "198.19.240.7" }, body: JSON.stringify(body),
    }));
    expect((await pairRoute({ clientType: "operator_cli", deviceLabel: "Fixture laptop", storageClass: "keychain" })).status).toBe(400);
    const routed = await pairRoute({ clientType: "operator_cli", deviceLabel: "Fixture laptop", storageClass: "linux-file" });
    expect(routed.status).toBe(200);
    const { pollSecret } = await routed.json() as { pollSecret: string };
    expect((await db.aiDevicePairing.findUniqueOrThrow({ where: { pollDigest: digestAiDeviceSecret(pollSecret) } })).storageClass).toBe("linux-file");
    await cancelAiDevicePairing(pollSecret);

    const connection = await approved();
    const declared = (when: Date) => requestBusinessActionPairing({
      deviceLabel: "Fixture laptop", source: `198.19.${++network}.7`, storageClass: "linux-file", now: when,
    });
    const pair = await bound(connection, now, declared);
    const claimed = await claimBusinessActionDevice(pair.pollSecret, at(6));
    if (claimed.status !== "claimed") throw new Error(`Missing declared session: ${claimed.status}`);
    const pairing = await db.aiDevicePairing.findUniqueOrThrow({ where: { pollDigest: digestAiDeviceSecret(pair.pollSecret) } });
    // Both limits hold and the earlier wins: the configured 7-day session is cut to the store's 24 hours.
    const end = new Date(pairing.createdAt.getTime() + Math.min(SESSION, 24 * 3600) * 1000);
    expect(end).toEqual(new Date(pairing.createdAt.getTime() + 24 * 3600_000));
    expect(claimed).toMatchObject({ storageClass: "linux-file", refreshExpiresAt: end.toISOString() });
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: connection.id } })).expiresAt).toEqual(end);
    // A configured session shorter than 24 hours wins over the store's cap.
    await revokeBusinessActionDevice(claimed.refreshToken, at(8));
    vi.stubEnv("HELM_BUSINESS_ACTION_SESSION_SECONDS", "7200");
    vi.stubEnv("HELM_BUSINESS_ACTION_IDLE_SECONDS", "900");
    try {
      const short = await bound(connection, at(9), declared);
      const shortClaim = await claimBusinessActionDevice(short.pollSecret, at(15));
      if (shortClaim.status !== "claimed") throw new Error(`Missing short session: ${shortClaim.status}`);
      const shortPairing = await db.aiDevicePairing.findUniqueOrThrow({ where: { pollDigest: digestAiDeviceSecret(short.pollSecret) } });
      expect(shortClaim).toMatchObject({
        storageClass: "linux-file", refreshExpiresAt: new Date(shortPairing.createdAt.getTime() + 7200_000).toISOString(),
      });
      await revokeBusinessActionDevice(shortClaim.refreshToken, at(16));
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_SESSION_SECONDS", "");
      vi.stubEnv("HELM_BUSINESS_ACTION_IDLE_SECONDS", "");
    }
    const audit = async () => JSON.parse((await db.auditLog.findFirstOrThrow({
      where: { targetId: connection.id, actionType: "BUSINESS_ACTION_DEVICE_CLAIMED" }, orderBy: { createdAt: "desc" },
    })).payload ?? "{}");
    expect(await audit()).toMatchObject({ storageClass: "linux-file" });
    // Without a declaration nothing changes: no new answer fields, no class in the audit.
    const plain = await claimBusinessActionDevice((await bound(connection, at(20))).pollSecret, at(26));
    if (plain.status !== "claimed") throw new Error(`Missing plain session: ${plain.status}`);
    expect(plain).not.toHaveProperty("storageClass");
    expect(plain).not.toHaveProperty("refreshExpiresAt");
    expect(await audit()).not.toHaveProperty("storageClass");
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
    // Never refreshed since its issue, the first session has ended once idle for the idle limit.
    const later = at(IDLE + 60);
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

  async function claimed(connection: { id: string; version: number }, when = now) {
    const answer = await claimBusinessActionDevice((await bound(connection, when)).pollSecret, when);
    if (answer.status !== "claimed") throw new Error(`Missing fixture session: ${answer.status}`);
    return answer;
  }
  const classify = (token: string, when: Date) => classifyBusinessActionAccessToken(token, { now: when });
  const setOffered = (capabilities: readonly string[]) => db.workspace.update({
    where: { id: workspaceId }, data: { featureFlagsJson: JSON.stringify({ ...flags, businessActionCapabilities: capabilities }) },
  });

  it("classifies a live access credential without writing, using the scopes the workspace offers now", async () => {
    const connection = await approved();
    const session = await claimed(connection);
    const grant = await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: connection.id } });
    const audits = await db.auditLog.count({ where: { workspaceId } });
    const live = {
      ok: true, userId: member.userId, membershipId, workspaceId, connectionId: connection.id, grantId: grant.id,
      accessDigest: digestAiDeviceSecret(session.accessToken), externalScope: null, scopes: offered.slice(0, 2), expiresAt: at(900),
    };
    expect(await classify(session.accessToken, at(10))).toEqual(live);
    expect(await db.$transaction((tx) => classifyBusinessActionAccessToken(session.accessToken, { client: tx, now: at(10) }))).toEqual(live);
    expect(await db.aiDeviceGrant.findUniqueOrThrow({ where: { id: grant.id } })).toEqual(grant);
    expect(await db.auditLog.count({ where: { workspaceId } })).toBe(audits);
    try {
      await setOffered([offered[0]!, offered[2]!]);
      expect(await classify(session.accessToken, at(11))).toEqual({ ...live, scopes: [offered[0]] });
      await setOffered(offered.slice(2));
      expect(await classify(session.accessToken, at(12))).toEqual({ ok: false, code: "standing_lost" });
    } finally {
      await setOffered(offered);
    }
    expect(await classify(session.accessToken, at(900))).toEqual({ ok: false, code: "token_expired" });
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
    try {
      expect(await classify(session.accessToken, at(13))).toEqual({ ok: false, code: "channel_disabled" });
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
    }
    await revokeMemberAgentConnection({ workspaceId, connectionId: connection.id, actor: member, now });
  });

  it("keeps business and read-only credentials apart in both directions", async () => {
    const business = await approved();
    const shared = await approved("shared_business_read");
    const ours = await claimed(business);
    const theirs = await claimAiDevice((await bound(shared, now, sharedPairAt)).pollSecret, now);
    if (theirs.status !== "claimed") throw new Error(`Missing read-only fixture session: ${theirs.status}`);
    for (const token of [theirs.accessToken, theirs.refreshToken, ours.refreshToken, mintSeatDeviceToken("access").token]) {
      expect(await classify(token, at(10))).toEqual({ ok: false, code: "token_invalid" });
    }
    expect(await readAiDeviceIdentity(theirs.accessToken, at(10))).toMatchObject({ connectionId: shared.id });
    expect(await readAiDeviceIdentity(ours.accessToken, at(10))).toBeNull();
    const introspection = await introspectAiDeviceRequest(new Request("https://site.example.test/api/internal/ai-access/introspect", {
      method: "POST", body: JSON.stringify({ token: ours.accessToken }),
      headers: { authorization: `Bearer ${"a".repeat(43)}`, "content-type": "application/json" },
    }));
    expect(introspection.status).toBe(400);

    const ids = [business.id, shared.id];
    const snapshot = async () => ({
      grants: await db.aiDeviceGrant.findMany({ where: { connectionId: { in: ids } }, orderBy: { connectionId: "asc" } }),
      connections: await db.memberAgentConnection.findMany({ where: { id: { in: ids } }, orderBy: { id: "asc" } }),
      audits: await db.auditLog.count({ where: { targetId: { in: ids } } }),
    });
    const before = await snapshot();
    expect(await refreshAiDevice(ours.refreshToken, at(20))).toBeNull();
    expect(await refreshBusinessActionDevice(theirs.refreshToken, at(20))).toBeNull();
    await revokeAiDevice(ours.refreshToken, at(20));
    await revokeBusinessActionDevice(theirs.refreshToken, at(20));
    expect(await snapshot()).toEqual(before);
    expect(await classify(ours.accessToken, at(21))).toMatchObject({ ok: true, connectionId: business.id });
    for (const id of ids) await revokeMemberAgentConnection({ workspaceId, connectionId: id, actor: member, now });
  });

  it("ends a session idle for 24 hours: no refresh, not listed as live, and a new pairing replaces it", async () => {
    const connection = await approved();
    const first = await claimed(connection);
    const issuedAt = (await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: connection.id } })).issuedAt;
    const since = (seconds: number) => new Date(issuedAt.getTime() + seconds * 1000);
    const kept = await refreshBusinessActionDevice(first.refreshToken, since(IDLE - 60));
    if (!kept) throw new Error("A refresh inside the idle limit must rotate");
    expect(await readLiveBusinessSessions([connection.id], since(IDLE - 60 + IDLE - 1))).toEqual({ [connection.id]: expect.any(String) });
    // Idle for the whole limit since that refresh: ended, though the absolute limit is days away.
    expect(await readLiveBusinessSessions([connection.id], since(IDLE - 60 + IDLE))).toEqual({});
    expect(await refreshBusinessActionDevice(kept.refreshToken, since(IDLE - 60 + IDLE))).toBeNull();
    expect(await claimBusinessActionDevice((await bound(connection, since(IDLE - 60 + IDLE))).pollSecret,
      since(IDLE - 60 + IDLE + 1))).toMatchObject({ status: "claimed" });
    // Ending a session by idleness keeps the approval.
    expect((await db.memberAgentConnection.findUniqueOrThrow({ where: { id: connection.id } })).status).toBe("action_approved");
    await revokeMemberAgentConnection({ workspaceId, connectionId: connection.id, actor: member, now });
  });

  it("leaves the read-only family without an idle limit: it still refreshes after a day unused", async () => {
    const shared = await approved("shared_business_read");
    const theirs = await claimAiDevice((await bound(shared, now, sharedPairAt)).pollSecret, now);
    if (theirs.status !== "claimed") throw new Error(`Missing read-only fixture session: ${theirs.status}`);
    expect(await refreshAiDevice(theirs.refreshToken, at(IDLE + 60))).toMatchObject({ status: "claimed" });
    await revokeMemberAgentConnection({ workspaceId, connectionId: shared.id, actor: member, now });
  });

  it("applies a shortened absolute limit to sessions already issued, at refresh, classification and on the settings list", async () => {
    const connection = await approved();
    const first = await claimed(connection);
    // Issued 2,000 seconds ago and refreshed 30 seconds ago; the expiry written at the claim is days away.
    await db.aiDeviceGrant.update({ where: { connectionId: connection.id }, data: { issuedAt: at(-2000), lastRefreshAt: at(-30) } });
    const grant = await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: connection.id } });
    expect(grant.expiresAt.getTime()).toBeGreaterThan(at(SESSION - 3600).getTime());
    vi.stubEnv("HELM_BUSINESS_ACTION_SESSION_SECONDS", "1800");
    vi.stubEnv("HELM_BUSINESS_ACTION_IDLE_SECONDS", "900");
    try {
      expect(await classify(first.accessToken, at(0))).toEqual({ ok: false, code: "token_expired" });
      expect(await refreshBusinessActionDevice(first.refreshToken, at(0))).toBeNull();
      expect(await readLiveBusinessSessions([connection.id], at(0))).toEqual({});
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_SESSION_SECONDS", "");
      vi.stubEnv("HELM_BUSINESS_ACTION_IDLE_SECONDS", "");
    }
    // Under the default limits the same session stands, and the list shows its idle cut-off.
    expect(await readLiveBusinessSessions([connection.id], at(0))).toEqual({ [connection.id]: at(-30 + IDLE).toISOString() });
    expect(await classify(first.accessToken, at(0))).toMatchObject({ ok: true, connectionId: connection.id });
    expect(await refreshBusinessActionDevice(first.refreshToken, at(0))).toMatchObject({ status: "claimed" });
    await revokeMemberAgentConnection({ workspaceId, connectionId: connection.id, actor: member, now });
  });

  it("still treats a replayed refresh credential as theft after the session ended by idleness", async () => {
    const connection = await approved();
    const first = await claimed(connection);
    const issuedAt = (await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: connection.id } })).issuedAt;
    const since = (seconds: number) => new Date(issuedAt.getTime() + seconds * 1000);
    if (!(await refreshBusinessActionDevice(first.refreshToken, since(60)))) throw new Error("Missing rotation");
    expect(await refreshBusinessActionDevice(first.refreshToken, since(60 + IDLE))).toBeNull();
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: connection.id } })).revokedAt).toEqual(since(60 + IDLE));
    expect((await db.memberAgentConnection.findUniqueOrThrow({ where: { id: connection.id } })).status).toBe("revoked");
  });

  it("rotates refresh credentials inside the session and treats a replayed one as theft", async () => {
    const connection = await approved();
    const first = await claimed(connection);
    const second = await refreshBusinessActionDevice(first.refreshToken, at(60));
    if (!second) throw new Error("Missing rotation");
    expect(second).toMatchObject({ status: "claimed", expiresIn: 900, identity: { connectionId: connection.id } });
    expect(second.accessToken).toMatch(/^hba_/);
    expect(second.refreshToken).toMatch(/^hbr_/);
    expect(await classify(first.accessToken, at(61))).toEqual({ ok: false, code: "token_invalid" });
    expect(await classify(second.accessToken, at(61))).toMatchObject({ ok: true, expiresAt: at(960) });
    expect(await outcome(refreshBusinessActionDevice(second.refreshToken, at(65)))).toBe("rate_limited");
    const sessionEnd = SESSION;
    // Kept active by a refresh every 20 hours, the session still ends at its absolute limit.
    let current = second;
    for (let t = 20 * 3600; t < sessionEnd - 100; t += 20 * 3600) {
      const next = await refreshBusinessActionDevice(current.refreshToken, at(t));
      if (!next) throw new Error(`Missing rotation at ${t}`);
      current = next;
    }
    const late = await refreshBusinessActionDevice(current.refreshToken, at(sessionEnd - 100));
    if (!late) throw new Error("Missing late rotation");
    expect(late).toMatchObject({ status: "claimed", expiresIn: 100 });
    // The 7-day session is absolute: nothing outlives it.
    expect(await classify(late.accessToken, at(sessionEnd))).toEqual({ ok: false, code: "token_expired" });
    expect(await refreshBusinessActionDevice(late.refreshToken, at(sessionEnd))).toBeNull();

    expect(await refreshBusinessActionDevice(first.refreshToken, at(sessionEnd - 90))).toBeNull();
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: connection.id } })).revokedAt).toEqual(at(sessionEnd - 90));
    expect((await db.memberAgentConnection.findUniqueOrThrow({ where: { id: connection.id } })).status).toBe("revoked");
    const audit = await db.auditLog.findFirstOrThrow({ where: { targetId: connection.id, actionType: "BUSINESS_ACTION_DEVICE_REVOKED" } });
    expect(JSON.parse(audit.payload ?? "{}")).toEqual({ reason: "refresh_reuse", approvalRevoked: true });
    expect(await classify(late.accessToken, at(sessionEnd - 89))).toEqual({ ok: false, code: "credential_revoked" });
  });

  it("refuses the very next request after logout or revocation; logout keeps the approval", async () => {
    const connection = await approved();
    const session = await claimed(connection);
    await revokeBusinessActionDevice(session.refreshToken, at(30));
    expect(await classify(session.accessToken, at(31))).toEqual({ ok: false, code: "credential_revoked" });
    expect(await refreshBusinessActionDevice(session.refreshToken, at(40))).toBeNull();
    expect((await db.memberAgentConnection.findUniqueOrThrow({ where: { id: connection.id } })).status).toBe("action_approved");
    const audit = await db.auditLog.findFirstOrThrow({ where: { targetId: connection.id, actionType: "BUSINESS_ACTION_DEVICE_REVOKED" } });
    expect(JSON.parse(audit.payload ?? "{}")).toEqual({ reason: "device_logout", approvalRevoked: false });

    const again = await claimed(connection, at(60));
    expect(await classify(again.accessToken, at(61))).toMatchObject({ ok: true, connectionId: connection.id });
    await revokeMemberAgentConnection({ workspaceId, connectionId: connection.id, actor: approver, now: at(62) });
    expect(await classify(again.accessToken, at(63))).toEqual({ ok: false, code: "credential_revoked" });
    expect(await refreshBusinessActionDevice(again.refreshToken, at(80))).toBeNull();
  });

  it("serves the device routes only while the channel is on, except logout", async () => {
    const call = async (operation: Parameters<typeof handleBusinessActionDeviceRequest>[0], body: unknown) => {
      const response = await handleBusinessActionDeviceRequest(operation, new Request(`${issuer}/api/public-auth/business-action/${operation}`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      }));
      return { status: response.status, cache: response.headers.get("Cache-Control"), body: await response.text() };
    };
    const unknownRefresh = { refreshToken: mintBusinessActionSecret("refresh").value };
    const pair = await call("pair", { clientType: "operator_cli", deviceLabel: "Fixture laptop" });
    expect(pair).toMatchObject({ status: 200, cache: "no-store" });
    const { pollSecret } = JSON.parse(pair.body) as { pollSecret: string };
    expect(await call("claim", { pollSecret })).toMatchObject({ status: 200, body: JSON.stringify({ status: "pending" }) });
    expect(await call("claim", { pollSecret: mintAiDeviceSecret("poll").value })).toMatchObject({ status: 400 });
    expect(await call("pair", { clientType: "codex", deviceLabel: "Fixture laptop" })).toMatchObject({ status: 400 });
    expect(await call("refresh", { refreshToken: mintAiDeviceSecret("refresh").value })).toMatchObject({ status: 400 });
    expect(await call("refresh", unknownRefresh)).toMatchObject({ status: 401, cache: "no-store" });
    expect(await call("revoke", unknownRefresh)).toMatchObject({ status: 200, body: "{}" });
    expect(await call("cancel", { pollSecret })).toMatchObject({ status: 200 });

    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
    try {
      for (const [operation, body] of [
        ["pair", { clientType: "operator_cli", deviceLabel: "Fixture laptop" }], ["claim", { pollSecret }],
        ["cancel", { pollSecret }], ["refresh", unknownRefresh],
      ] as const) expect(await call(operation, body)).toMatchObject({ status: 404 });
      expect(await call("revoke", unknownRefresh)).toMatchObject({ status: 200 });
      vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "false");
      expect(await call("revoke", unknownRefresh)).toMatchObject({ status: 404 });
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
      vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
    }
  });

  it("answers every unusable code on the confirmation page alike, so a code's existence does not show", async () => {
    // The website step reads the database clock, so this test does too.
    const wall = new Date();
    const connection = await approved();
    const web = await db.authSession.create({ data: {
      userId: member.userId, activeWorkspaceId: workspaceId, providerType: "PASSWORD",
      sessionKeyHash: digestAiDeviceSecret(`website-${suffix}`), expiresAt: new Date(wall.getTime() + 3_600_000),
    } });
    const claimedPair = await requestBusinessActionPairing({ deviceLabel: "Fixture laptop", source: "198.19.250.7", now: wall });
    await db.aiDevicePairing.update({ where: { pollDigest: digestAiDeviceSecret(claimedPair.pollSecret) }, data: { status: "claimed" } });
    const codes = [
      "BCDF-GHJK",
      (await requestAiDevicePairing({ clientType: "codex", deviceLabel: "Fixture AI client", source: "198.18.250.7", now: wall })).userCode,
      claimedPair.userCode,
      (await requestBusinessActionPairing({ deviceLabel: "Fixture laptop", source: "198.19.251.7", now: new Date(wall.getTime() - 700_000) })).userCode,
    ];
    const answers = [];
    for (const userCode of codes) {
      const response = await handleBusinessActionWebsiteRequest(new Request(`${issuer}/api/settings/operator-device`, {
        method: "POST", body: JSON.stringify({ action: "lookup", workspaceId, connectionId: connection.id, userCode }),
        headers: { "content-type": "application/json", origin: issuer, "sec-fetch-site": "same-origin" },
      }), async () => ({ authSessionId: web.id, userId: member.userId }));
      answers.push({ status: response.status, body: await response.text() });
    }
    expect(answers).toEqual(Array(4).fill({ status: 400, body: JSON.stringify({ error: { code: "pairing_code_invalid" } }) }));
    await revokeMemberAgentConnection({ workspaceId, connectionId: connection.id, actor: member, now });
  });

  it("ends a session from the website and keeps the approval; only the member or someone who may close it can", async () => {
    const connection = await approved();
    const shared = await approved("shared_business_read");
    const session = await claimed(connection);
    expect(await readLiveBusinessSessions([connection.id, shared.id], at(10))).toEqual({ [connection.id]: at(IDLE).toISOString() });
    const bystanderUser = await db.user.create({ data: { name: "Fixture bystander", email: `business-bystander-${suffix}@example.test` } });
    await db.membership.create({ data: { workspaceId, userId: bystanderUser.id, status: MembershipStatus.ACTIVE, role: WorkspaceRole.OPERATOR } });
    const bystander: MemberMcpActor = { userId: bystanderUser.id, name: bystanderUser.name, role: WorkspaceRole.OPERATOR, membershipActive: true };
    const end = (actor: MemberMcpActor, connectionId = connection.id, when = at(20)) =>
      outcome(endBusinessActionSession({ workspaceId, connectionId, actor, now: when }));

    expect(await end(bystander)).toBe("FORBIDDEN");
    expect(await end(member, shared.id)).toBe("NOT_FOUND");
    expect(await end(member)).toBe("approved");
    expect(await classify(session.accessToken, at(21))).toEqual({ ok: false, code: "credential_revoked" });
    expect(await readLiveBusinessSessions([connection.id], at(21))).toEqual({});
    expect((await db.memberAgentConnection.findUniqueOrThrow({ where: { id: connection.id } })).status).toBe("action_approved");
    const audit = await db.auditLog.findFirstOrThrow({ where: { targetId: connection.id, actionType: "BUSINESS_ACTION_DEVICE_REVOKED" } });
    expect(audit.userId).toBe(member.userId);
    expect(JSON.parse(audit.payload ?? "{}")).toEqual({ reason: "session_ended", approvalRevoked: false });
    expect(await end(member, connection.id, at(22))).toBe("STATE_CONFLICT");

    const again = await claimed(connection, at(60));
    expect(await end(approver, connection.id, at(61))).toBe("approved");
    expect(await classify(again.accessToken, at(62))).toEqual({ ok: false, code: "credential_revoked" });
    expect(await db.auditLog.count({ where: { targetId: connection.id, actionType: "BUSINESS_ACTION_DEVICE_REVOKED" } })).toBe(2);
    // A revoked connection leaves its grant row; that is not a session to end.
    await claimed(connection, at(90));
    for (const id of [connection.id, shared.id]) await revokeMemberAgentConnection({ workspaceId, connectionId: id, actor: member, now });
    expect(await end(member, connection.id, at(92))).toBe("STATE_CONFLICT");
    expect(await db.auditLog.count({ where: { targetId: connection.id, actionType: "BUSINESS_ACTION_DEVICE_REVOKED" } })).toBe(2);
  });

  it("refuses an approval decided before the member's current joining at bind, claim, refresh and classification", async () => {
    const connection = await approved();
    const session = await claimed(connection);
    const membership = await db.membership.findUniqueOrThrow({ where: { id: membershipId } });
    const rejoinedAt = at(30);
    await db.membership.update({ where: { id: membershipId }, data: { joinedAt: rejoinedAt } });
    // A grant already carrying the new generation, as one issued on the old approval after re-entry would.
    await db.aiDeviceGrant.update({ where: { connectionId: connection.id }, data: { membershipJoinedAt: rejoinedAt } });
    try {
      expect(await classify(session.accessToken, at(40))).toEqual({ ok: false, code: "standing_lost" });
      expect(await refreshBusinessActionDevice(session.refreshToken, at(40))).toBeNull();
      const pair = await pairAt(at(40));
      const web = await passwordSession("rejoined-bind");
      expect(await outcome(lookupBusinessActionPairing({
        authSessionId: web.id, userId: member.userId, workspaceId, connectionId: connection.id,
        userCode: pair.userCode, source: "203.0.113.32", now: at(40),
      }))).toBe("forbidden");
      expect(await claimBusinessActionDevice((await bound(connection, at(40))).pollSecret, at(41))).toEqual({ status: "expired" });
    } finally {
      await db.membership.update({ where: { id: membershipId }, data: { joinedAt: membership.joinedAt } });
    }
    await revokeMemberAgentConnection({ workspaceId, connectionId: connection.id, actor: member, now });
  });

  async function signedIn(actor: MemberMcpActor) {
    const [user, membership, workspace] = await Promise.all([
      db.user.findUniqueOrThrow({ where: { id: actor.userId } }),
      db.membership.findFirstOrThrow({ where: { workspaceId, userId: actor.userId } }),
      db.workspace.findUniqueOrThrow({ where: { id: workspaceId } }),
    ]);
    vi.mocked(getCurrentWorkspaceSession).mockResolvedValue({ user, membership, workspace } as never);
  }
  // The route takes the time from the clock; only Date is faked.
  async function atClock<T>(when: Date, run: () => Promise<T>) {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(when);
    try {
      return await run();
    } finally {
      vi.useRealTimers();
    }
  }

  it("lists a terminal session on the settings page only while its approval stands", async () => {
    const live = await approved();
    const gone = await approved();
    await claimed(live, at(100));
    await claimed(gone, at(100));
    await revokeMemberAgentConnection({ workspaceId, connectionId: gone.id, actor: member, now: at(110) });
    // The settings list can still have a connection ID looked up before revocation.
    expect(await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: gone.id } })).toMatchObject({ revokedAt: null });
    expect(await readLiveBusinessSessions([live.id, gone.id], at(120))).toEqual({
      // The idle cut-off comes before the absolute limit.
      [live.id]: at(100 + IDLE).toISOString(),
    });

    for (const actor of [member, approver]) {
      await signedIn(actor);
      const body = await atClock(at(200), async () => (await settingsRoute.GET()).json());
      expect(body.businessSessions[live.id]).toBe(at(100 + IDLE).toISOString());
      expect(body.businessSessions).not.toHaveProperty(gone.id);
    }
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
    try {
      expect(await atClock(at(200), async () => (await settingsRoute.GET()).json()))
        .toMatchObject({ businessAction: null, businessSessions: {} });
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
    }
    await revokeMemberAgentConnection({ workspaceId, connectionId: live.id, actor: member, now: at(300) });
  });

  it("keeps the legacy settings action management-only even while the channel is off", async () => {
    const connection = await approved();
    const session = await claimed(connection, at(400));
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
    try {
      const endSession = () => atClock(at(410), () => settingsRoute.POST(new Request(`${issuer}/api/settings/member-agent-connections`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "end_session", connectionId: connection.id }),
      })));
      await signedIn(member);
      expect((await endSession()).status).toBe(409);
      expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: connection.id } })).revokedAt).toBeNull();
      await signedIn(approver);
      const response = await endSession();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id: connection.id, status: "approved" });
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
    }
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: connection.id } })).revokedAt).toEqual(at(410));
    expect((await db.memberAgentConnection.findUniqueOrThrow({ where: { id: connection.id } })).status).toBe("action_approved");
    const audit = await db.auditLog.findFirstOrThrow({ where: { targetId: connection.id, actionType: "BUSINESS_ACTION_DEVICE_REVOKED" } });
    expect(audit.userId).toBe(approver.userId);
    expect(JSON.parse(audit.payload ?? "{}")).toEqual({ reason: "session_ended", approvalRevoked: false });
    expect(await classify(session.accessToken, at(420))).toEqual({ ok: false, code: "credential_revoked" });
    await revokeMemberAgentConnection({ workspaceId, connectionId: connection.id, actor: member, now: at(430) });
  });

  // Runs last: it changes the member's password and joining time.
  it("refuses credentials once the member leaves and rejoins or the password changes, and lets them pair again at once", async () => {
    const connection = await approved();
    const beforeLeaving = await claimed(connection);
    await db.membership.update({ where: { id: membershipId }, data: { status: MembershipStatus.INACTIVE } });
    expect(await classify(beforeLeaving.accessToken, at(10))).toEqual({ ok: false, code: "standing_lost" });
    await db.membership.update({ where: { id: membershipId }, data: { status: MembershipStatus.ACTIVE, joinedAt: at(30) } });
    expect(await classify(beforeLeaving.accessToken, at(31))).toEqual({ ok: false, code: "standing_lost" });
    expect(await refreshBusinessActionDevice(beforeLeaving.refreshToken, at(32))).toBeNull();
    // The approval predates the re-entry: the member requests again and someone else decides.
    expect(await claimBusinessActionDevice((await bound(connection, at(60))).pollSecret, at(60))).toEqual({ status: "expired" });
    const renewed = await approved("business_action", at(60));

    // A session invalidated by a password change does not hold the approval until the session would have ended.
    const beforeReset = await claimed(renewed, at(60));
    expect(await classify(beforeReset.accessToken, at(61))).toMatchObject({ ok: true });
    const session = await passwordSession("password-change");
    await changeMemberPassword(
      { userId: member.userId, sessionId: session.id, workspaceId },
      { currentPassword: fixturePassword, newPassword: "FIXTURE_NEW_PASSWORD_2_PLACEHOLDER" },
    );
    expect(await classify(beforeReset.accessToken, at(62))).toEqual({ ok: false, code: "standing_lost" });
    expect(await refreshBusinessActionDevice(beforeReset.refreshToken, at(62))).toBeNull();
    const afterReset = await claimed(renewed, at(120));
    expect(await classify(afterReset.accessToken, at(121))).toMatchObject({ ok: true, connectionId: renewed.id });
    expect(await classify(beforeReset.accessToken, at(121))).toEqual({ ok: false, code: "token_invalid" });
    for (const id of [connection.id, renewed.id]) await revokeMemberAgentConnection({ workspaceId, connectionId: id, actor: member, now });
  });
});
