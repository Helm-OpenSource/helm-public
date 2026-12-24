import { randomUUID } from "node:crypto";
import { MembershipStatus, WorkspaceRole } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, getCurrentWorkspaceSession: vi.fn(actual.getCurrentWorkspaceSession) };
});
vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return { ...actual, writeAuditLog: vi.fn(actual.writeAuditLog) };
});

import { POST as importContacts } from "@/app/api/imports/csv/contacts/route";
import { POST as previewContacts } from "@/app/api/imports/csv/contacts/preview/route";
import { GET as readWebsite, POST as updateWebsite } from "@/app/api/settings/member-agent-connections/route";
import { GET as lookupReceipt } from "@/app/api/settings/member-agent-connections/session-receipt/route";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { writeAuditLog } from "@/lib/audit";
import { db } from "@/lib/db";
import {
  addBusinessMember, businessRequest, claimBusinessAccessToken, createBusinessWorkspace,
  databaseNow, enableBusinessActionChannel, type FixtureMember,
} from "./business-action.mysql-test-fixtures";
import { CONTACT_CSV_CAPABILITIES, CONTACT_CSV_ROUTES } from "./business-action-caller";
import { claimBusinessActionDevice, requestBusinessActionPairing } from "./business-action-device";
import { digestAiDeviceSecret } from "./device-contract";

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
if (process.env.HELM_SESSION_RECEIPT_MYSQL_REQUIRED === "1" && !databaseUrl) {
  throw new Error("Session receipt tests require an isolated MySQL URL.");
}
const mysql = databaseUrl ? describe.sequential : describe.skip;
const route = "settings/member-agent-connections/session-receipt:GET";
const routes = [route, CONTACT_CSV_ROUTES.preview, CONTACT_CSV_ROUTES.import];
const website = "https://issuer.example.test/api/settings/member-agent-connections";
const terminal = "https://site.example.test/api/" + route.split(":")[0];
const capability = "platform.ai-access.session-receipt";
const unrelated = "platform.runtime-cache.health";
const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;

mysql("confirmed own terminal session receipts", () => {
  let member: FixtureMember, owner: FixtureMember, elsewhere: FixtureMember, elsewhereOwner: FixtureMember;

  beforeAll(async () => {
    if (!databaseUrl || process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    const parsed = new URL(databaseUrl);
    if (parsed.protocol !== "mysql:" || !["localhost", "127.0.0.1"].includes(parsed.hostname) ||
        !/^[a-zA-Z0-9_]+$/u.test(parsed.pathname.slice(1))) throw new Error("Use a local MySQL fixture.");
    enableBusinessActionChannel(routes);
    const now = await databaseNow();
    const first = await createBusinessWorkspace(`session-a-${suffix}`, [capability, unrelated]);
    const second = await createBusinessWorkspace(`session-b-${suffix}`, [capability]);
    const email = `operator-${suffix}@example.test`;
    member = await addBusinessMember(first, email, WorkspaceRole.MEMBER, now);
    owner = await addBusinessMember(first, `owner-${suffix}@example.test`, WorkspaceRole.OWNER, now);
    elsewhere = await addBusinessMember(second, email, WorkspaceRole.MEMBER, now);
    elsewhereOwner = await addBusinessMember(second, `other-owner-${suffix}@example.test`, WorkspaceRole.OWNER, now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    enableBusinessActionChannel(routes);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  async function websiteSession(viewer: FixtureMember) {
    const session = await db.authSession.create({ data: {
      userId: viewer.actor.userId, activeWorkspaceId: viewer.workspaceId, providerType: "PASSWORD",
      sessionKeyHash: digestAiDeviceSecret(randomUUID()),
      expiresAt: new Date((await databaseNow()).getTime() + 3_600_000),
    } });
    vi.mocked(getCurrentWorkspaceSession).mockImplementation(async () => {
      const membership = await db.membership.findUniqueOrThrow({ where: { id: viewer.membershipId }, include: { workspace: true, user: true } });
      return {
        authSessionId: session.id, membership, user: membership.user, workspace: membership.workspace, accessState: "ACTIVE",
      } as Awaited<ReturnType<typeof getCurrentWorkspaceSession>>;
    });
    return session;
  }

  const action = (body: object, headers: Record<string, string> = {}) => updateWebsite(new Request(website, {
    method: "POST", headers: { origin: "https://issuer.example.test", "sec-fetch-site": "same-origin",
      "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  }));
  const receipt = (token: string | null, ref: string) => lookupReceipt(businessRequest(terminal + "?receiptRef=" + ref, token));

  async function repair(connectionId: string) {
    const connection = await db.memberAgentConnection.findUniqueOrThrow({ where: { id: connectionId } });
    const pair = await requestBusinessActionPairing({ deviceLabel: "Replacement terminal", source: "203.0.113.7" });
    const user = await db.user.findUniqueOrThrow({ where: { id: member.actor.userId } });
    const membership = await db.membership.findUniqueOrThrow({ where: { id: member.membershipId } });
    await db.aiDevicePairing.update({ where: { pollDigest: digestAiDeviceSecret(pair.pollSecret) }, data: {
      status: "bound", boundConnectionId: connection.id, boundVersion: connection.version, codeDigest: null,
      passwordSetAt: user.passwordSetAt, membershipJoinedAt: membership.joinedAt,
    } });
    const claimed = await claimBusinessActionDevice(pair.pollSecret);
    if (claimed.status !== "claimed") throw new Error("Could not claim the replacement terminal.");
    return claimed.accessToken;
  }

  it("requires confirmation of the current own session and isolates its original receipt after re-pairing", async () => {
    const now = await databaseNow();
    const target = await claimBusinessAccessToken(member, owner, [capability], now);
    const reader = await claimBusinessAccessToken(member, owner, [capability], now);
    const admin = await addBusinessMember(member.workspaceId, `fixture-admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    const differentUser = await claimBusinessAccessToken(admin, owner, [capability], now);
    const otherWorkspace = await claimBusinessAccessToken(elsewhere, elsewhereOwner, [capability], now);
    const noScope = await claimBusinessAccessToken(member, owner, [unrelated], now);
    const websiteSignIn = await websiteSession(member);
    const overview = await (await readWebsite()).json();
    const sessionRef = overview.ownBusinessSessionRefs[target.connectionId];
    expect(sessionRef).toMatch(/^[a-f0-9]{64}$/u);
    expect(overview.ownBusinessSessionRefs[differentUser.connectionId]).toBeUndefined();
    expect(overview.ownBusinessSessionRefs[otherWorkspace.connectionId]).toBeUndefined();
    const command = { action: "end_own_session", connectionId: target.connectionId, sessionRef };
    expect((await action({ action: "end_session", connectionId: target.connectionId })).status).toBe(409);
    expect((await action(command, { origin: "https://other.example.test" })).status).toBe(403);
    expect((await action({ ...command, sessionRef: "f".repeat(64) })).status).toBe(409);
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: target.connectionId } })).revokedAt).toBeNull();

    const responses = await Promise.all([action(command), action(command)]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    const [first, second] = await Promise.all(responses.map((r) => r.json()));
    expect(first).toEqual({ receiptRef: expect.any(String), endedAt: expect.any(String), state: "ended", approvalRetained: true });
    expect(second).toEqual(first);
    expect(await db.auditLog.count({ where: { targetId: target.connectionId, actionType: "BUSINESS_ACTION_DEVICE_REVOKED" } })).toBe(1);
    expect((await db.memberAgentConnection.findUniqueOrThrow({ where: { id: target.connectionId } })).status).toBe("action_approved");
    expect((await (await readWebsite()).json()).ownBusinessSessionReceipts).toContainEqual(first);

    expect((await receipt(target.accessToken, first.receiptRef)).status).toBe(401);
    const readback = await receipt(reader.accessToken, first.receiptRef);
    expect(readback.status).toBe(200);
    expect(await readback.json()).toEqual({ success: true, data: first });
    expect((await receipt(differentUser.accessToken, first.receiptRef)).status).toBe(404);
    expect((await receipt(otherWorkspace.accessToken, first.receiptRef)).status).toBe(404);
    expect((await receipt(noScope.accessToken, first.receiptRef)).status).toBe(403);

    const replacement = await repair(target.connectionId);
    expect((await action(command)).status).toBe(409);
    expect((await receipt(replacement, first.receiptRef)).status).toBe(200);
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: target.connectionId } })).revokedAt).toBeNull();

    await db.authSession.update({ where: { id: websiteSignIn.id }, data: { revokedAt: await databaseNow() } });
    const nextSelection = (await (await readWebsite()).json()).ownBusinessSessionRefs[target.connectionId];
    expect((await action({ ...command, sessionRef: nextSelection })).status).toBe(403);
  });

  it.each(["deployment", "workspace"])("ends only the selected session on the website when the %s channel is closed", async (closedBy) => {
    const scopes = [capability, CONTACT_CSV_CAPABILITIES.preview, CONTACT_CSV_CAPABILITIES.import];
    const workspaceId = await createBusinessWorkspace(`session-closed-${closedBy}-${suffix}`, scopes);
    const now = await databaseNow();
    const viewer = await addBusinessMember(workspaceId, `viewer-${closedBy}-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    const approver = await addBusinessMember(workspaceId, `approver-${closedBy}-${suffix}@example.test`, WorkspaceRole.OWNER, now);
    const target = await claimBusinessAccessToken(viewer, approver, [capability], now);
    const writer = await claimBusinessAccessToken(viewer, approver, scopes, now);
    const approved = await db.memberAgentConnection.findUniqueOrThrow({ where: { id: target.connectionId } });
    await websiteSession(viewer);
    const before = await (await readWebsite()).json();
    const sessionRef = before.ownBusinessSessionRefs[target.connectionId];
    expect(sessionRef).toMatch(/^[a-f0-9]{64}$/u);

    // Prepare an otherwise valid command through a workspace administrator's existing terminal.
    const csvUrl = "https://site.example.test/api/imports/csv/contacts";
    const csvText = "name,email\nFixture person,person@example.test";
    const csvRequest = (url: string, body: object) => new Request(url, {
      method: "POST", headers: { authorization: `Bearer ${writer.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const preview = await previewContacts(csvRequest(csvUrl + "/preview", { csvText }));
    expect(preview.status).toBe(200);
    const { contentHash } = await preview.json();
    const command = { action: "end_own_session", connectionId: target.connectionId, sessionRef };
    const approvedWorkspace = await db.workspace.findUniqueOrThrow({ where: { id: workspaceId } });
    const otherResource = "https://other.example.test/business-actions";
    vi.stubEnv("HELM_BUSINESS_ACTION_RESOURCE", otherResource);
    expect((await action(command)).status).toBe(409);
    expect((await (await readWebsite()).json()).ownBusinessSessionRefs[target.connectionId]).toBeUndefined();
    enableBusinessActionChannel(routes);
    await db.workspace.update({ where: { id: workspaceId }, data: { featureFlagsJson: JSON.stringify({
      memberMcp: true, businessActionAccess: true, businessActionCapabilities: [unrelated],
    }) } });
    expect((await action(command)).status).toBe(409);
    expect((await (await readWebsite()).json()).ownBusinessSessionRefs[target.connectionId]).toBeUndefined();
    await db.workspace.update({ where: { id: workspaceId }, data: { featureFlagsJson: approvedWorkspace.featureFlagsJson } });

    if (closedBy === "deployment") {
      vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
      vi.stubEnv("HELM_BUSINESS_ACTION_RESOURCE", otherResource);
      expect((await action(command)).status).toBe(409);
      expect((await (await readWebsite()).json()).ownBusinessSessionRefs[target.connectionId]).toBeUndefined();
      vi.stubEnv("HELM_BUSINESS_ACTION_RESOURCE", "invalid-resource");
      expect((await action(command)).status).toBe(409);
      expect((await (await readWebsite()).json()).ownBusinessSessionRefs).toEqual({});
      vi.stubEnv("HELM_BUSINESS_ACTION_RESOURCE", "");
    } else {
      await db.workspace.update({ where: { id: workspaceId }, data: { featureFlagsJson: '{"memberMcp":true}' } });
    }
    const closed = await (await readWebsite()).json();
    expect(closed.businessAction).toBeNull();
    expect(closed.businessSessions).toEqual({});
    expect(closed.ownBusinessSessionRefs[target.connectionId]).toBe(sessionRef);
    expect((await action({ action: "request", resourceType: "business_action", clientType: "operator_cli",
      deviceLabel: "Second terminal", scopeIds: [capability] })).ok).toBe(false);
    const deniedWrite = await importContacts(csvRequest(csvUrl, { csvText, expectedHash: contentHash, operationKey: randomUUID() }));
    expect(deniedWrite.status).toBe(closedBy === "deployment" ? 404 : 401);
    expect(await db.importJob.count({ where: { workspaceId } })).toBe(0);
    expect(await db.contact.count({ where: { workspaceId } })).toBe(0);

    expect((await action(command, { "sec-fetch-site": "same-site" })).status).toBe(403);
    expect((await action(command, { authorization: `Bearer ${writer.accessToken}` })).status).toBe(403);
    expect((await action({ ...command, sessionRef: closed.ownBusinessSessionRefs[writer.connectionId] })).status).toBe(409);
    const expectedGrant = await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: target.connectionId } });
    expect(expectedGrant.revokedAt).toBeNull();

    const ended = await action(command);
    expect(ended.status).toBe(200);
    const confirmation = await ended.json();
    expect(confirmation).toEqual({ receiptRef: expect.any(String), endedAt: expect.any(String), state: "ended", approvalRetained: true });
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { id: expectedGrant.id } })).revokedAt).not.toBeNull();
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: writer.connectionId } })).revokedAt).toBeNull();
    expect(await db.memberAgentConnection.findUniqueOrThrow({ where: { id: target.connectionId } })).toEqual(approved);
    const reopenedPage = await (await readWebsite()).json();
    expect(reopenedPage.ownBusinessSessionRefs[target.connectionId]).toBeUndefined();
    expect(reopenedPage.ownBusinessSessionReceipts).toContainEqual(confirmation);
    expect((await receipt(writer.accessToken, confirmation.receiptRef)).status).toBe(closedBy === "deployment" ? 404 : 401);

    await db.workspace.update({ where: { id: workspaceId }, data: { featureFlagsJson: approvedWorkspace.featureFlagsJson } });
    enableBusinessActionChannel(routes);
    const readback = await receipt(writer.accessToken, confirmation.receiptRef);
    expect(readback.status).toBe(200);
    expect(await readback.json()).toEqual({ success: true, data: confirmation });
    expect((await receipt(target.accessToken, confirmation.receiptRef)).status).toBe(401);
  }, 30_000);

  it("lets a regular member end their own listed session with the terminal channel closed", async () => {
    const now = await databaseNow();
    const target = await claimBusinessAccessToken(member, owner, [capability], now);
    await websiteSession(member);
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
    const { ownBusinessSessionRefs, canManageApprovers } = await (await readWebsite()).json();
    expect(canManageApprovers).toBe(false);
    const response = await action({ action: "end_own_session", connectionId: target.connectionId,
      sessionRef: ownBusinessSessionRefs[target.connectionId] });
    expect(response.status).toBe(200);
    const receipt = await response.json();
    expect(receipt).toMatchObject({ state: "ended", approvalRetained: true });
    expect((await (await readWebsite()).json()).ownBusinessSessionReceipts).toContainEqual(receipt);
  });

  it("offers a session to end only inside today's limits, and every unexpired one while the limits are unreadable", async () => {
    const now = await databaseNow();
    const target = await claimBusinessAccessToken(member, owner, [capability], now);
    await websiteSession(member);
    const listed = async () => (await (await readWebsite()).json()).ownBusinessSessionRefs as Record<string, string>;
    const age = (seconds: number) => new Date(now.getTime() - seconds * 1000);
    try {
      expect(await listed()).toHaveProperty(target.connectionId);
      // Unused for longer than the 24-hour idle limit: ended, not offered.
      await db.aiDeviceGrant.update({ where: { connectionId: target.connectionId }, data: { issuedAt: age(86_460), lastRefreshAt: age(86_430) } });
      expect(await listed()).not.toHaveProperty(target.connectionId);
      // Recently used but older than a shortened absolute limit: ended, not offered.
      await db.aiDeviceGrant.update({ where: { connectionId: target.connectionId }, data: { lastRefreshAt: age(60) } });
      expect(await listed()).toHaveProperty(target.connectionId);
      vi.stubEnv("HELM_BUSINESS_ACTION_SESSION_SECONDS", "3600");
      vi.stubEnv("HELM_BUSINESS_ACTION_IDLE_SECONDS", "900");
      expect(await listed()).not.toHaveProperty(target.connectionId);
      // Limits that cannot be read close the channel; the session is still offered so the member can end it.
      vi.stubEnv("HELM_BUSINESS_ACTION_IDLE_SECONDS", "not-a-number");
      expect(await listed()).toHaveProperty(target.connectionId);
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_SESSION_SECONDS", "");
      vi.stubEnv("HELM_BUSINESS_ACTION_IDLE_SECONDS", "");
      // Frees the member's open-connection allowance for the tests after this one.
      await db.memberAgentConnection.update({ where: { id: target.connectionId }, data: { status: "revoked" } });
    }
  });

  it("refuses mismatched ownership, expired or invalidated standing, and preserves separate management", async () => {
    const now = await databaseNow();
    const workspaceId = await createBusinessWorkspace(`session-standing-${suffix}`, [capability]);
    const viewer = await addBusinessMember(workspaceId, `standing-viewer-${suffix}@example.test`, WorkspaceRole.MEMBER, now);
    const approver = await addBusinessMember(workspaceId, `standing-owner-${suffix}@example.test`, WorkspaceRole.OWNER, now);
    const target = await claimBusinessAccessToken(viewer, approver, [capability], now);
    await websiteSession(viewer);
    const { ownBusinessSessionRefs } = await (await readWebsite()).json();
    const command = { action: "end_own_session", connectionId: target.connectionId, sessionRef: ownBusinessSessionRefs[target.connectionId] };
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
    await websiteSession(approver);
    expect((await action(command)).status).toBe(404);
    await websiteSession(elsewhere);
    expect((await action(command)).status).toBe(404);
    await websiteSession(viewer);
    const grant = await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: target.connectionId } });
    const approval = await db.memberAgentConnection.findUniqueOrThrow({ where: { id: target.connectionId } });
    vi.stubEnv("APP_URL", "broken");
    expect((await action(command)).status).toBe(403);
    vi.stubEnv("APP_URL", "https://issuer.example.test");
    await db.aiDeviceGrant.update({ where: { id: grant.id }, data: { expiresAt: new Date(0) } });
    expect((await action(command)).status).toBe(409);
    await db.aiDeviceGrant.update({ where: { id: grant.id }, data: { expiresAt: grant.expiresAt } });
    await db.memberAgentConnection.update({ where: { id: target.connectionId }, data: { version: { increment: 1 } } });
    expect((await action(command)).status).toBe(409);
    await db.memberAgentConnection.update({ where: { id: target.connectionId }, data: { version: approval.version, claimDeadlineAt: new Date(0) } });
    expect((await action(command)).status).toBe(409);
    await db.memberAgentConnection.update({ where: { id: target.connectionId }, data: { claimDeadlineAt: approval.claimDeadlineAt, status: "revoked" } });
    expect((await action(command)).status).toBe(409);
    await db.memberAgentConnection.update({ where: { id: target.connectionId }, data: { status: approval.status } });
    await db.aiDeviceGrant.update({ where: { id: grant.id }, data: { passwordSetAt: new Date(0) } });
    expect((await (await readWebsite()).json()).ownBusinessSessionRefs[target.connectionId]).toBeUndefined();
    expect((await action(command)).status).toBe(409);
    await db.aiDeviceGrant.update({ where: { id: grant.id }, data: { passwordSetAt: grant.passwordSetAt } });
    const currentLogin = await getCurrentWorkspaceSession();
    await db.membership.update({ where: { id: viewer.membershipId }, data: { status: MembershipStatus.INACTIVE } });
    expect((await (await readWebsite()).json()).ownBusinessSessionRefs).toEqual({});
    vi.mocked(getCurrentWorkspaceSession).mockResolvedValueOnce(currentLogin);
    expect((await action(command)).status).toBe(409);
    await db.membership.update({ where: { id: viewer.membershipId }, data: { status: MembershipStatus.ACTIVE } });
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { id: grant.id } })).revokedAt).toBeNull();
    expect(await db.auditLog.count({ where: { targetId: target.connectionId, actionType: "BUSINESS_ACTION_DEVICE_REVOKED" } })).toBe(0);

    await websiteSession(approver);
    expect((await action({ action: "end_session", connectionId: target.connectionId })).status).toBe(200);
    await websiteSession(viewer);
    expect((await action(command)).status).toBe(409);
    expect((await (await readWebsite()).json()).ownBusinessSessionReceipts).toEqual([]);
    expect((await db.memberAgentConnection.findUniqueOrThrow({ where: { id: target.connectionId } })).status).toBe("action_approved");
  }, 30_000);

  it("rolls back the session end if the actual audit write fails", async () => {
    const now = await databaseNow();
    const target = await claimBusinessAccessToken(member, owner, [capability], now);
    await websiteSession(member);
    const { ownBusinessSessionRefs } = await (await readWebsite()).json();
    vi.mocked(writeAuditLog).mockRejectedValueOnce(new Error("Synthetic audit insert failure"));
    await expect(action({ action: "end_own_session", connectionId: target.connectionId,
      sessionRef: ownBusinessSessionRefs[target.connectionId] })).rejects.toThrow("Synthetic audit insert failure");
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: target.connectionId } })).revokedAt).toBeNull();
    expect(await db.auditLog.count({ where: { targetId: target.connectionId, actionType: "BUSINESS_ACTION_DEVICE_REVOKED" } })).toBe(0);
  });
});
