import { PrismaClient, WorkspaceRole } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, getCurrentWorkspaceSession: vi.fn(actual.getCurrentWorkspaceSession) };
});

import { GET as readMine } from "@/app/api/settings/member-agent-connections/mine/route";
import { GET as readWebsite } from "@/app/api/settings/member-agent-connections/route";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { db } from "@/lib/db";
import {
  addBusinessMember, businessRequest, claimBusinessAccessToken, createBusinessWorkspace,
  databaseNow, enableBusinessActionChannel, type FixtureMember,
} from "./business-action.mysql-test-fixtures";
import { ACTION_APPROVED, ACTION_REQUESTED } from "./business-action-contract";

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const mysql = databaseUrl ? describe.sequential : describe.skip;
const route = "settings/member-agent-connections/mine:GET";
const url = "https://site.example.test/api/settings/member-agent-connections/mine";
const capability = "platform.ai-access.list";
const unrelated = "platform.runtime-cache.health";
const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
const fakeLabel = "Private fixture device label";
const fakeReason = "Private fixture decision";
const fakePrefix = "hmc_fixture";

mysql("own terminal approval list in MySQL", () => {
  let now: Date;
  let member: FixtureMember;
  let admin: FixtureMember;
  let owner: FixtureMember;
  let sameUserElsewhere: FixtureMember;
  let otherAdmin: FixtureMember;
  let restricted: PrismaClient | undefined;
  let account: string | undefined;

  beforeAll(async () => {
    if (!databaseUrl || process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    const parsed = new URL(databaseUrl);
    const schema = parsed.pathname.slice(1);
    if (parsed.protocol !== "mysql:" || !["localhost", "127.0.0.1"].includes(parsed.hostname) ||
        !/^[a-zA-Z0-9_]+$/.test(schema)) throw new Error("Use a local MySQL fixture.");
    enableBusinessActionChannel([route]);
    now = await databaseNow();
    const a = await createBusinessWorkspace(`ai-access-a-${suffix}`, [capability, unrelated]);
    const b = await createBusinessWorkspace(`ai-access-b-${suffix}`, [capability]);
    const memberEmail = `private-person-${suffix}@example.test`;
    member = await addBusinessMember(a, memberEmail, WorkspaceRole.MEMBER, now);
    admin = await addBusinessMember(a, `admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    owner = await addBusinessMember(a, `owner-${suffix}@example.test`, WorkspaceRole.OWNER, now);
    sameUserElsewhere = await addBusinessMember(b, memberEmail, WorkspaceRole.OWNER, now);
    otherAdmin = await addBusinessMember(b, `other-admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    if (process.env.C1_AI_ACCESS_ACL_PROBE !== "1") return;
    if (parsed.hostname !== "localhost" || !parsed.searchParams.get("socket") || parsed.username !== "root") {
      throw new Error("The ACL check needs the private socket fixture.");
    }
    const login = `ai_list_${suffix.replace("-", "_")}`;
    account = `'${login}'@'%'`;
    await db.$executeRawUnsafe(`CREATE USER ${account}`);
    const privileges = [
      ["Workspace", "SELECT"], ["Membership", "SELECT"],
      ["User", "SELECT (id, name, passwordSetAt)"],
      ["MemberAgentConnection", "SELECT (id, userId, membershipId, workspaceId, clientType, resourceType, scopesJson, status, claimDeadlineAt, decidedAt, version, requestedAt)"],
      ["AiDeviceGrant", "SELECT (id, audience, revokedAt, issuedAt, lastRefreshAt, expiresAt, accessExpiresAt, connectionId, connectionVersion, passwordSetAt, membershipJoinedAt, accessDigest)"],
      ["AuditLog", "SELECT, INSERT"],
    ];
    for (const [table, grant] of privileges) await db.$executeRawUnsafe(`GRANT ${grant} ON \`${schema}\`.\`${table}\` TO ${account}`);
    parsed.username = login;
    parsed.password = "";
    restricted = new PrismaClient({ datasources: { db: { url: parsed.href } } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    enableBusinessActionChannel([route]);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    try {
      await restricted?.$disconnect();
      if (account) await db.$executeRawUnsafe(`DROP USER IF EXISTS ${account}`);
    } finally {
      await db.$disconnect();
    }
  });

  const call = (token: string | null, search = "", headers = {}) => readMine(businessRequest(url + search, token, headers));
  async function result(token: string) {
    const answer = await call(token);
    expect(answer.status).toBe(200);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    return (await answer.json()).data;
  }

  it("uses only the terminal allowlist and exact capability, with no browser session fallback", async () => {
    expect((await call(null)).status).toBe(404);
    expect((await call(null, "", { cookie: "session=fixture" })).status).toBe(404);
    const allowed = await claimBusinessAccessToken(member, admin, [capability], now);
    const denied = await claimBusinessAccessToken(member, admin, [unrelated], now);
    vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", "");
    expect((await call(allowed.accessToken)).status).toBe(404);
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
    expect((await call(allowed.accessToken)).status).toBe(404);
    enableBusinessActionChannel([route]);
    expect((await call(allowed.accessToken, "", { cookie: "session=fixture" })).status).toBe(403);
    expect((await call(allowed.accessToken, "?workspaceId=other")).status).toBe(400);
    expect((await call(denied.accessToken)).status).toBe(403);
    expect(getCurrentWorkspaceSession).not.toHaveBeenCalled();
    const refusal = await db.auditLog.findFirstOrThrow({ where: {
      targetId: denied.connectionId, actionType: "BUSINESS_ACTION_CALL_REFUSED",
    } });
    expect(JSON.parse(refusal.payload!)).toEqual({ route, capability, code: "scope_missing" });
    await db.aiDeviceGrant.update({ where: { connectionId: allowed.connectionId }, data: { revokedAt: now } });
    expect((await call(allowed.accessToken)).status).toBe(401);
    await db.memberAgentConnection.update({ where: { id: allowed.connectionId }, data: { status: "revoked" } });
  });

  it("bounds and isolates the list under read-only business-table grants and redacts all audit data", async () => {
    const current = await claimBusinessAccessToken(member, admin, [capability], now);
    const second = await claimBusinessAccessToken(sameUserElsewhere, otherAdmin, [capability], now);
    const approver = await claimBusinessAccessToken(admin, owner, [capability], now);
    const timestamp = new Date(now.getTime() + 1000);
    const padded = (value: number) => String(value).padStart(2, "0");
    const make = (i: number) => ({
      id: `ai-list-${suffix}-${padded(i)}`, deviceRef: `private-device-${suffix}-${padded(i)}`, deviceLabel: fakeLabel,
      workspaceId: member.workspaceId, userId: member.actor.userId, membershipId: member.membershipId,
      clientType: "operator_cli", resourceType: "business_action", scopesJson: "[]", requestedAt: timestamp,
      status: ACTION_REQUESTED, decisionReason: fakeReason, tokenPrefix: fakePrefix,
    });
    const rows = Array.from({ length: 55 }, (_, i) => make(i));
    await db.memberAgentConnection.createMany({ data: [
      ...rows,
      { ...make(61), membershipId: "prior-membership" },
      { ...make(62), resourceType: "member_collaboration" },
      { ...make(63), clientType: "codex" },
    ] });
    await db.memberAgentConnection.update({
      where: { id: make(54).id }, data: { status: ACTION_APPROVED, decidedAt: now, claimDeadlineAt: now },
    });
    await db.memberAgentConnection.update({ where: { id: make(53).id }, data: { status: "rejected" } });
    const verifyListing = async () => {
      const first = await result(current.accessToken);
      expect(first.hasMore).toBe(true);
      expect(first.rows.map((row: { connectionRef: string }) => row.connectionRef)).toEqual(rows.slice(5).reverse().map(row => row.id));
      expect(first.rows[0]).toEqual({ connectionRef: make(54).id, approvalState: "claim_expired",
        requestedAt: timestamp.toISOString(), decidedAt: now.toISOString(), claimDeadlineAt: now.toISOString() });
      expect(first.rows[1].approvalState).toBe("rejected");
      expect(first.rows[2].approvalState).toBe("requested");
      const secondPage = await result(second.accessToken);
      expect(secondPage).toEqual({ rows: [{ connectionRef: second.connectionId, approvalState: "approved",
        requestedAt: now.toISOString(), decidedAt: now.toISOString(), claimDeadlineAt: expect.any(String) }], hasMore: false });
      expect((await result(approver.accessToken)).rows.map((row: { connectionRef: string }) => row.connectionRef)).toEqual([approver.connectionId]);
      const published = JSON.stringify(first);
      for (const value of [fakeLabel, fakeReason, fakePrefix, current.accessToken, "prior-membership", "private-person"]) {
        expect(published.includes(value)).toBe(false);
      }
    };
    if (!restricted) await verifyListing();
    else {
      const limitClient = restricted;
      await expect(limitClient.$queryRawUnsafe("SELECT tokenPrefix FROM MemberAgentConnection")).rejects.toThrow();
      await expect(limitClient.$queryRawUnsafe("SELECT email FROM User")).rejects.toThrow();
      await expect(limitClient.$queryRawUnsafe("SELECT id FROM MemberAgentApproverGrant")).rejects.toThrow();
      await expect(limitClient.$queryRawUnsafe("SELECT id FROM MemberPromptResponseInbox")).rejects.toThrow();
      await expect(limitClient.$executeRawUnsafe("UPDATE MemberAgentConnection SET version=0 WHERE 1=0")).rejects.toThrow();
      const transaction = vi.spyOn(db, "$transaction").mockImplementation(limitClient.$transaction.bind(limitClient) as typeof db.$transaction);
      try {
        await verifyListing();
      } finally {
        transaction.mockRestore();
      }
    }
    const audit = await db.auditLog.findFirstOrThrow({ where: {
      actionType: "BUSINESS_ACTION_READ_SUCCEEDED", targetId: current.connectionId,
    } });
    expect([audit.workspaceId, audit.userId, JSON.parse(audit.payload!)]).toEqual([member.workspaceId, member.actor.userId, { route, capability }]);

    const [user, membership, workspace] = await Promise.all([
      db.user.findUniqueOrThrow({ where: { id: member.actor.userId } }),
      db.membership.findUniqueOrThrow({ where: { id: member.membershipId } }),
      db.workspace.findUniqueOrThrow({ where: { id: member.workspaceId } }),
    ]);
    vi.mocked(getCurrentWorkspaceSession).mockResolvedValue({ user, membership, workspace } as never);
    const website = await readWebsite();
    expect(website.status).toBe(200);
    const data = await website.json();
    expect(data.mine).toContainEqual(expect.objectContaining({ deviceLabel: fakeLabel, decisionReason: fakeReason, tokenPrefix: fakePrefix }));
    expect(data.approvable).toEqual({ scope: "none", connections: [] });
    expect(data.members).toBeNull();
  });

});
