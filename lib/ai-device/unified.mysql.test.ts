import { createHash } from "node:crypto";
import { MembershipStatus, WorkspaceRole } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { POST as claimRoute } from "@/app/api/public-auth/ai-device/unified/claim/route";
import { POST as pairRoute } from "@/app/api/public-auth/ai-device/unified/pair/route";
import { hashPassword } from "@/lib/auth/formal-auth";
import { hashLoginIdentifier } from "@/lib/auth/login-rate-limit";
import { db } from "@/lib/db";
import {
  decideMemberAgentConnection,
  requestMemberAgentConnection,
  revokeMemberAgentConnection,
  type MemberMcpActor,
} from "@/lib/member-mcp/connection-service";
import { revokeBusinessActionDevice } from "./business-action-device";
import { revokeAiDevice } from "./grants";
import { AI_DEVICE_STORAGE_CLASSES, digestAiDeviceSecret, type AiDeviceStorageClass } from "./device-contract";
import { digestUnifiedSecret } from "./unified-contract";
import { requestAiDevicePairing } from "./pairing";
import {
  bindUnifiedPairing, cancelUnifiedPairing, claimUnifiedPairing, lookupUnifiedPairing, rejectUnifiedPairing,
  requestUnifiedPairing, type UnifiedClaim,
} from "./unified";
import { handleUnifiedPairRequest, handleUnifiedWebsiteRequest } from "./unified-routes";
import { AiDeviceError } from "./pairing";

// One audit action may be made to fail, to prove a family that already wrote
// cannot be answered on its own: the whole claim rolls back.
const auditFault = vi.hoisted(() => ({ action: null as string | null }));
vi.mock("@/lib/audit", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/audit")>();
  return {
    ...original,
    writeAuditLog: (async (...args: Parameters<typeof original.writeAuditLog>) => {
      if (auditFault.action !== null && args[0].actionType === auditFault.action) throw new AiDeviceError("unavailable", 1);
      return original.writeAuditLog(...args);
    }) as typeof original.writeAuditLog,
  };
});

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
if (process.env.HELM_UNIFIED_LOGIN_MYSQL_REQUIRED === "1" && !databaseUrl) {
  throw new Error("Unified sign-in tests require an isolated MySQL URL.");
}
const mysql = databaseUrl ? describe.sequential : describe.skip;
const now = new Date();
const at = (seconds: number) => new Date(now.getTime() + seconds * 1000);
const issuer = "https://issuer.example.test";
const audience = "https://site.example.test/business-actions";
const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
const fixturePassword = "FIXTURE_DEVICE_PASSWORD_PLACEHOLDER";
const offered = ["fixture.record.read", "fixture.record-view.read", "fixture.record-change.submit"];
const readOnly = offered.slice(0, 2);
const flags = {
  memberMcp: true, memberMcpApprovedClients: ["codex"],
  sharedBusinessAiAccess: true, sharedBusinessAiDestinationPolicies: { codex: "fixture.managed.v1" },
  businessActionAccess: true, businessActionCapabilities: offered,
  oneClickConfirmScopes: [...readOnly, "identity.read"],
};
const verifier = "fixture-pkce-verifier-".padEnd(64, "v");
const challenge = createHash("sha256").update(verifier).digest("base64url");
const callback = "http://127.0.0.1:53682/callback";

mysql("unified terminal sign-in", () => {
  let workspaceId: string;
  let otherWorkspaceId: string;
  let member: MemberMcpActor;
  let stranger: MemberMcpActor;
  let approver: MemberMcpActor;
  let membershipId: string;
  let otherMembershipId: string;
  let strangerMembershipId: string;
  let network = 0;
  let sessions = 0;

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    vi.stubEnv("HELM_MEMBER_MCP_ENABLED", "true");
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
    vi.stubEnv("HELM_BUSINESS_ACTION_RESOURCE", audience);
    vi.stubEnv("HELM_SHARED_AI_DEVICE_ENABLED", "true");
    vi.stubEnv("HELM_SHARED_AI_DEVICE_RESOURCE", "https://site.example.test/mcp");
    vi.stubEnv("HELM_SHARED_AI_INTROSPECTION_SECRET", "a".repeat(43));
    vi.stubEnv("HELM_AI_UNIFIED_LOGIN_ENABLED", "true");
    vi.stubEnv("HELM_AI_ONE_CLICK_CONFIRM_ENABLED", "true");
    vi.stubEnv("APP_URL", issuer);
    const workspace = await db.workspace.create({ data: {
      name: "Unified sign-in fixture", slug: `unified-${suffix}`, featureFlagsJson: JSON.stringify(flags),
    } });
    workspaceId = workspace.id;
    otherWorkspaceId = (await db.workspace.create({ data: {
      name: "Unified other fixture", slug: `unified-other-${suffix}`, featureFlagsJson: JSON.stringify(flags),
    } })).id;
    const user = await db.user.create({ data: {
      name: "Fixture operator", email: `unified-${suffix}@example.test`, passwordHash: hashPassword(fixturePassword), passwordSetAt: now,
    } });
    const other = await db.user.create({ data: { name: "Fixture colleague", email: `unified-colleague-${suffix}@example.test` } });
    const admin = await db.user.create({ data: { name: "Fixture approver", email: `unified-approver-${suffix}@example.test` } });
    const join = { status: MembershipStatus.ACTIVE, role: WorkspaceRole.OPERATOR, joinedAt: at(-86_400) };
    membershipId = (await db.membership.create({ data: { workspaceId, userId: user.id, ...join } })).id;
    otherMembershipId = (await db.membership.create({ data: { workspaceId: otherWorkspaceId, userId: user.id, ...join } })).id;
    strangerMembershipId = (await db.membership.create({ data: { workspaceId, userId: other.id, ...join } })).id;
    for (const id of [workspaceId, otherWorkspaceId]) {
      await db.membership.create({ data: { workspaceId: id, userId: admin.id, status: MembershipStatus.ACTIVE, role: WorkspaceRole.ADMIN } });
    }
    member = { userId: user.id, name: user.name, role: WorkspaceRole.OPERATOR, membershipActive: true };
    stranger = { userId: other.id, name: other.name, role: WorkspaceRole.OPERATOR, membershipActive: true };
    approver = { userId: admin.id, name: admin.name, role: WorkspaceRole.ADMIN, membershipActive: true };
  });
  // Each test starts without open connections: a member's open requests are capped.
  afterEach(async () => {
    for (const actor of [member, stranger]) {
      for (const row of await db.memberAgentConnection.findMany({ where: { userId: actor.userId }, select: { id: true, workspaceId: true } })) {
        await revokeMemberAgentConnection({ workspaceId: row.workspaceId, connectionId: row.id, actor, now }).catch(() => undefined);
      }
    }
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  async function approved(
    resource: "business_action" | "shared_business_read",
    options: { actor?: MemberMcpActor; workspace?: string; membership?: string; scopes?: string[] } = {},
  ) {
    const actor = options.actor ?? member;
    const workspace = options.workspace ?? workspaceId;
    const membership = options.membership ?? membershipId;
    const requested = await requestMemberAgentConnection(resource === "business_action"
      ? { workspaceId: workspace, membershipId: membership, actor, clientType: "operator_cli", deviceLabel: "Fixture terminal",
        resourceType: resource, scopeIds: options.scopes ?? readOnly, now }
      : { workspaceId: workspace, membershipId: membership, actor, clientType: "codex", deviceLabel: "Fixture AI client",
        resourceType: resource, scopeIds: ["identity.read"], now });
    await decideMemberAgentConnection({ workspaceId: workspace, connectionId: requested.id, actor: approver, decision: "approve", now });
    return db.memberAgentConnection.findUniqueOrThrow({ where: { id: requested.id } });
  }

  const pair = (withCallback = true, storageClass?: AiDeviceStorageClass) => requestUnifiedPairing({
    clientType: "codex", deviceLabel: "Fixture laptop", source: `198.19.${++network}.7`, now, storageClass,
    ...(withCallback && { callbackUri: callback, codeChallenge: challenge }),
  });

  // A password session; `verifiedAt` stamps it as if the password was typed then.
  async function session(options: { verifiedAt?: Date; provider?: string; workspace?: string } = {}) {
    const user = await db.user.findUniqueOrThrow({ where: { id: member.userId } });
    return db.authSession.create({ data: {
      userId: member.userId, activeWorkspaceId: options.workspace ?? workspaceId, providerType: options.provider ?? "PASSWORD",
      sessionKeyHash: digestAiDeviceSecret(`unified-${++sessions}-${suffix}`), expiresAt: at(3600),
      ...(options.verifiedAt && { passwordVerifiedAt: options.verifiedAt, passwordSetAt: user.passwordSetAt }),
    } });
  }

  const outcome = <T>(promise: Promise<T>) => promise.then(
    (answer) => (answer && typeof answer === "object" && "status" in answer ? answer.status : "ok"),
    (error: { code?: string }) => error.code,
  );
  // The member types the code and the two digits the terminal shows.
  const web = (authSessionId: string, terminal: { userCode: string; matchCode: string }) => ({
    authSessionId, userId: member.userId, workspaceId, userCode: terminal.userCode, matchCode: terminal.matchCode,
    source: `203.0.113.${(network % 200) + 1}`, now,
  });
  const claimed = (answer: UnifiedClaim) => {
    if (answer.status !== "claimed") throw new Error(`Expected a claim, got ${answer.status}`);
    return answer;
  };
  // The claim of a pairing with a loopback address: its receipt and the PKCE verifier.
  const viaReceipt = (terminal: { pollSecret: string }, bound: { redirectUri?: string }) => ({
    pollSecret: terminal.pollSecret, receipt: receiptOf(bound.redirectUri), codeVerifier: verifier,
  });
  const receiptOf = (redirectUri: string | undefined) => {
    const url = new URL(redirectUri ?? "");
    expect(`${url.origin}${url.pathname}`).toBe(callback);
    // The registered challenge comes back as state, for the terminal to compare.
    expect([...url.searchParams.keys()]).toEqual(["receipt", "state"]);
    expect(url.searchParams.get("state")).toBe(challenge);
    return url.searchParams.get("receipt") ?? "";
  };

  // First binding of a connection with the password: records its baseline and
  // stamps the session fresh; the pairing is then cancelled unclaimed.
  async function confirmWithPassword(authSessionId: string, business: { id: string }) {
    const first = await pair();
    const lookup = await lookupUnifiedPairing(web(authSessionId, first));
    await bindUnifiedPairing({ ...web(authSessionId, first), pairingId: lookup.pairingId, businessConnectionId: business.id, password: fixturePassword });
    await cancelUnifiedPairing(first.pollSecret, now);
  }

  it("confirms both families with the password once and claims each credential separately", async () => {
    const shared = await approved("shared_business_read");
    const business = await approved("business_action");
    const s = await session();
    const p = await pair();
    expect(p).toMatchObject({ verificationUri: `${issuer}/ai-device/unified`, expiresIn: 600, interval: 5 });
    expect(p.pollSecret).toMatch(/^hup_/);
    const lookup = await lookupUnifiedPairing(web(s.id, p));
    expect(p.matchCode).toMatch(/^[1-9][0-9]$/);
    // The page never sees the two digits: the member reads them off the terminal.
    expect(lookup).not.toHaveProperty("matchCode");
    expect(lookup).toMatchObject({
      clientType: "codex", deviceLabel: "Fixture laptop", callbackRegistered: true, sameNetwork: false,
      shared: [{ connectionId: shared.id, scopes: ["identity.read"], oneClick: false }],
      business: [{ connectionId: business.id, scopes: readOnly, oneClick: false }],
    });
    const bind = { ...web(s.id, p), pairingId: lookup.pairingId, sharedConnectionId: shared.id, businessConnectionId: business.id };
    // No password-confirmed baseline yet: one click is impossible, the password is required.
    expect(await outcome(bindUnifiedPairing(bind))).toBe("password_required");
    expect(await outcome(bindUnifiedPairing({ ...bind, password: "FIXTURE_WRONG_PASSWORD_PLACEHOLDER" }))).toBe("password_invalid");
    expect(await claimUnifiedPairing({ pollSecret: p.pollSecret }, at(1))).toEqual({ status: "pending" });
    const bound = await bindUnifiedPairing({ ...bind, password: fixturePassword });
    expect(bound).toMatchObject({ status: "bound", oneClick: false });
    const answer = claimed(await claimUnifiedPairing(viaReceipt(p, bound), at(6)));
    expect(answer.shared).toMatchObject({ status: "claimed", identity: { connectionId: shared.id } });
    expect(answer.business).toMatchObject({ status: "claimed", identity: { connectionId: business.id, audience, scopes: readOnly } });
    if (answer.shared?.status !== "claimed" || answer.business?.status !== "claimed") throw new Error("Missing credentials");
    expect(answer.shared.accessToken).toMatch(/^haa_/);
    expect(answer.business.accessToken).toMatch(/^hba_/);
    // Spent: a second claim gets nothing.
    expect(await claimUnifiedPairing(viaReceipt(p, bound), at(12))).toEqual({ status: "expired" });
    // The password confirmation fixed each connection's baseline.
    expect(JSON.parse((await db.aiDeviceOneClickBaseline.findUniqueOrThrow({ where: { connectionId: business.id } })).scopesJson)).toEqual([...readOnly].sort());
    const audits = await db.auditLog.findMany({ where: { targetId: { in: [shared.id, business.id] } }, select: { actionType: true } });
    expect(audits.map((row) => row.actionType)).toEqual(expect.arrayContaining(["SHARED_AI_DEVICE_BOUND", "BUSINESS_ACTION_DEVICE_BOUND"]));
    // The two credentials are separately revocable: ending the business session leaves shared-read alone.
    await revokeBusinessActionDevice(answer.business.refreshToken, at(20));
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: business.id } })).revokedAt).not.toBeNull();
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: shared.id } })).revokedAt).toBeNull();
  });

  it.each(AI_DEVICE_STORAGE_CLASSES)("carries a declared %s store to both families and caps each at the stricter of its own end and 24 hours", async (storageClass) => {
    const shared = await approved("shared_business_read");
    const business = await approved("business_action");
    const s = await session();
    const p = await pair(true, storageClass);
    expect((await db.aiDeviceUnifiedPairing.findUniqueOrThrow({ where: { pollDigest: digestUnifiedSecret(p.pollSecret) } })).storageClass)
      .toBe(storageClass);
    const lookup = await lookupUnifiedPairing(web(s.id, p));
    const bound = await bindUnifiedPairing({
      ...web(s.id, p), pairingId: lookup.pairingId, sharedConnectionId: shared.id, businessConnectionId: business.id,
      password: fixturePassword,
    });
    const answer = claimed(await claimUnifiedPairing(viaReceipt(p, bound), at(6)));
    if (answer.shared?.status !== "claimed" || answer.business?.status !== "claimed") throw new Error("Missing credentials");
    // Shared read would last 30 days and the business session 7 days: each is capped at 24 hours.
    expect(answer.shared).toMatchObject({ storageClass, refreshExpiresAt: at(24 * 3600).toISOString() });
    expect(answer.business).toMatchObject({ storageClass, refreshExpiresAt: at(24 * 3600).toISOString() });
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: shared.id } })).expiresAt).toEqual(at(24 * 3600));
    expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: business.id } })).expiresAt).toEqual(at(24 * 3600));
    await revokeBusinessActionDevice(answer.business.refreshToken, at(20));
    await revokeAiDevice(answer.shared.refreshToken, at(20));
  });

  it.each([...AI_DEVICE_STORAGE_CLASSES, undefined])("carries a declared class (%s) from the pairing route to the rows and back in both of the claim route's answers", async (storageClass) => {
    const shared = await approved("shared_business_read");
    const business = await approved("business_action");
    const s = await session();
    const read = async (response: Response) => {
      expect(response.status).toBe(200);
      return response.json();
    };
    const terminal = (operation: string, body: unknown) => new Request(`${issuer}/api/public-auth/ai-device/unified/${operation}`, {
      method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": `198.19.${++network}.7` }, body: JSON.stringify(body),
    });
    const website = async (body: Record<string, unknown>) => read(await handleUnifiedWebsiteRequest(new Request(`${issuer}/api/settings/ai-device/unified`, {
      method: "POST", headers: { "content-type": "application/json", origin: issuer, "sec-fetch-site": "same-origin" }, body: JSON.stringify({ workspaceId, ...body }),
    }), async () => ({ authSessionId: s.id, userId: member.userId })));
    // One trusted proxy: each request counts against its own address, not the budget shared by requests without one.
    vi.stubEnv("HELM_SEAT_DEVICE_TRUSTED_PROXY_HOPS", "1");
    try {
      const p = await read(await pairRoute(terminal("pair", {
        clientType: "codex", deviceLabel: "Fixture laptop", storageClass, callbackUri: callback, codeChallenge: challenge,
      })));
      const row = await db.aiDeviceUnifiedPairing.findUniqueOrThrow({ where: { pollDigest: digestUnifiedSecret(p.pollSecret) } });
      expect(row.storageClass).toBe(storageClass ?? null);
      const { pairingId } = await website({ action: "lookup", userCode: p.userCode });
      const bound = await website({
        action: "bind", userCode: p.userCode, matchCode: p.matchCode, pairingId,
        sharedConnectionId: shared.id, businessConnectionId: business.id, password: fixturePassword,
      });
      const children = await db.aiDevicePairing.findMany({ where: { boundConnectionId: { in: [shared.id, business.id] } } });
      expect(children.map((child) => child.storageClass)).toEqual([storageClass ?? null, storageClass ?? null]);
      const answer = await read(await claimRoute(terminal("claim", viaReceipt(p, bound))));
      const day = new Date(row.createdAt.getTime() + 24 * 3600_000).toISOString();
      for (const [family, connection] of [[answer.shared, shared], [answer.business, business]] as const) {
        expect(family).toMatchObject({ status: "claimed", identity: { connectionId: connection.id } });
        expect([family.storageClass, family.refreshExpiresAt]).toEqual(storageClass ? [storageClass, day] : [undefined, undefined]);
      }
    } finally {
      vi.stubEnv("HELM_SEAT_DEVICE_TRUSTED_PROXY_HOPS", "");
    }
  });

  it("confirms in one click only inside the window, within the baseline and the allowlist, and only with the receipt", async () => {
    const business = await approved("business_action");
    const s = await session();
    await confirmWithPassword(s.id, business);
    // The password just typed stamps the session: one click is now possible.
    const p = await pair();
    const lookup = await lookupUnifiedPairing(web(s.id, p));
    expect(lookup.business.find((row) => row.connectionId === business.id)?.oneClick).toBe(true);
    const bound = await bindUnifiedPairing({ ...web(s.id, p), pairingId: lookup.pairingId, businessConnectionId: business.id });
    expect(bound).toMatchObject({ status: "bound", oneClick: true });
    const receipt = receiptOf(bound.redirectUri);
    // The terminal polls before the browser delivers the receipt: still pending, nothing spent.
    expect(await claimUnifiedPairing({ pollSecret: p.pollSecret }, at(1))).toEqual({ status: "pending" });
    const answer = claimed(await claimUnifiedPairing({ pollSecret: p.pollSecret, receipt, codeVerifier: verifier }, at(6)));
    expect(answer.business).toMatchObject({ status: "claimed", identity: { connectionId: business.id } });
    expect(answer.shared).toBeUndefined();
    // One use only.
    expect(await claimUnifiedPairing({ pollSecret: p.pollSecret, receipt, codeVerifier: verifier }, at(12))).toEqual({ status: "expired" });
    const audit = await db.auditLog.findFirstOrThrow({
      where: { targetId: business.id, actionType: "BUSINESS_ACTION_DEVICE_BOUND" }, orderBy: { createdAt: "desc" },
    });
    expect(JSON.parse(audit.payload ?? "{}")).toMatchObject({ unified: true, oneClick: true });
    if (answer.business?.status === "claimed") await revokeBusinessActionDevice(answer.business.refreshToken, at(20));
  });

  it("voids a one-click pairing on an expired receipt, a receipt of another pairing or a wrong verifier", async () => {
    const business = await approved("business_action");
    const s = await session();
    await confirmWithPassword(s.id, business);
    async function oneClick() {
      const p = await pair();
      const lookup = await lookupUnifiedPairing(web(s.id, p));
      const bound = await bindUnifiedPairing({ ...web(s.id, p), pairingId: lookup.pairingId, businessConnectionId: business.id });
      return { p, id: lookup.pairingId, receipt: receiptOf(bound.redirectUri) };
    }
    const expired = await oneClick();
    // 30 seconds: past it the receipt is void, with or without it in hand.
    expect(await claimUnifiedPairing({ pollSecret: expired.p.pollSecret, receipt: expired.receipt, codeVerifier: verifier }, at(31))).toEqual({ status: "cancelled" });
    expect(await claimUnifiedPairing({ pollSecret: expired.p.pollSecret, receipt: expired.receipt, codeVerifier: verifier }, at(37))).toEqual({ status: "cancelled" });
    const unattended = await oneClick();
    expect(await claimUnifiedPairing({ pollSecret: unattended.p.pollSecret }, at(31))).toEqual({ status: "cancelled" });
    const first = await oneClick();
    const second = await oneClick();
    // A receipt is bound to its own poll secret.
    expect(await claimUnifiedPairing({ pollSecret: first.p.pollSecret, receipt: second.receipt, codeVerifier: verifier }, at(2))).toEqual({ status: "cancelled" });
    expect(await claimUnifiedPairing({ pollSecret: first.p.pollSecret, receipt: first.receipt, codeVerifier: verifier }, at(8))).toEqual({ status: "cancelled" });
    // Right receipt, wrong verifier: void too, and the receipt cannot be retried.
    expect(await claimUnifiedPairing({ pollSecret: second.p.pollSecret, receipt: second.receipt, codeVerifier: verifier.replace(/v$/, "w") }, at(3))).toEqual({ status: "cancelled" });
    expect(await claimUnifiedPairing({ pollSecret: second.p.pollSecret, receipt: second.receipt, codeVerifier: verifier }, at(9))).toEqual({ status: "cancelled" });
    // A receipt offered before any confirmation cannot be genuine.
    const early = await pair();
    expect(await claimUnifiedPairing({ pollSecret: early.pollSecret, receipt: second.receipt, codeVerifier: verifier }, at(1))).toEqual({ status: "cancelled" });
    // Nothing was issued by any of these.
    expect(await db.aiDeviceGrant.count({ where: { connectionId: business.id, revokedAt: null } })).toBe(0);
    // Each void of a confirmed pairing is recorded with its reason; the early one had no member yet.
    const voided = await db.auditLog.findMany({
      where: { workspaceId, actionType: "AI_DEVICE_UNIFIED_VOIDED", targetId: { in: [expired, unattended, first, second].map(({ id }) => id) } },
      select: { targetId: true, payload: true },
    });
    const reasons = Object.fromEntries(voided.map((row) => [row.targetId, JSON.parse(row.payload ?? "{}").reason]));
    expect(reasons).toEqual({
      [expired.id]: "receipt_expired", [unattended.id]: "receipt_expired",
      [first.id]: "receipt_mismatch", [second.id]: "verifier_mismatch",
    });
    expect(JSON.stringify(voided)).not.toMatch(/hur_|hup_/);
  });

  it("hands a password confirmation with a loopback address back only through its receipt, and refuses a bind from a non-password session", async () => {
    const business = await approved("business_action");
    const s = await session();
    const p = await pair();
    const lookup = await lookupUnifiedPairing(web(s.id, p));
    // Looked up in a password session, then submitted from a session that never had one.
    const phone = await session({ provider: "PHONE_CODE" });
    expect(await outcome(bindUnifiedPairing({ ...web(phone.id, p), pairingId: lookup.pairingId, businessConnectionId: business.id, password: fixturePassword })))
      .toBe("reauthentication_required");
    expect((await db.aiDeviceUnifiedPairing.findUniqueOrThrow({ where: { id: lookup.pairingId } })).status).toBe("pending");
    const bound = await bindUnifiedPairing({ ...web(s.id, p), pairingId: lookup.pairingId, businessConnectionId: business.id, password: fixturePassword });
    expect(bound).toMatchObject({ status: "bound", oneClick: false });
    const receipt = receiptOf(bound.redirectUri);
    // The poll secret alone never claims it, even after a password: the terminal waits for the browser.
    expect(await claimUnifiedPairing({ pollSecret: p.pollSecret }, at(6))).toEqual({ status: "pending" });
    expect(await db.aiDeviceGrant.count({ where: { connectionId: business.id, revokedAt: null } })).toBe(0);
    const answer = claimed(await claimUnifiedPairing({ pollSecret: p.pollSecret, receipt, codeVerifier: verifier }, at(12)));
    if (answer.business?.status !== "claimed") throw new Error("Missing business credential");
    await revokeBusinessActionDevice(answer.business.refreshToken, at(20));

    // Unreached by the browser: once the receipt has expired the pairing is void and nothing was issued.
    const other = await approved("business_action");
    const lost = await pair();
    const lostLookup = await lookupUnifiedPairing(web(s.id, lost));
    const lostBound = await bindUnifiedPairing({
      ...web(s.id, lost), pairingId: lostLookup.pairingId, businessConnectionId: other.id, password: fixturePassword,
    });
    expect(lostBound.redirectUri).toBeDefined();
    expect(await claimUnifiedPairing({ pollSecret: lost.pollSecret }, at(25))).toEqual({ status: "pending" });
    expect(await claimUnifiedPairing({ pollSecret: lost.pollSecret }, at(31))).toEqual({ status: "cancelled" });
    const expiredAudit = await db.auditLog.findFirstOrThrow({ where: { targetId: lostLookup.pairingId, actionType: "AI_DEVICE_UNIFIED_VOIDED" } });
    expect(JSON.parse(expiredAudit.payload ?? "{}")).toMatchObject({ reason: "receipt_expired" });

    // Without a loopback address there is no receipt: one offered anyway cannot be genuine.
    const shared = await approved("shared_business_read");
    const typed = await pair(false);
    const typedLookup = await lookupUnifiedPairing(web(s.id, typed));
    expect(await bindUnifiedPairing({ ...web(s.id, typed), pairingId: typedLookup.pairingId, sharedConnectionId: shared.id, password: fixturePassword }))
      .toEqual({ status: "bound", oneClick: false });
    expect(await claimUnifiedPairing({ pollSecret: typed.pollSecret, receipt: `hur_${"R".repeat(43)}`, codeVerifier: verifier }, at(36)))
      .toEqual({ status: "cancelled" });
    const audit = await db.auditLog.findFirstOrThrow({ where: { targetId: typedLookup.pairingId, actionType: "AI_DEVICE_UNIFIED_VOIDED" } });
    expect(JSON.parse(audit.payload ?? "{}")).toMatchObject({ reason: "receipt_without_callback" });
    expect(await db.aiDeviceGrant.count({ where: { connectionId: { in: [business.id, other.id, shared.id] }, revokedAt: null } })).toBe(0);
  });

  it("keeps business connections out of a pairing without a loopback address, at lookup and at bind", async () => {
    const shared = await approved("shared_business_read");
    const business = await approved("business_action");
    const s = await session();
    const typed = await pair(false);
    const lookup = await lookupUnifiedPairing(web(s.id, typed));
    expect(lookup).toMatchObject({ callbackRegistered: false, business: [] });
    expect(lookup.shared.map((row) => row.connectionId)).toContain(shared.id);
    // A business connection named in the form anyway is refused by the server, and nothing is bound.
    const bind = { ...web(s.id, typed), pairingId: lookup.pairingId, password: fixturePassword };
    expect(await outcome(bindUnifiedPairing({ ...bind, businessConnectionId: business.id }))).toBe("forbidden");
    expect(await outcome(bindUnifiedPairing({ ...bind, sharedConnectionId: shared.id, businessConnectionId: business.id }))).toBe("forbidden");
    expect((await db.aiDeviceUnifiedPairing.findUniqueOrThrow({ where: { id: lookup.pairingId } })).status).toBe("pending");
    // Shared read alone binds and is claimed with the poll secret.
    expect(await bindUnifiedPairing({ ...bind, sharedConnectionId: shared.id })).toEqual({ status: "bound", oneClick: false });
    const answer = claimed(await claimUnifiedPairing({ pollSecret: typed.pollSecret }, at(6)));
    expect(answer.business).toBeUndefined();
    if (answer.shared?.status !== "claimed") throw new Error("Missing shared credential");
    expect(await db.aiDeviceGrant.count({ where: { connectionId: business.id } })).toBe(0);
    await revokeAiDevice(answer.shared.refreshToken, at(20));
  });

  it("never skips the password for a capability that is not a read, whatever the allowlist holds", async () => {
    const business = await approved("business_action", { scopes: offered });
    const s = await session();
    // The allowlist even names the write capability; the floor still holds.
    await db.workspace.update({ where: { id: workspaceId }, data: { featureFlagsJson: JSON.stringify({ ...flags, oneClickConfirmScopes: offered }) } });
    try {
      await confirmWithPassword(s.id, business);
      const p = await pair();
      const lookup = await lookupUnifiedPairing(web(s.id, p));
      expect(lookup.business.find((row) => row.connectionId === business.id)).toMatchObject({ scopes: expect.arrayContaining(["fixture.record-change.submit"]), oneClick: false });
      expect(await outcome(bindUnifiedPairing({ ...web(s.id, p), pairingId: lookup.pairingId, businessConnectionId: business.id })))
        .toBe("password_required");
    } finally {
      await db.workspace.update({ where: { id: workspaceId }, data: { featureFlagsJson: JSON.stringify(flags) } });
    }
  });

  it("rolls the whole claim back when a family fails after it wrote, leaving the other family unclaimed too", async () => {
    const shared = await approved("shared_business_read");
    const business = await approved("business_action");
    const s = await session();
    const p = await pair();
    const lookup = await lookupUnifiedPairing(web(s.id, p));
    const bound = await bindUnifiedPairing({
      ...web(s.id, p), pairingId: lookup.pairingId, sharedConnectionId: shared.id, businessConnectionId: business.id, password: fixturePassword,
    });
    const connectionsBefore = await db.memberAgentConnection.findMany({
      where: { id: { in: [shared.id, business.id] } }, select: { id: true, status: true, version: true }, orderBy: { id: "asc" },
    });
    // The business family fails on its last write, after its pairing and grant writes.
    auditFault.action = "BUSINESS_ACTION_DEVICE_CLAIMED";
    try {
      expect(await outcome(claimUnifiedPairing(viaReceipt(p, bound), at(6)))).toBe("unavailable");
    } finally {
      auditFault.action = null;
    }
    const row = await db.aiDeviceUnifiedPairing.findUniqueOrThrow({ where: { id: lookup.pairingId } });
    expect(row.status).toBe("bound");
    for (const id of [row.sharedPairingId, row.businessPairingId]) {
      expect((await db.aiDevicePairing.findUniqueOrThrow({ where: { id: id ?? "" } })).status).toBe("bound");
    }
    expect(await db.aiDeviceGrant.count({ where: { connectionId: { in: [shared.id, business.id] } } })).toBe(0);
    // Neither connection moved: the shared family's writes were rolled back with the business family's.
    expect(await db.memberAgentConnection.findMany({
      where: { id: { in: [shared.id, business.id] } }, select: { id: true, status: true, version: true }, orderBy: { id: "asc" },
    })).toEqual(connectionsBefore);
    // The fault gone, the same pairing claims both.
    const answer = claimed(await claimUnifiedPairing(viaReceipt(p, bound), at(12)));
    expect(answer.shared).toMatchObject({ status: "claimed" });
    expect(answer.business).toMatchObject({ status: "claimed" });
    if (answer.business?.status === "claimed") await revokeBusinessActionDevice(answer.business.refreshToken, at(20));
  });

  it("leaves the existing pairing path untouched by the unified table while unified sign-in is off", async () => {
    const hidden = `AiDeviceUnifiedPairing_hidden_${process.pid}`;
    const source = "2001:db8:91::1"; // its own /48 budget bucket, apart from the other cases
    await db.$executeRawUnsafe(`RENAME TABLE AiDeviceUnifiedPairing TO ${hidden}`);
    try {
      // Positive control: with the switch on, the shared budget reads the table and fails without it.
      await expect(requestAiDevicePairing({ clientType: "codex", deviceLabel: "Fixture AI client", source, now })).rejects.toThrow();
      vi.stubEnv("HELM_AI_UNIFIED_LOGIN_ENABLED", "false");
      const legacy = await requestAiDevicePairing({ clientType: "codex", deviceLabel: "Fixture AI client", source, now });
      expect(legacy.pollSecret).toMatch(/^hap_/);
    } finally {
      vi.stubEnv("HELM_AI_UNIFIED_LOGIN_ENABLED", "true");
      await db.$executeRawUnsafe(`RENAME TABLE ${hidden} TO AiDeviceUnifiedPairing`);
    }
  });

  it("asks for the password when the window has passed, the scopes grew, the allowlist is empty or the record is missing", async () => {
    const business = await approved("business_action");
    const s = await session();
    // No record of an earlier password binding: the first unified binding needs the password.
    const fresh = await session({ verifiedAt: now });
    const first = await pair();
    const firstLookup = await lookupUnifiedPairing(web(fresh.id, first));
    expect(firstLookup.business.find((row) => row.connectionId === business.id)?.oneClick).toBe(false);
    expect(await outcome(bindUnifiedPairing({ ...web(fresh.id, first), pairingId: firstLookup.pairingId, businessConnectionId: business.id })))
      .toBe("password_required");
    await confirmWithPassword(s.id, business);
    // Window passed: stamped 601 seconds before the confirmation.
    const stale = await session({ verifiedAt: at(-601) });
    const late = await pair();
    const lateLookup = await lookupUnifiedPairing(web(stale.id, late));
    expect(await outcome(bindUnifiedPairing({ ...web(stale.id, late), pairingId: lateLookup.pairingId, businessConnectionId: business.id })))
      .toBe("password_required");
    // Escalation: the recorded baseline holds less than the connection now carries.
    await db.aiDeviceOneClickBaseline.update({ where: { connectionId: business.id }, data: { scopesJson: JSON.stringify([readOnly[0]]) } });
    const grown = await pair();
    const grownLookup = await lookupUnifiedPairing(web(s.id, grown));
    expect(await outcome(bindUnifiedPairing({ ...web(s.id, grown), pairingId: grownLookup.pairingId, businessConnectionId: business.id })))
      .toBe("password_required");
    await db.aiDeviceOneClickBaseline.update({ where: { connectionId: business.id }, data: { scopesJson: JSON.stringify(readOnly) } });
    // Empty allowlist (the default): every confirmation asks for the password.
    await db.workspace.update({ where: { id: workspaceId }, data: { featureFlagsJson: JSON.stringify({ ...flags, oneClickConfirmScopes: [] }) } });
    try {
      const empty = await pair();
      const emptyLookup = await lookupUnifiedPairing(web(s.id, empty));
      expect(await outcome(bindUnifiedPairing({ ...web(s.id, empty), pairingId: emptyLookup.pairingId, businessConnectionId: business.id })))
        .toBe("password_required");
    } finally {
      await db.workspace.update({ where: { id: workspaceId }, data: { featureFlagsJson: JSON.stringify(flags) } });
    }
    // The one-click switch off: the password again.
    vi.stubEnv("HELM_AI_ONE_CLICK_CONFIRM_ENABLED", "false");
    try {
      const off = await pair();
      const offLookup = await lookupUnifiedPairing(web(s.id, off));
      expect(await outcome(bindUnifiedPairing({ ...web(s.id, off), pairingId: offLookup.pairingId, businessConnectionId: business.id })))
        .toBe("password_required");
    } finally {
      vi.stubEnv("HELM_AI_ONE_CLICK_CONFIRM_ENABLED", "true");
    }
  });

  it("refuses a non-password session, another member's connection and another workspace's connection", async () => {
    const mine = await approved("business_action");
    const theirs = await approved("business_action", { actor: stranger, membership: strangerMembershipId });
    const elsewhere = await approved("business_action", { workspace: otherWorkspaceId, membership: otherMembershipId });
    const phone = await session({ provider: "PHONE_CODE" });
    const p = await pair();
    expect(await outcome(lookupUnifiedPairing(web(phone.id, p)))).toBe("reauthentication_required");
    const s = await session();
    const lookup = await lookupUnifiedPairing(web(s.id, p));
    expect(lookup.business.map((row) => row.connectionId)).toEqual(expect.not.arrayContaining([theirs.id, elsewhere.id]));
    const bind = { ...web(s.id, p), pairingId: lookup.pairingId, password: fixturePassword };
    expect(await outcome(bindUnifiedPairing({ ...bind, businessConnectionId: theirs.id }))).toBe("forbidden");
    expect(await outcome(bindUnifiedPairing({ ...bind, businessConnectionId: elsewhere.id }))).toBe("forbidden");
    expect(await outcome(bindUnifiedPairing({ ...bind, workspaceId: otherWorkspaceId, businessConnectionId: elsewhere.id }))).toBe("forbidden");
    expect(await outcome(bindUnifiedPairing({ ...bind, businessConnectionId: mine.id, sharedConnectionId: theirs.id }))).toBe("forbidden");
    // Nothing was bound by the refusals.
    expect((await db.aiDeviceUnifiedPairing.findUniqueOrThrow({ where: { id: lookup.pairingId } })).status).toBe("pending");
    expect(await rejectUnifiedPairing({ ...web(s.id, p), pairingId: lookup.pairingId })).toEqual({ status: "cancelled" });
    expect(await claimUnifiedPairing({ pollSecret: p.pollSecret }, at(1))).toEqual({ status: "cancelled" });
  });

  it("binds only the approved family and answers each family on its own", async () => {
    // Only a business approval: the confirmation binds that one alone.
    const business = await approved("business_action");
    const s = await session();
    const p = await pair();
    const lookup = await lookupUnifiedPairing(web(s.id, p));
    expect(lookup.shared.every((row) => row.connectionId !== business.id)).toBe(true);
    const first = await bindUnifiedPairing({ ...web(s.id, p), pairingId: lookup.pairingId, businessConnectionId: business.id, password: fixturePassword });
    const one = claimed(await claimUnifiedPairing(viaReceipt(p, first), at(6)));
    expect(one.shared).toBeUndefined();
    expect(one.business).toMatchObject({ status: "claimed" });
    // Its session is live; a second unified sign-in with a new shared approval
    // claims shared-read and reports the business family refused, without undoing the other.
    const shared = await approved("shared_business_read");
    const q = await pair();
    const again = await lookupUnifiedPairing(web(s.id, q));
    const second = await bindUnifiedPairing({
      ...web(s.id, q), pairingId: again.pairingId, sharedConnectionId: shared.id, businessConnectionId: business.id, password: fixturePassword,
    });
    const both = claimed(await claimUnifiedPairing(viaReceipt(q, second), at(12)));
    expect(both.shared).toMatchObject({ status: "claimed", identity: { connectionId: shared.id } });
    expect(both.business).toEqual({ status: "refused", code: "state_conflict" });
    const child = await db.aiDeviceUnifiedPairing.findUniqueOrThrow({ where: { id: again.pairingId } });
    expect((await db.aiDevicePairing.findUniqueOrThrow({ where: { id: child.businessPairingId ?? "" } })).status).toBe("bound");
    expect((await db.aiDevicePairing.findUniqueOrThrow({ where: { id: child.sharedPairingId ?? "" } })).status).toBe("claimed");
    if (one.business?.status === "claimed") await revokeBusinessActionDevice(one.business.refreshToken, at(20));
  });

  it("shares one request budget with the single-family pairings and counts a unified pairing once", async () => {
    const source = "203.0.113.77";
    for (let i = 0; i < 9; i++) await requestAiDevicePairing({ clientType: "codex", deviceLabel: "Fixture AI client", source, now });
    const tenth = await requestUnifiedPairing({ clientType: "codex", deviceLabel: "Fixture laptop", source, now });
    expect(await outcome(requestUnifiedPairing({ clientType: "codex", deviceLabel: "Fixture laptop", source, now }))).toBe("rate_limited");
    expect(await outcome(requestAiDevicePairing({ clientType: "codex", deviceLabel: "Fixture AI client", source, now }))).toBe("rate_limited");
    // Cancelling does not give the request back.
    await cancelUnifiedPairing(tenth.pollSecret, now);
    expect(await outcome(requestUnifiedPairing({ clientType: "codex", deviceLabel: "Fixture laptop", source, now }))).toBe("rate_limited");
    // Expired rows free the budget.
    expect(await outcome(requestUnifiedPairing({ clientType: "codex", deviceLabel: "Fixture laptop", source, now: at(601) }))).toBe("ok");
  });

  it("validates the loopback callback, the origin and the switch at the routes", async () => {
    const post = (body: unknown) => new Request(`${issuer}/api/public-auth/ai-device/unified/pair`, {
      method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.40" }, body: JSON.stringify(body),
    });
    const base = { clientType: "codex", deviceLabel: "Fixture laptop" };
    for (const callbackUri of [
      "http://localhost:53682/callback", "http://[::1]:53682/callback", "http://127.0.0.1:53682/callback?next=x", "https://127.0.0.1:53682/callback",
    ]) {
      expect((await handleUnifiedPairRequest("pair", post({ ...base, callbackUri, codeChallenge: challenge }))).status).toBe(400);
    }
    expect((await handleUnifiedPairRequest("pair", post({ ...base, callbackUri: callback }))).status).toBe(400);
    const ok = await handleUnifiedPairRequest("pair", post({ ...base, callbackUri: callback, codeChallenge: challenge }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const website = (headers: Record<string, string>) => handleUnifiedWebsiteRequest(new Request(`${issuer}/api/settings/ai-device/unified`, {
      method: "POST", headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ action: "lookup", workspaceId, userCode: "AAAA-BBBB" }),
    }), async () => ({ authSessionId: "none", userId: member.userId }));
    expect((await website({})).status).toBe(403);
    expect((await website({ origin: "https://evil.example.test", "sec-fetch-site": "cross-site" })).status).toBe(403);
    vi.stubEnv("HELM_AI_UNIFIED_LOGIN_ENABLED", "false");
    try {
      expect((await handleUnifiedPairRequest("pair", post(base))).status).toBe(404);
      expect((await handleUnifiedPairRequest("claim", post({ pollSecret: "x" }))).status).toBe(404);
      expect((await website({ origin: issuer, "sec-fetch-site": "same-origin" })).status).toBe(404);
    } finally {
      vi.stubEnv("HELM_AI_UNIFIED_LOGIN_ENABLED", "true");
    }
  });

  it("ends a unified business session at the deployment's configured limit", async () => {
    vi.stubEnv("HELM_BUSINESS_ACTION_SESSION_SECONDS", "7200");
    vi.stubEnv("HELM_BUSINESS_ACTION_IDLE_SECONDS", "900");
    try {
      const business = await approved("business_action");
      const s = await session();
      const p = await pair();
      const lookup = await lookupUnifiedPairing(web(s.id, p));
      const bound = await bindUnifiedPairing({ ...web(s.id, p), pairingId: lookup.pairingId, businessConnectionId: business.id, password: fixturePassword });
      const answer = claimed(await claimUnifiedPairing(viaReceipt(p, bound), at(6)));
      if (answer.business?.status !== "claimed") throw new Error("Missing business credential");
      expect((await db.aiDeviceGrant.findUniqueOrThrow({ where: { connectionId: business.id } })).expiresAt).toEqual(at(7200));
      await revokeBusinessActionDevice(answer.business.refreshToken, at(20));
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_SESSION_SECONDS", "");
      vi.stubEnv("HELM_BUSINESS_ACTION_IDLE_SECONDS", "");
    }
  });

  it("binds only with the two digits the terminal shows, answering a wrong entry like a wrong code and counting it", async () => {
    const business = await approved("business_action");
    const s = await session();
    const p = await pair();
    const lookup = await lookupUnifiedPairing(web(s.id, p));
    const counter = hashLoginIdentifier(`shared-ai-code:user:${member.userId}`);
    const failures = async () => (await db.failedLoginAttempt.findUnique({ where: { identifierHash: counter } }))?.attemptCount ?? 0;
    try {
      const before = await failures();
      const wrongDigits = String(((Number(p.matchCode) - 9) % 90) + 10);
      const bind = { ...web(s.id, p), pairingId: lookup.pairingId, businessConnectionId: business.id, password: fixturePassword };
      expect(await outcome(bindUnifiedPairing({ ...bind, matchCode: wrongDigits }))).toBe("pairing_code_invalid");
      expect(await outcome(bindUnifiedPairing({ ...bind, matchCode: "" }))).toBe("pairing_code_invalid");
      // A wrong pairing code answers the same way.
      expect(await outcome(bindUnifiedPairing({ ...bind, userCode: "ZZZZ-ZZZZ" }))).toBe("pairing_code_invalid");
      expect(await failures()).toBe(before + 3);
      expect((await db.aiDeviceUnifiedPairing.findUniqueOrThrow({ where: { id: lookup.pairingId } })).status).toBe("pending");
      expect(await bindUnifiedPairing(bind)).toMatchObject({ status: "bound", oneClick: false, redirectUri: expect.any(String) });
    } finally {
      await db.failedLoginAttempt.deleteMany({ where: { identifierHash: counter } });
    }
  });

  it("finds a code opened from a link only for a terminal with a loopback address, and flags a different network", async () => {
    await approved("business_action");
    const s = await session();
    const counter = hashLoginIdentifier(`shared-ai-code:user:${member.userId}`);
    try {
      const plain = await pair(false);
      expect(await outcome(lookupUnifiedPairing({ ...web(s.id, plain), viaLink: true }))).toBe("pairing_code_invalid");
      // Typed by hand it is found.
      expect(await lookupUnifiedPairing(web(s.id, plain))).toMatchObject({ callbackRegistered: false });
      const linked = await pair();
      const terminalSource = `198.19.${network}.7`;
      expect(await lookupUnifiedPairing({ ...web(s.id, linked), viaLink: true })).toMatchObject({ callbackRegistered: true, sameNetwork: false });
      expect(await lookupUnifiedPairing({ ...web(s.id, linked), source: terminalSource })).toMatchObject({ sameNetwork: true });
      expect(await lookupUnifiedPairing({ ...web(s.id, linked), source: null })).toMatchObject({ sameNetwork: false });
      // Neither side resolved: not taken as the same network.
      const unresolved = await requestUnifiedPairing({ clientType: "codex", deviceLabel: "Fixture laptop", source: null, now });
      expect(await lookupUnifiedPairing({ ...web(s.id, unresolved), source: null })).toMatchObject({ sameNetwork: false });
    } finally {
      await db.failedLoginAttempt.deleteMany({ where: { identifierHash: counter } });
    }
  });

  it("lists a new approval even behind more than fifty older connections of the member", async () => {
    const history = Array.from({ length: 55 }, (_, i) => ({
      workspaceId, userId: member.userId, membershipId, clientType: "operator_cli", deviceLabel: "Fixture old terminal",
      deviceRef: `unified-history-${suffix}-${i}`, resourceType: "business_action", scopesJson: JSON.stringify(readOnly),
      status: "revoked", requestedAt: at(-80_000 + i), revokedAt: at(-70_000),
    }));
    await db.memberAgentConnection.createMany({ data: history });
    try {
      const business = await approved("business_action");
      const s = await session();
      const p = await pair();
      const lookup = await lookupUnifiedPairing(web(s.id, p));
      expect(lookup.business.map((row) => row.connectionId)).toEqual([business.id]);
    } finally {
      await db.memberAgentConnection.deleteMany({ where: { deviceRef: { startsWith: `unified-history-${suffix}-` } } });
    }
  });

  it("issues one credential when the same confirmed pairing is claimed twice at once", async () => {
    const business = await approved("business_action");
    const s = await session();
    const p = await pair();
    const lookup = await lookupUnifiedPairing(web(s.id, p));
    const bound = await bindUnifiedPairing({ ...web(s.id, p), pairingId: lookup.pairingId, businessConnectionId: business.id, password: fixturePassword });
    const answers = await Promise.all([0, 1].map(() => claimUnifiedPairing(viaReceipt(p, bound), at(6)).then(
      (answer) => answer, (error: { code?: string }) => ({ status: error.code ?? "error" }),
    )));
    const won = answers.filter((answer) => answer.status === "claimed");
    expect(won).toHaveLength(1);
    expect(answers.map((answer) => answer.status).sort()).toEqual(expect.arrayContaining(["claimed"]));
    expect(await db.aiDeviceGrant.count({ where: { connectionId: business.id } })).toBe(1);
    const answer = won[0] as UnifiedClaim;
    if (answer.status === "claimed" && answer.business?.status === "claimed") await revokeBusinessActionDevice(answer.business.refreshToken, at(20));
  });

  it("issues nothing when the terminal cancels after the confirmation", async () => {
    const business = await approved("business_action");
    const s = await session();
    const p = await pair();
    const lookup = await lookupUnifiedPairing(web(s.id, p));
    await bindUnifiedPairing({ ...web(s.id, p), pairingId: lookup.pairingId, businessConnectionId: business.id, password: fixturePassword });
    expect(await cancelUnifiedPairing(p.pollSecret, at(2))).toEqual({ status: "cancelled" });
    expect(await claimUnifiedPairing({ pollSecret: p.pollSecret }, at(6))).toEqual({ status: "cancelled" });
    const row = await db.aiDeviceUnifiedPairing.findUniqueOrThrow({ where: { id: lookup.pairingId } });
    expect(row.status).toBe("cancelled");
    expect(await db.aiDeviceGrant.count({ where: { connectionId: business.id } })).toBe(0);
  });

  it.each(["membership ended", "password changed"] as const)("issues nothing when the %s between confirmation and claim", async (change) => {
    const business = await approved("business_action");
    const s = await session();
    const p = await pair();
    const lookup = await lookupUnifiedPairing(web(s.id, p));
    const bound = await bindUnifiedPairing({ ...web(s.id, p), pairingId: lookup.pairingId, businessConnectionId: business.id, password: fixturePassword });
    const user = await db.user.findUniqueOrThrow({ where: { id: member.userId }, select: { passwordSetAt: true } });
    if (change === "membership ended") {
      await db.membership.update({ where: { id: membershipId }, data: { status: MembershipStatus.INACTIVE } });
    } else {
      await db.user.update({ where: { id: member.userId }, data: { passwordSetAt: at(1) } });
    }
    try {
      const answer = claimed(await claimUnifiedPairing(viaReceipt(p, bound), at(6)));
      expect(answer.business).toEqual({ status: "expired" });
      expect(await db.aiDeviceGrant.count({ where: { connectionId: business.id } })).toBe(0);
    } finally {
      await db.membership.update({ where: { id: membershipId }, data: { status: MembershipStatus.ACTIVE } });
      await db.user.update({ where: { id: member.userId }, data: { passwordSetAt: user.passwordSetAt } });
    }
  });
});
