import { MembershipStatus, Prisma, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { POST as claimRoute } from "@/app/api/public-auth/ai-device/claim/route";
import { POST as pairRoute } from "@/app/api/public-auth/ai-device/pair/route";
import { db } from "@/lib/db";
import { hashPassword } from "@/lib/auth/formal-auth";
import { decideMemberAgentConnection, listMyCapabilityCatalog, requestMemberAgentConnection, revokeMemberAgentConnection } from "@/lib/member-mcp/connection-service";
import {
  claimAiDevice, readAiDeviceIdentity, readAiDeviceIdentityInTransaction, refreshAiDevice, revokeAiDevice,
} from "./grants";
import { requestAiDevicePairing } from "./pairing";
import { AI_DEVICE_POLL_INTERVAL, AI_DEVICE_STORAGE_CLASSES, digestAiDeviceSecret, mintAiDeviceSecret, type AiDeviceStorageClass } from "./device-contract";
import { CALL_QC_READOUT_SCOPE, DISPATCH_HEALTH_SCOPE, OUTSOURCE_AGENCY_LIST_SCOPE, SEAT_ROSTER_DIRECTORY_SCOPE, readOfferedSharedScopes, readSharedBusinessDestinationPolicies } from "./access-contract";
import { claimBusinessAccessToken, databaseNow, enableBusinessActionChannel } from "./business-action.mysql-test-fixtures";
import { classifyBusinessActionAccessToken } from "./business-action-device";
import { bindAiDevicePairing, lookupAiDevicePairing, rejectAiDevicePairing } from "./binding";
import { readApprovalMembership, readApprovalProjection } from "./approval-projection";

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const mysql = databaseUrl ? describe.sequential : describe.skip;
const now = new Date("2026-12-02T08:00:00.000Z");
const issuer = "https://issuer.example.test";
const audience = "https://gateway.example.test:8743/mcp";
const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
const fixturePassword = "FIXTURE_DEVICE_PASSWORD_PLACEHOLDER";

mysql("shared AI grant persistence", () => {
  let workspaceId: string;
  let workspaceSlug: string;
  let fixtureNetwork = 0;
  let actor: { userId: string; name: string; role: WorkspaceRole; membershipActive: true };
  let membershipId: string;
  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
    vi.stubEnv("HELM_SHARED_AI_DEVICE_ENABLED", "true");
    vi.stubEnv("APP_URL", issuer);
    vi.stubEnv("HELM_SHARED_AI_DEVICE_RESOURCE", audience);
    vi.stubEnv("HELM_SHARED_AI_INTROSPECTION_SECRET", "a".repeat(43));
    const workspace = await db.workspace.create({ data: {
      name: "AI grant fixture", slug: `ai-grant-fixture-${suffix}`,
      featureFlagsJson: JSON.stringify({
        memberMcp: true, memberMcpApprovedClients: ["codex"], sharedBusinessAiAccess: true,
        sharedBusinessAiDestinationPolicies: { codex: "fixture.managed.v1" },
      }),
    } });
    workspaceId = workspace.id;
    workspaceSlug = workspace.slug;
    const user = await db.user.create({ data: {
      name: "Fixture owner", email: `ai-grant-${suffix}@example.test`,
      passwordHash: hashPassword(fixturePassword), passwordSetAt: now,
    } });
    actor = { userId: user.id, name: user.name, role: WorkspaceRole.OWNER, membershipActive: true };
    const membership = await db.membership.create({
      data: { workspaceId, userId: user.id, status: MembershipStatus.ACTIVE, role: actor.role, joinedAt: now },
    });
    membershipId = membership.id;
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  async function requestBoundFixture(scopeIds = ["identity.read", "principal.read"], storageClass?: AiDeviceStorageClass) {
    const requested = await requestMemberAgentConnection({
      workspaceId, membershipId, actor, clientType: "codex", deviceLabel: "Managed test device",
      resourceType: "shared_business_read", scopeIds, now,
    });
    await decideMemberAgentConnection({ workspaceId, connectionId: requested.id, actor, decision: "approve", now });
    const connection = await db.memberAgentConnection.findUniqueOrThrow({ where: { id: requested.id } });
    const pair = await requestAiDevicePairing({
      clientType: "codex", source: `198.18.${++fixtureNetwork}.42`, deviceLabel: "Managed test device", now, storageClass,
    });
    await markBound(pair.pollSecret, connection);
    return { pair, connection };
  }

  // Isolate the grants store. A separate website test must exercise the real
  // subject/session/password binding gate before any production claim.
  async function markBound(pollSecret: string, connection: { id: string; version: number }) {
    const generations = {
      passwordSetAt: (await db.user.findUniqueOrThrow({ where: { id: actor.userId } })).passwordSetAt,
      membershipJoinedAt: (await db.membership.findUniqueOrThrow({ where: { id: membershipId } })).joinedAt,
    };
    return db.aiDevicePairing.update({
      where: { pollDigest: digestAiDeviceSecret(pollSecret) },
      data: { status: "bound", boundConnectionId: connection.id, boundVersion: connection.version, codeDigest: null, ...generations },
    });
  }

  it("projects only the current member's approval without issuing a grant", async () => {
    const { connection } = await requestBoundFixture();
    const identity = { subjectId: actor.userId, workspaceId, resource: audience, clientType: "codex" as const };
    const read = () => db.$transaction(async (tx) => {
      const member = await readApprovalMembership(tx, identity);
      if (!member) throw new Error("Fixture member was not admitted");
      return readApprovalProjection(tx, identity, member, now);
    });
    try {
      expect(await db.$transaction((tx) => readApprovalMembership(tx, {
        ...identity, workspaceId: "unrelated-fixture-workspace",
      }))).toBeNull();
      expect(await read()).toEqual({
        ...identity, state: "approved", scopeIds: ["identity.read", "principal.read"],
        expiresAt: connection.claimDeadlineAt?.toISOString(),
      });
      expect(await db.aiDeviceGrant.count({ where: { connectionId: connection.id } })).toBe(0);
    } finally {
      await revokeMemberAgentConnection({ workspaceId, connectionId: connection.id, actor, now });
    }
    expect(await read()).toEqual({ ...identity, state: "unapproved" });
  });

  it("claims once under contention, issues only hashed credentials, and honors a subsequent website revocation", async () => {
    const { pair, connection } = await requestBoundFixture();
    const attempts = await Promise.all([claimAiDevice(pair.pollSecret, now), claimAiDevice(pair.pollSecret, now)]);
    const issued = attempts.filter((answer) => answer.status === "claimed");
    expect(issued).toHaveLength(1);
    const grant = issued[0];
    expect(grant).toMatchObject({ expiresIn: 900, identity: {
      subjectId: actor.userId, workspaceId, connectionId: connection.id, audience,
      scopes: ["identity.read", "principal.read"],
    } });
    expect(await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: connection.id } })).toMatchObject({
      accessDigest: digestAiDeviceSecret(grant.accessToken),
      refreshDigest: digestAiDeviceSecret(grant.refreshToken),
    });
    // One activation, one time: the row's update stamp is the claim's own, not a second clock.
    expect(await db.memberAgentConnection.findUniqueOrThrow({ where: { id: connection.id }, select: { issuedAt: true, updatedAt: true } }))
      .toEqual({ issuedAt: now, updatedAt: now });
    expect(await readAiDeviceIdentity(grant.accessToken, now)).toMatchObject(grant.identity);
    await revokeMemberAgentConnection({ workspaceId, connectionId: connection.id, actor, now });
    expect(await readAiDeviceIdentity(grant.accessToken, now)).toBeNull();
  });

  it("reads shared identity in the caller transaction and rejects other credential families and audiences", async () => {
    const { pair, connection } = await requestBoundFixture();
    const issued = await claimAiDevice(pair.pollSecret, now);
    if (issued.status !== "claimed") throw new Error("Missing fixture credentials");
    const where = { accessDigest: digestAiDeviceSecret(issued.accessToken) };
    try {
      // Resolve the probe target outside the serializable transaction to avoid taking its lock here.
      const original = await db.aiDeviceGrant.findUniqueOrThrow({ where });
      await db.$transaction(async (tx) => {
        const read = (token: string) => readAiDeviceIdentityInTransaction(tx, token, now);
        expect(await read(issued.accessToken)).toEqual({
          ...issued.identity, exp: now.getTime() / 1000 + issued.expiresIn,
        });

        // A concurrent writer cannot lock either authority row until this page finishes.
        const lockConflict = { code: "P2010", meta: { code: "3572" } };
        await expect(db.$queryRaw`SELECT id FROM AiDeviceGrant WHERE id = ${original.id} FOR UPDATE NOWAIT`)
          .rejects.toMatchObject(lockConflict);
        await expect(db.$queryRaw`SELECT id FROM Membership WHERE id = ${membershipId} FOR UPDATE NOWAIT`)
          .rejects.toMatchObject(lockConflict);

        // Even a matching digest must not admit credentials from another family.
        const grantKey = { id: original.id };
        for (const wrongFamily of [pair.pollSecret, issued.refreshToken, issued.accessToken.replace(/^haa_/, "hba_")]) {
          await tx.aiDeviceGrant.update({ where: grantKey, data: { accessDigest: digestAiDeviceSecret(wrongFamily) } });
          expect(await read(wrongFamily)).toBeNull();
        }
        await tx.aiDeviceGrant.update({ where: grantKey, data: {
          accessDigest: original.accessDigest, audience: "https://other.example.test/mcp",
        } });
        expect(await read(issued.accessToken)).toBeNull();
        await tx.aiDeviceGrant.update({ where: grantKey, data: { audience: original.audience } });

        // The identity read and subsequent scoped lookup must see the same local change.
        await tx.membership.update({ where: { id: membershipId }, data: { joinedAt: new Date(now.getTime() + 1000) } });
        expect(await read(issued.accessToken)).toBeNull();
        expect(await tx.membership.findFirst({ where: { id: membershipId, workspaceId, joinedAt: now } })).toBeNull();
        await tx.membership.update({ where: { id: membershipId }, data: { joinedAt: now } });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      expect(await readAiDeviceIdentity(issued.accessToken, now)).toMatchObject(issued.identity);
    } finally {
      await revokeMemberAgentConnection({ workspaceId, connectionId: connection.id, actor, now });
    }
    expect(await db.$transaction((tx) => readAiDeviceIdentityInTransaction(tx, issued.accessToken, now), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    })).toBeNull();
  });

  it("does not issue after pairing expiry or after a bound application changes", async () => {
    const expired = await requestBoundFixture();
    expect(await claimAiDevice(expired.pair.pollSecret, new Date(now.getTime() + 600_000))).toEqual({ status: "expired" });
    const revoked = await requestBoundFixture();
    await revokeMemberAgentConnection({ workspaceId, connectionId: revoked.connection.id, actor, now });
    expect(await claimAiDevice(revoked.pair.pollSecret, now)).toEqual({ status: "expired" });
    expect(await db.aiDeviceGrant.count({ where: { connectionId: { in: [expired.connection.id, revoked.connection.id] } } })).toBe(0);
    await revokeMemberAgentConnection({ workspaceId, connectionId: expired.connection.id, actor, now });
  });

  it("rotates access and refresh; reuse of a retired refresh affects only its own connection", async () => {
    const first = await requestBoundFixture();
    const second = await requestBoundFixture();
    const a = await claimAiDevice(first.pair.pollSecret, now);
    const b = await claimAiDevice(second.pair.pollSecret, now);
    if (a.status !== "claimed" || b.status !== "claimed") throw new Error("Missing fixture credentials");
    const later = new Date(now.getTime() + 10_000);
    const rotated = await refreshAiDevice(a.refreshToken, later);
    expect(rotated).toMatchObject({ identity: a.identity, expiresIn: 900 });
    if (!rotated) throw new Error("Missing rotation result");
    expect(rotated.refreshToken).not.toBe(a.refreshToken);
    expect(await readAiDeviceIdentity(a.accessToken, later)).toBeNull();
    expect(await refreshAiDevice(a.refreshToken, later)).toBeNull();
    expect(await readAiDeviceIdentity(rotated.accessToken, later)).toBeNull();
    expect(await readAiDeviceIdentity(b.accessToken, later)).toMatchObject(b.identity);
    await revokeAiDevice(b.refreshToken, later);
    await revokeAiDevice(b.refreshToken, later);
    expect(await readAiDeviceIdentity(b.accessToken, later)).toBeNull();
  });

  it("binds the exact approved application and polling instance only in a freshly confirmed password session", async () => {
    const requested = await requestMemberAgentConnection({
      workspaceId, membershipId, actor, clientType: "codex", deviceLabel: "Managed fixture",
      resourceType: "shared_business_read", scopeIds: ["identity.read"], now,
    });
    await decideMemberAgentConnection({ workspaceId, connectionId: requested.id, actor, decision: "approve", now });
    const pair = await requestAiDevicePairing({ clientType: "codex", source: "203.0.113.15", deviceLabel: "This fixture's Mac", now });
    const session = await db.authSession.create({ data: {
      userId: actor.userId, activeWorkspaceId: workspaceId, providerType: "PASSWORD",
      sessionKeyHash: digestAiDeviceSecret(`fixture-${suffix}`), expiresAt: new Date(now.getTime() + 3600_000),
    } });
    const input = {
      authSessionId: session.id, userId: actor.userId, workspaceId, connectionId: requested.id,
      userCode: pair.userCode, source: "203.0.113.15", now,
    };
    const lookup = await lookupAiDevicePairing(input);
    expect(lookup).toMatchObject({ connectionId: requested.id, clientType: "codex", deviceLabel: "This fixture's Mac" });
    const bind = { ...input, pairingId: lookup.pairingId, password: fixturePassword };
    await expect(bindAiDevicePairing({ ...bind, workspaceId: "other-workspace" })).rejects.toMatchObject({ code: "forbidden" });
    await expect(bindAiDevicePairing({ ...bind, password: "FIXTURE_WRONG_PASSWORD_PLACEHOLDER" })).rejects.toMatchObject({ code: "password_invalid" });
    const pendingAt = new Date(now.getTime() + 1_000);
    expect(await claimAiDevice(pair.pollSecret, pendingAt)).toEqual({ status: "pending" });
    expect(await bindAiDevicePairing(bind)).toEqual({ status: "bound" });
    await expect(bindAiDevicePairing(bind)).rejects.toMatchObject({ code: "pairing_code_invalid" });
    const issued = await claimAiDevice(pair.pollSecret, new Date(now.getTime() + 6_000));
    expect(issued).toMatchObject({ status: "claimed", identity: { connectionId: requested.id, workspaceId } });
    if (issued.status === "claimed") await revokeAiDevice(issued.refreshToken, new Date(now.getTime() + 7_000));
  });

  it("caps device and access expiry at the workspace cutoff and does not extend it on refresh", async () => {
    const workspace = await db.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
    const cutoff = new Date(now.getTime() + 45_000);
    await db.workspace.update({
      where: { id: workspaceId },
      data: { featureFlagsJson: JSON.stringify({
        ...JSON.parse(workspace.featureFlagsJson ?? "{}"),
        sharedBusinessAiCredentialNotAfter: cutoff.toISOString(),
      }) },
    });
    try {
      const { pair } = await requestBoundFixture();
      const claimed = await claimAiDevice(pair.pollSecret, now);
      if (claimed.status !== "claimed") throw new Error("Missing fixture credential");
      expect(claimed.expiresIn).toBe(45);
      const rotated = await refreshAiDevice(claimed.refreshToken, new Date(now.getTime() + 10_000));
      expect(rotated?.expiresIn).toBe(35);
      if (!rotated) throw new Error("Missing refresh result");
      expect(await readAiDeviceIdentity(rotated.accessToken, cutoff)).toBeNull();
      await revokeAiDevice(rotated.refreshToken, cutoff);
    } finally {
      await db.workspace.update({ where: { id: workspaceId }, data: { featureFlagsJson: workspace.featureFlagsJson } });
    }
  });

  it("caps a pairing declared as Linux file storage at 24 hours from pairing, which no refresh extends", async () => {
    const DAY_MS = 24 * 3600 * 1000;
    const plain = await requestBoundFixture();
    const plainClaim = await claimAiDevice(plain.pair.pollSecret, now);
    if (plainClaim.status !== "claimed") throw new Error("Missing fixture credential");
    // Undeclared: the existing 30 days, and no new field in the answer.
    expect(plainClaim).not.toHaveProperty("storageClass");
    expect(plainClaim).not.toHaveProperty("refreshExpiresAt");
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: plain.connection.id } })).expiresAt.getTime())
      .toBe(now.getTime() + 30 * DAY_MS);
    await revokeAiDevice(plainClaim.refreshToken, now);

    const filed = await requestBoundFixture(undefined, "linux-file");
    expect((await db.aiDevicePairing.findUniqueOrThrow({ where: { pollDigest: digestAiDeviceSecret(filed.pair.pollSecret) } })).storageClass)
      .toBe("linux-file");
    // Claimed later than pairing: the cap still counts from pairing.
    const claimed = await claimAiDevice(filed.pair.pollSecret, new Date(now.getTime() + 60_000));
    if (claimed.status !== "claimed") throw new Error("Missing fixture credential");
    const end = new Date(now.getTime() + DAY_MS);
    expect(claimed).toMatchObject({ storageClass: "linux-file", refreshExpiresAt: end.toISOString(), expiresIn: 900 });
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: filed.connection.id } })).expiresAt.getTime()).toBe(end.getTime());
    let refresh = claimed.refreshToken;
    for (const offset of [3600_000, DAY_MS - 900_000]) {
      const rotated = await refreshAiDevice(refresh, new Date(now.getTime() + offset));
      if (!rotated) throw new Error("Missing refresh result");
      refresh = rotated.refreshToken;
    }
    const lastSecond = await refreshAiDevice(refresh, new Date(end.getTime() - 1000));
    expect(lastSecond?.expiresIn).toBe(1);
    if (!lastSecond) throw new Error("Missing refresh result");
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: filed.connection.id } })).expiresAt.getTime()).toBe(end.getTime());
    expect(await readAiDeviceIdentity(lastSecond.accessToken, end)).toBeNull();
    expect(await refreshAiDevice(lastSecond.refreshToken, end)).toBeNull();
    expect(await refreshAiDevice(lastSecond.refreshToken, new Date(end.getTime() + 1000))).toBeNull();
    await revokeAiDevice(lastSecond.refreshToken, end);
  });

  it("stores a declared Secret Service class at the shared pairing entry and caps its grant at 24 hours from pairing", async () => {
    const declared = await requestBoundFixture(undefined, "linux-secret-service");
    expect((await db.aiDevicePairing.findUniqueOrThrow({ where: { pollDigest: digestAiDeviceSecret(declared.pair.pollSecret) } })).storageClass)
      .toBe("linux-secret-service");
    const claimed = await claimAiDevice(declared.pair.pollSecret, new Date(now.getTime() + 60_000));
    if (claimed.status !== "claimed") throw new Error("Missing fixture credential");
    const end = new Date(now.getTime() + 24 * 3600_000);
    expect(claimed).toMatchObject({ storageClass: "linux-secret-service", refreshExpiresAt: end.toISOString() });
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: declared.connection.id } })).expiresAt).toEqual(end);
    await revokeAiDevice(claimed.refreshToken, now);
  });

  it.each([...AI_DEVICE_STORAGE_CLASSES, undefined])("carries a declared class (%s) from the pairing route to the row and back in the claim route's answer", async (storageClass) => {
    const send = async (route: (request: Request) => Promise<Response>, operation: string, body: unknown) => {
      const response = await route(new Request(`${issuer}/api/public-auth/ai-device/${operation}`, {
        method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `198.18.${++fixtureNetwork}.42` }, body: JSON.stringify(body),
      }));
      expect(response.status).toBe(200);
      return response.json() as Promise<Record<string, unknown>>;
    };
    // The routes run on live clocks, not on fixture time, so the approval is a current one.
    const approvedAt = new Date();
    const requested = await requestMemberAgentConnection({
      workspaceId, membershipId, actor, clientType: "codex", deviceLabel: "Managed test device",
      resourceType: "shared_business_read", scopeIds: ["identity.read"], now: approvedAt,
    });
    await decideMemberAgentConnection({ workspaceId, connectionId: requested.id, actor, decision: "approve", now: approvedAt });
    const connection = await db.memberAgentConnection.findUniqueOrThrow({ where: { id: requested.id } });
    // One trusted proxy: each request counts against its own address, not the budget shared by requests without one.
    vi.stubEnv("HELM_SEAT_DEVICE_TRUSTED_PROXY_HOPS", "1");
    try {
      const { pollSecret } = await send(pairRoute, "pair", { clientType: "codex", deviceLabel: "Managed test device", storageClass }) as { pollSecret: string };
      const stored = await markBound(pollSecret, connection);
      expect(stored.storageClass).toBe(storageClass ?? null);
      const answer = await send(claimRoute, "claim", { pollSecret });
      expect(answer).toMatchObject({ status: "claimed", identity: { connectionId: connection.id } });
      const end = new Date(stored.createdAt.getTime() + (storageClass ? 1 : 30) * 24 * 3600_000);
      expect([answer.storageClass, answer.refreshExpiresAt]).toEqual(storageClass ? [storageClass, end.toISOString()] : [undefined, undefined]);
      expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: connection.id } })).expiresAt).toEqual(end);
    } finally {
      vi.stubEnv("HELM_SEAT_DEVICE_TRUSTED_PROXY_HOPS", "");
      await revokeMemberAgentConnection({ workspaceId, connectionId: connection.id, actor, now: new Date() });
    }
  });

  it("issues workspace-gated read scopes only while the workspace policy lists them", async () => {
    const workspace = await db.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
    const flags = JSON.parse(workspace.featureFlagsJson ?? "{}");
    const setPolicy = (extra: Record<string, unknown>) => db.workspace.update({
      where: { id: workspaceId }, data: { featureFlagsJson: JSON.stringify({ ...flags, ...extra }) },
    });
    const request = (scopeIds: string[]) => requestMemberAgentConnection({
      workspaceId, membershipId, actor, clientType: "codex", deviceLabel: "Managed test device",
      resourceType: "shared_business_read", scopeIds, now,
    });
    const revoke: string[] = [];
    try {
      // Not offered: the request is refused before anything is stored.
      await expect(request(["identity.read", "diag.production.read"])).rejects.toMatchObject({ code: "FORBIDDEN" });
      // The line-count scope is issuable without a workspace entry.
      const lines = await requestBoundFixture(["identity.read", "ops.lines.read"]);
      revoke.push(lines.connection.id);
      const linesGrant = await claimAiDevice(lines.pair.pollSecret, now);
      expect(linesGrant).toMatchObject({ status: "claimed", identity: { scopes: ["identity.read", "ops.lines.read"] } });

      await setPolicy({ sharedBusinessAiPolicyScopes: ["diag.production.read", "ops.alerts.read"] });
      const mixed = await requestBoundFixture(["identity.read", "diag.production.read", "ops.alerts.read"]);
      const gatedOnly = await requestBoundFixture(["tenant.analytics.read"]).catch((error: unknown) => error);
      expect(gatedOnly).toMatchObject({ code: "FORBIDDEN" });
      const diagOnly = await requestBoundFixture(["diag.production.read"]);
      const pendingApproval = await request(["ops.alerts.read"]);
      revoke.push(mixed.connection.id, diagOnly.connection.id, pendingApproval.id);
      const grant = await claimAiDevice(mixed.pair.pollSecret, now);
      const diagGrant = await claimAiDevice(diagOnly.pair.pollSecret, now);
      if (grant.status !== "claimed" || diagGrant.status !== "claimed") throw new Error("Missing fixture credentials");
      expect(grant.identity.scopes).toEqual(["identity.read", "diag.production.read", "ops.alerts.read"]);
      expect(await readAiDeviceIdentity(grant.accessToken, now)).toMatchObject({ scopes: grant.identity.scopes });

      // Withdrawing one entry narrows the next introspection and refresh at once;
      // a connection left with nothing effective is refused outright.
      await setPolicy({ sharedBusinessAiPolicyScopes: ["ops.alerts.read"] });
      expect(await readAiDeviceIdentity(grant.accessToken, now)).toMatchObject({ scopes: ["identity.read", "ops.alerts.read"] });
      expect(await readAiDeviceIdentity(diagGrant.accessToken, now)).toBeNull();
      const refreshed = await refreshAiDevice(grant.refreshToken, new Date(now.getTime() + 10_000));
      expect(refreshed?.identity.scopes).toEqual(["identity.read", "ops.alerts.read"]);

      // Withdrawing the policy entry before approval blocks the approval.
      await setPolicy({ sharedBusinessAiPolicyScopes: [] });
      await expect(decideMemberAgentConnection({ workspaceId, connectionId: pendingApproval.id, actor, decision: "approve", now }))
        .rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await readAiDeviceIdentity(refreshed?.accessToken ?? "", new Date(now.getTime() + 10_000))).toMatchObject({ scopes: ["identity.read"] });

      // An unregistered name in the policy makes it unreadable: shared access is off, not widened.
      await setPolicy({ sharedBusinessAiPolicyScopes: ["ops.alerts.read", "unregistered.scope.read"] });
      expect(await readAiDeviceIdentity(refreshed?.accessToken ?? "", new Date(now.getTime() + 10_000))).toBeNull();
      expect(linesGrant.status === "claimed" && await readAiDeviceIdentity(linesGrant.accessToken, now)).toBeNull();
    } finally {
      await db.workspace.update({ where: { id: workspaceId }, data: { featureFlagsJson: workspace.featureFlagsJson } });
      for (const connectionId of revoke) await revokeMemberAgentConnection({ workspaceId, connectionId, actor, now });
    }
  });

  it.each([
    ["cases.material.list", "查看案件材料状态"],
    ["seat.call-note.list", "查看通话记录列表（不含录音和催记正文）"],
    ["cases.legal-files-online.read", "View online legal case file references and status"],
    [CALL_QC_READOUT_SCOPE, "查看通话质检统计"],
    ["imports.template.read", "下载导入模板"],
    [SEAT_ROSTER_DIRECTORY_SCOPE, "查看主管坐席目录"],
    [OUTSOURCE_AGENCY_LIST_SCOPE, "查看在役委外机构和团队计数"],
    ["management.funnel.read", "查看经营漏斗汇总"],
    ["ops.dispatch-coverage.read", "查看外呼覆盖率账"],
    ["ops.dispatch-why.read", "查询案件派单原因"],
    ["ops.dispatch-plans.read", "查看派单计划"],
    ["ops.dispatch-queue.read", "查看派单队列"],
    [DISPATCH_HEALTH_SCOPE, "查看派单健康状态"],
  ])("requires approval for %s and withdraws it immediately from live grants", async (optedInScope, label) => {
    const agencyList = optedInScope === OUTSOURCE_AGENCY_LIST_SCOPE;
    const managerOnly = agencyList || optedInScope === CALL_QC_READOUT_SCOPE || optedInScope === SEAT_ROSTER_DIRECTORY_SCOPE
      || optedInScope === DISPATCH_HEALTH_SCOPE;
    const otherScopes = agencyList ? [SEAT_ROSTER_DIRECTORY_SCOPE, CALL_QC_READOUT_SCOPE] : [];
    const retainedScopes = ["identity.read", ...otherScopes];
    const afterPoll = new Date(now.getTime() + AI_DEVICE_POLL_INTERVAL * 1000);
    const workspace = await db.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
    const user = await db.user.create({ data: {
      name: "Fixture member", email: `scope-device-${optedInScope}-${suffix}@example.test`,
      passwordHash: hashPassword(fixturePassword), passwordSetAt: now,
    } });
    const member = { userId: user.id, name: user.name, role: WorkspaceRole.MEMBER, membershipActive: true as const };
    const membership = await db.membership.create({ data: {
      workspaceId, userId: member.userId, role: member.role, status: MembershipStatus.ACTIVE, joinedAt: now,
    } });
    const session = await db.authSession.create({ data: {
      userId: member.userId, activeWorkspaceId: workspaceId, providerType: "PASSWORD",
      sessionKeyHash: digestAiDeviceSecret(`scope-fixture-${optedInScope}-${suffix}`), expiresAt: new Date(now.getTime() + 3600_000),
    } });
    const request = (scopeIds: string[], role: WorkspaceRole = member.role) => requestMemberAgentConnection({
      workspaceId, membershipId: membership.id, actor: { ...member, role }, clientType: "codex", deviceLabel: "Managed test device",
      resourceType: "shared_business_read", scopeIds, now,
    });
    const readCatalog = async () => {
      const [current, currentMember] = await Promise.all([
        db.workspace.findUniqueOrThrow({ where: { id: workspaceId } }),
        db.membership.findUniqueOrThrow({ where: { id: membership.id } }),
      ]);
      return listMyCapabilityCatalog(
        { ...currentMember, workspace: current }, [], readSharedBusinessDestinationPolicies(current.featureFlagsJson),
        now, readOfferedSharedScopes(current.featureFlagsJson),
      );
    };
    const setRole = (role: WorkspaceRole) => db.membership.update({ where: { id: membership.id }, data: { role } });
    const restorePolicy = () => db.workspace.update({ where: { id: workspaceId }, data: { featureFlagsJson: workspace.featureFlagsJson } });
    const setPolicy = (scopeIds: string[], business = false) => db.workspace.update({
      where: { id: workspaceId },
      data: { featureFlagsJson: JSON.stringify({
        ...JSON.parse(workspace.featureFlagsJson ?? "{}"),
        sharedBusinessAiPolicyScopes: scopeIds,
        ...(business && { businessActionAccess: true, businessActionCapabilities: [OUTSOURCE_AGENCY_LIST_SCOPE] }),
      }) },
    });
    const revoke = new Set<string>();
    try {
      expect(await readAiDeviceIdentity(mintAiDeviceSecret("access").value, now)).toBeNull();
      await expect(request([optedInScope])).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect((await readCatalog()).shared.some(({ id }) => id === optedInScope)).toBe(false);
      await setPolicy([optedInScope, ...otherScopes]);

      if (managerOnly) {
        await expect(request([optedInScope], WorkspaceRole.OWNER)).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect((await readCatalog()).shared.some(({ id }) => id === optedInScope)).toBe(false);
        await setRole(WorkspaceRole.OWNER);
        const pending = await request([optedInScope]);
        revoke.add(pending.id);
        await setRole(WorkspaceRole.MEMBER);
        await expect(decideMemberAgentConnection({ workspaceId, connectionId: pending.id, decision: "approve", actor, now }))
          .rejects.toMatchObject({ code: "FORBIDDEN" });
        await revokeMemberAgentConnection({ workspaceId, connectionId: pending.id, actor, now });
        revoke.delete(pending.id);
        await setRole(WorkspaceRole.ADMIN);
      }
      expect((await readCatalog()).shared.find(({ id }) => id === optedInScope)).toMatchObject({ label, state: "unapproved" });
      const unrelated = await request(["identity.read"]);
      revoke.add(unrelated.id);

      async function approveAndClaim(scopeIds: string[]) {
        const connection = await request(scopeIds);
        revoke.add(connection.id);
        const decision = { workspaceId, connectionId: connection.id, decision: "approve" as const, now };
        const source = `198.18.${++fixtureNetwork}.42`;
        const pair = await requestAiDevicePairing({ clientType: "codex", source, deviceLabel: "Managed test device", now });
        const binding = {
          authSessionId: session.id, userId: member.userId, workspaceId, connectionId: connection.id,
          userCode: pair.userCode, source, now,
        };
        expect(await claimAiDevice(pair.pollSecret, now)).toMatchObject({ status: "pending" });
        await expect(lookupAiDevicePairing(binding)).rejects.toMatchObject({ code: "forbidden" });
        if (!managerOnly) {
          await expect(decideMemberAgentConnection({ ...decision, actor: member })).rejects.toMatchObject({ code: "FORBIDDEN" });
        }
        await decideMemberAgentConnection({ ...decision, actor });
        await expect(lookupAiDevicePairing({ ...binding, workspaceId: "unrelated-fixture-workspace" }))
          .rejects.toMatchObject({ code: "forbidden" });
        await expect(lookupAiDevicePairing({ ...binding, userId: actor.userId }))
          .rejects.toMatchObject({ code: "reauthentication_required" });
        await expect(lookupAiDevicePairing({ ...binding, connectionId: unrelated.id }))
          .rejects.toMatchObject({ code: "forbidden" });
        expect(await db.aiDeviceGrant.count({ where: { connectionId: connection.id } })).toBe(0);
        const lookup = await lookupAiDevicePairing(binding);
        await expect(bindAiDevicePairing({ ...binding, pairingId: lookup.pairingId, password: fixturePassword }))
          .resolves.toEqual({ status: "bound" });
        const grant = await claimAiDevice(pair.pollSecret, afterPoll);
        if (grant.status !== "claimed") throw new Error("Missing fixture credentials");
        expect(await readAiDeviceIdentity(grant.accessToken, afterPoll)).toMatchObject({
          subjectId: member.userId, workspaceId, connectionId: connection.id, scopes: scopeIds,
        });
        return { ...grant, connectionId: connection.id };
      }

      const mixed = await approveAndClaim([...retainedScopes, optedInScope]);
      expect((await readCatalog()).shared.find(({ id }) => id === optedInScope)?.state).toBe("approved");
      const scopeOnly = await approveAndClaim([optedInScope]);
      if (managerOnly) {
        await setRole(WorkspaceRole.MEMBER);
        expect((await readCatalog()).shared.some(({ id }) => id === optedInScope)).toBe(false);
        expect((await readAiDeviceIdentity(mixed.accessToken, afterPoll))?.scopes).toEqual(["identity.read"]);
        expect(await readAiDeviceIdentity(scopeOnly.accessToken, afterPoll)).toBeNull();
        await setRole(WorkspaceRole.ADMIN);
      }
      if (agencyList) {
        await db.membership.update({ where: { id: membership.id }, data: { status: MembershipStatus.INACTIVE } });
        expect(await readAiDeviceIdentity(mixed.accessToken, afterPoll)).toBeNull();
        await db.membership.update({ where: { id: membership.id }, data: {
          status: MembershipStatus.ACTIVE, accessScope: "fixture.external",
        } });
        expect(await readAiDeviceIdentity(mixed.accessToken, afterPoll)).toBeNull();
        await db.membership.update({ where: { id: membership.id }, data: { accessScope: null } });
        await setPolicy([optedInScope, CALL_QC_READOUT_SCOPE]);
        expect((await readAiDeviceIdentity(mixed.accessToken, afterPoll))?.scopes)
          .toEqual(["identity.read", CALL_QC_READOUT_SCOPE, optedInScope]);
        await setPolicy([optedInScope, ...otherScopes], true);
        enableBusinessActionChannel([optedInScope]);
        const direct = await claimBusinessAccessToken(
          { actor: { ...member, role: WorkspaceRole.ADMIN }, workspaceId, membershipId: membership.id },
          { actor, workspaceId, membershipId }, [optedInScope], await databaseNow(),
        );
        expect(await classifyBusinessActionAccessToken(direct.accessToken)).toMatchObject({ ok: true, scopes: [optedInScope] });
        expect(await classifyBusinessActionAccessToken(mixed.accessToken)).toEqual({ ok: false, code: "token_invalid" });
        expect(await readAiDeviceIdentity(direct.accessToken, afterPoll)).toBeNull();
        await setPolicy(otherScopes, true);
        expect((await readAiDeviceIdentity(mixed.accessToken, afterPoll))?.scopes).toEqual(retainedScopes);
        expect(await classifyBusinessActionAccessToken(direct.accessToken)).toMatchObject({ ok: true, scopes: [optedInScope] });
        await revokeMemberAgentConnection({ workspaceId, connectionId: direct.connectionId, actor, now: await databaseNow() });
        await setPolicy([optedInScope, ...otherScopes]);
      }
      const revoked = await approveAndClaim([optedInScope]);
      await revokeMemberAgentConnection({ workspaceId, connectionId: revoked.connectionId, actor, now: afterPoll });
      revoke.delete(revoked.connectionId);
      expect(await readAiDeviceIdentity(revoked.accessToken, afterPoll)).toBeNull();
      expect(await refreshAiDevice(revoked.refreshToken, afterPoll)).toBeNull();
      await setPolicy(otherScopes);
      expect((await readCatalog()).shared.some(({ id }) => id === optedInScope)).toBe(false);
      expect((await readAiDeviceIdentity(mixed.accessToken, afterPoll))?.scopes).toEqual(retainedScopes);
      expect(await readAiDeviceIdentity(scopeOnly.accessToken, afterPoll)).toBeNull();
      await db.$transaction(async (tx) => {
        expect((await readAiDeviceIdentityInTransaction(tx, mixed.accessToken, afterPoll))?.scopes).toEqual(retainedScopes);
        expect(await readAiDeviceIdentityInTransaction(tx, scopeOnly.accessToken, afterPoll)).toBeNull();
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
      expect(await refreshAiDevice(mixed.refreshToken, afterPoll)).toMatchObject({ identity: { scopes: retainedScopes } });
      expect(await refreshAiDevice(scopeOnly.refreshToken, afterPoll)).toBeNull();
    } finally {
      await restorePolicy();
      for (const connectionId of revoke) await revokeMemberAgentConnection({ workspaceId, connectionId, actor, now: afterPoll });
    }
  });

  it("invalidates bound and active devices when account recovery changes the password generation", async () => {
    const first = await requestBoundFixture();
    const pending = await requestBoundFixture();
    const grant = await claimAiDevice(first.pair.pollSecret, now);
    if (grant.status !== "claimed") throw new Error("Missing fixture credential");
    const changed = new Date(now.getTime() + 1);
    await db.user.update({ where: { id: actor.userId }, data: { passwordSetAt: changed } });
    try {
      expect(await readAiDeviceIdentity(grant.accessToken, changed)).toBeNull();
      expect(await refreshAiDevice(grant.refreshToken, changed)).toBeNull();
      expect(await claimAiDevice(pending.pair.pollSecret, changed)).toEqual({ status: "expired" });
    } finally {
      await revokeAiDevice(grant.refreshToken, changed);
      await revokeMemberAgentConnection({ workspaceId, connectionId: pending.connection.id, actor, now: changed });
    }
  });

  it("does not revive credentials when the same membership is reactivated", async () => {
    const first = await requestBoundFixture();
    const pending = await requestBoundFixture();
    const grant = await claimAiDevice(first.pair.pollSecret, now);
    if (grant.status !== "claimed") throw new Error("Missing fixture credential");
    const membership = await db.membership.findUniqueOrThrow({ where: { id: membershipId } });
    await db.membership.update({ where: { id: membershipId }, data: { status: MembershipStatus.INACTIVE } });
    expect(await readAiDeviceIdentity(grant.accessToken, now)).toBeNull();
    await db.membership.update({
      where: { id: membershipId },
      data: { status: MembershipStatus.ACTIVE, joinedAt: new Date(membership.joinedAt.getTime() + 1) },
    });
    try {
      expect(await readAiDeviceIdentity(grant.accessToken, now)).toBeNull();
      expect(await refreshAiDevice(grant.refreshToken, now)).toBeNull();
      expect(await claimAiDevice(pending.pair.pollSecret, now)).toEqual({ status: "expired" });
    } finally {
      await revokeAiDevice(grant.refreshToken, now);
      await revokeMemberAgentConnection({ workspaceId, connectionId: pending.connection.id, actor, now });
      await db.membership.update({ where: { id: membershipId }, data: { joinedAt: membership.joinedAt } });
    }
  });

  it("refuses a new pairing with a previous membership approval but accepts a fresh approval", async () => {
    const apply = async (time: Date) => {
      const request = await requestMemberAgentConnection({
        workspaceId, membershipId, actor, clientType: "codex", deviceLabel: "Membership fixture",
        resourceType: "shared_business_read", scopeIds: ["identity.read"], now: time,
      });
      return decideMemberAgentConnection({ workspaceId, connectionId: request.id, actor, decision: "approve", now: time });
    };
    const stale = await apply(now);
    const returnedAt = new Date(now.getTime() + 60_000);
    await db.membership.update({ where: { id: membershipId }, data: { status: MembershipStatus.INACTIVE } });
    await db.membership.update({ where: { id: membershipId }, data: { status: MembershipStatus.ACTIVE, joinedAt: returnedAt } });
    const connectionIds = [stale.id];
    try {
      const current = await apply(returnedAt);
      connectionIds.push(current.id);
      const source = "203.0.113.41";
      const pair = await requestAiDevicePairing({ clientType: "codex", source, deviceLabel: "Rejoined fixture", now: returnedAt });
      const session = await db.authSession.create({ data: {
        userId: actor.userId, activeWorkspaceId: workspaceId, providerType: "PASSWORD",
        sessionKeyHash: digestAiDeviceSecret(`rejoined-${suffix}`), expiresAt: new Date(returnedAt.getTime() + 3_600_000),
      } });
      const input = {
        authSessionId: session.id, userId: actor.userId, workspaceId, connectionId: current.id,
        userCode: pair.userCode, source, now: returnedAt,
      };
      expect(await db.memberAgentConnection.findUniqueOrThrow({ where: { id: stale.id } }))
        .toMatchObject({ status: "shared_approved", decidedAt: now });
      await expect(lookupAiDevicePairing({ ...input, connectionId: stale.id })).rejects.toMatchObject({ code: "forbidden" });
      const lookup = await lookupAiDevicePairing(input);
      await expect(bindAiDevicePairing({
        ...input, connectionId: stale.id, pairingId: lookup.pairingId, password: fixturePassword,
      })).rejects.toMatchObject({ code: "forbidden" });
      expect(await db.aiDeviceGrant.count({ where: { connectionId: stale.id } })).toBe(0);
      expect(await db.$transaction(async tx => {
        const identity = { subjectId: actor.userId, workspaceId, resource: audience, clientType: "codex" as const };
        const member = await readApprovalMembership(tx, identity);
        if (!member) throw new Error("Fixture member was not admitted");
        return readApprovalProjection(tx, identity, member, returnedAt);
      })).toMatchObject({ state: "approved", scopeIds: ["identity.read"] });
      expect(await bindAiDevicePairing({ ...input, pairingId: lookup.pairingId, password: fixturePassword })).toEqual({ status: "bound" });
      const answer = await claimAiDevice(pair.pollSecret, returnedAt);
      expect(answer).toMatchObject({ status: "claimed", identity: { connectionId: current.id } });
    } finally {
      for (const connectionId of connectionIds)
        await revokeMemberAgentConnection({ workspaceId, connectionId, actor, now: returnedAt });
      await db.membership.update({ where: { id: membershipId }, data: { joinedAt: now } });
    }
  });

  it("applies the live deployment workspace allowlist to claim, refresh and introspection", async () => {
    const oldSlugs = process.env.HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SLUGS;
    const oldKeys = process.env.HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SYSTEM_KEYS;
    process.env.HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SLUGS = workspaceSlug;
    delete process.env.HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SYSTEM_KEYS;
    const first = await requestBoundFixture();
    const pending = await requestBoundFixture();
    const grant = await claimAiDevice(first.pair.pollSecret, now);
    if (grant.status !== "claimed") throw new Error("Missing fixture credential");
    try {
      expect(await readAiDeviceIdentity(grant.accessToken, now)).toMatchObject({ workspaceId });
      process.env.HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SLUGS = "different-fixture";
      expect(await readAiDeviceIdentity(grant.accessToken, now)).toBeNull();
      expect(await refreshAiDevice(grant.refreshToken, now)).toBeNull();
      expect(await claimAiDevice(pending.pair.pollSecret, now)).toEqual({ status: "expired" });
    } finally {
      if (oldSlugs === undefined) delete process.env.HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SLUGS;
      else process.env.HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SLUGS = oldSlugs;
      if (oldKeys === undefined) delete process.env.HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SYSTEM_KEYS;
      else process.env.HELM_DEPLOYMENT_ALLOWED_WORKSPACE_SYSTEM_KEYS = oldKeys;
      await revokeAiDevice(grant.refreshToken, now);
      await revokeMemberAgentConnection({ workspaceId, connectionId: pending.connection.id, actor, now });
    }
  });

  it("commits a browser rejection before subsequent device claims", async () => {
    const requested = await requestMemberAgentConnection({
      workspaceId, membershipId, actor, clientType: "codex", deviceLabel: "Managed fixture",
      resourceType: "shared_business_read", scopeIds: ["identity.read"], now,
    });
    await decideMemberAgentConnection({ workspaceId, connectionId: requested.id, actor, decision: "approve", now });
    const pair = await requestAiDevicePairing({ clientType: "codex", source: "203.0.113.18", deviceLabel: "Fixture to reject", now });
    const session = await db.authSession.create({ data: {
      userId: actor.userId, activeWorkspaceId: workspaceId, providerType: "PASSWORD",
      sessionKeyHash: digestAiDeviceSecret(`rejection-fixture-${suffix}`), expiresAt: new Date(now.getTime() + 3600_000),
    } });
    const input = {
      authSessionId: session.id, userId: actor.userId, workspaceId, connectionId: requested.id,
      userCode: pair.userCode, source: "203.0.113.18", now,
    };
    const lookup = await lookupAiDevicePairing(input);
    await expect(rejectAiDevicePairing({ ...input, pairingId: "other-fixture" })).rejects.toMatchObject({ code: "pairing_code_invalid" });
    expect(await rejectAiDevicePairing({ ...input, pairingId: lookup.pairingId })).toEqual({ status: "cancelled" });
    expect(await claimAiDevice(pair.pollSecret, now)).toEqual({ status: "cancelled" });
    expect(await db.aiDeviceGrant.count({ where: { connectionId: requested.id } })).toBe(0);
    const app = await db.memberAgentConnection.findUniqueOrThrow({ where: { id: requested.id } });
    expect(app.status).toBe("shared_approved");
    await revokeMemberAgentConnection({ workspaceId, connectionId: requested.id, actor, now });
  });

  it("does not issue a bound grant while the dedicated resource service identity is missing", async () => {
    const { pair, connection } = await requestBoundFixture();
    const valid = process.env.HELM_SHARED_AI_INTROSPECTION_SECRET;
    delete process.env.HELM_SHARED_AI_INTROSPECTION_SECRET;
    try {
      // Report only status even on regression; never echo a fixture grant.
      const result = await claimAiDevice(pair.pollSecret, now).then(
        (answer) => ({ status: answer.status }),
        (error: { code?: string }) => ({ code: error.code }),
      );
      expect(result).toEqual({ code: "unavailable" });
      expect(await db.aiDeviceGrant.count({ where: { connectionId: connection.id } })).toBe(0);
    } finally {
      if (valid !== undefined) process.env.HELM_SHARED_AI_INTROSPECTION_SECRET = valid;
      await revokeMemberAgentConnection({ workspaceId, connectionId: connection.id, actor, now });
    }
  });

  it("counts current devices in this membership and refuses the fourth active claim", async () => {
    const credentials: string[] = [];
    try {
      for (let i = 0; i < 3; i++) {
        const { pair } = await requestBoundFixture();
        const answer = await claimAiDevice(pair.pollSecret, now);
        expect(answer.status).toBe("claimed");
        if (answer.status === "claimed") credentials.push(answer.refreshToken);
      }
      const { pair, connection } = await requestBoundFixture();
      const result = await claimAiDevice(pair.pollSecret, now).then(
        answer => ({ status: answer.status }), (error: { code?: string }) => ({ code: error.code }),
      );
      expect(result).toEqual({ code: "state_conflict" });
      expect(await db.aiDeviceGrant.count({ where: { connectionId: connection.id } })).toBe(0);
      await revokeMemberAgentConnection({ workspaceId, connectionId: connection.id, actor, now });
    } finally {
      for (const token of credentials) await revokeAiDevice(token, now);
    }
  });

  it("treats two concurrent refreshes as one rotation and revokes that family on replay", async () => {
    const { pair } = await requestBoundFixture();
    const grant = await claimAiDevice(pair.pollSecret, now);
    if (grant.status !== "claimed") throw new Error("Missing fixture credential");
    const when = new Date(now.getTime() + 10_000);
    const motions = await Promise.all([refreshAiDevice(grant.refreshToken, when), refreshAiDevice(grant.refreshToken, when)]);
    expect(motions.map(item => item?.status ?? "denied").sort()).toEqual(["claimed", "denied"]);
    const replacement = motions.find(item => item !== null);
    if (!replacement) throw new Error("Missing rotated fixture");
    expect(await readAiDeviceIdentity(replacement.accessToken, when)).toBeNull();
  });
});
