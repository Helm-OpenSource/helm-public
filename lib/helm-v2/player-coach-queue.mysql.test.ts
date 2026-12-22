import { PrismaClient, WorkspaceRole } from "@prisma/client";
import { afterAll, describe, expect, it, vi } from "vitest";

const reader = vi.hoisted(() => ({ client: undefined as PrismaClient | undefined }));
vi.mock("@/lib/db", async (importOriginal) => {
  const { db } = await importOriginal<typeof import("@/lib/db")>();
  return { db: new Proxy(db, {
    get(target, key) {
      const client = reader.client ?? target;
      const value = Reflect.get(client, key);
      return typeof value === "function" ? value.bind(client) : value;
    },
  }) };
});

vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, requireCurrentUser: vi.fn(actual.requireCurrentUser), getCurrentWorkspace: vi.fn(actual.getCurrentWorkspace) };
});
vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return { ...actual, writeAuditLog: vi.fn(actual.writeAuditLog), insertAuditLog: vi.fn(actual.insertAuditLog) };
});
vi.mock("@/lib/ai-device/business-action-device", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-device/business-action-device")>();
  return { ...actual, classifyBusinessActionAccessToken: vi.fn(actual.classifyBusinessActionAccessToken) };
});

import { GET } from "@/app/api/helm-v2/runtime/player-coach/queue/route";
import { getInternalOperatingRuntimeOverview } from "@/features/internal-operating-workspace/queries";
import {
  addBusinessMember, businessRequest, claimBusinessAccessToken, createBusinessWorkspace, databaseNow,
  enableBusinessActionChannel,
} from "@/lib/ai-device/business-action.mysql-test-fixtures";
import { db } from "@/lib/db";
import { insertAuditLog, writeAuditLog } from "@/lib/audit";
import { getCurrentWorkspace, requireCurrentUser } from "@/lib/auth/session";
import { classifyBusinessActionAccessToken } from "@/lib/ai-device/business-action-device";
import { revokeMemberAgentConnection } from "@/lib/member-mcp/connection-service";

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const route = "helm-v2/runtime/player-coach/queue:GET";
const capability = "platform.runtime-player-coach.queue";
const endpoint = "https://site.example.test/api/helm-v2/runtime/player-coach/queue";
const suffix = `${process.pid.toString(36)}${Date.now().toString(36)}`;

async function withQueueReader(check: () => Promise<void>) {
  if (process.env.PLAYER_COACH_QUEUE_ACL_PROBE !== "1") return check();
  const parsed = new URL(databaseUrl!);
  const schema = parsed.pathname.slice(1);
  if (parsed.hostname !== "localhost" || !parsed.searchParams.get("socket") || parsed.username !== "root" ||
      !/^[a-zA-Z0-9_]+$/.test(schema)) throw new Error("The ACL check needs the private socket fixture.");
  const login = `coach_queue_${suffix}`;
  const account = `'${login}'@'%'`;
  await db.$executeRawUnsafe(`CREATE USER ${account}`);
  const tables = [
    "Workspace", "Membership", "User", "MemberAgentConnection", "AiDeviceGrant",
    "EdgeBrief", "ProblemSpace", "RuntimeSession", "DriAssignment", "Meeting", "MeetingNote", "Contact", "_ContactToMeeting",
    "CapabilityCatalogEntry", "CompositionFailure", "Connector", "ConsolidationJob", "CoordinationMetricsDaily", "HandoffPacket",
    "HumanActionExecution", "InitiativeRun", "LimitedAutoIntent", "MemoryCandidate", "MemoryPromotion", "OfficialFollowThrough",
    "OfficialWriteIntent", "PromptCacheTelemetry", "RuntimeEvent", "SignalEvent", "TruthConflict", "VerificationReport",
    "PersistedPayload", "ContextEditEvent", "SessionCheckpoint", "SessionNotebook",
  ];
  try {
    for (const table of tables) await db.$executeRawUnsafe(`GRANT SELECT ON \`${schema}\`.\`${table}\` TO ${account}`);
    // The read's audit row is written through an insert-only path: no read, change or removal of audit history.
    await db.$executeRawUnsafe(`GRANT INSERT ON \`${schema}\`.\`AuditLog\` TO ${account}`);
    parsed.username = login;
    parsed.password = "";
    const client = new PrismaClient({ datasources: { db: { url: parsed.href } } });
    try {
      await expect(client.$executeRawUnsafe("UPDATE EdgeBrief SET title=title WHERE 1=0")).rejects.toThrow();
      await expect(client.$queryRawUnsafe("SELECT id FROM AuditLog")).rejects.toThrow();
      await expect(client.$executeRawUnsafe("UPDATE AuditLog SET summary=summary WHERE 1=0")).rejects.toThrow();
      await expect(client.$executeRawUnsafe("DELETE FROM AuditLog WHERE 1=0")).rejects.toThrow();
      reader.client = client;
      await check();
    } finally {
      reader.client = undefined;
      await client.$disconnect();
    }
  } finally {
    await db.$executeRawUnsafe(`DROP USER IF EXISTS ${account}`);
  }
}

describe.skipIf(!databaseUrl)("stored player-coach queues in MySQL", () => {
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  it("keeps related data in the selected workspace and leaves stored briefs untouched", async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel([route]);
    const now = await databaseNow();
    const spare = "fixture.record.read";
    const own = await createBusinessWorkspace(`coach-own-${suffix}`, [capability, spare]);
    const other = await createBusinessWorkspace(`coach-other-${suffix}`, []);
    const ordinary = await addBusinessMember(own, `coach-reader-${suffix}@example.test`, WorkspaceRole.MEMBER, now);
    const admin = await addBusinessMember(own, `coach-admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    const owner = await addBusinessMember(own, `coach-owner-${suffix}@example.test`, WorkspaceRole.OWNER, now);
    const operator = await addBusinessMember(own, `coach-operator-${suffix}@example.test`, WorkspaceRole.OPERATOR, now);
    const device = await claimBusinessAccessToken(admin, owner, [capability], now);
    const call = () => GET(businessRequest(endpoint, device.accessToken));
    const scope = { workspaceId: own };
    for (const [member, scopes] of [[ordinary, [capability]], [operator, [capability]], [admin, [spare]]] as const) {
      const refused = await claimBusinessAccessToken(member, owner, [...scopes], now);
      const response = await GET(businessRequest(endpoint, refused.accessToken));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: { code: "route_not_allowed" } });
    }
    const ownerDevice = await claimBusinessAccessToken(owner, admin, [capability], now);
    expect(await (await GET(businessRequest(endpoint, ownerDevice.accessToken))).json()).toEqual({ success: true, data: [] });
    expect(await (await call()).json()).toEqual({ success: true, data: [] });
    expect((await getInternalOperatingRuntimeOverview(own)).playerCoachQueue).toEqual([]);
    expect(await db.edgeBrief.count({ where: scope })).toBe(0);

    const meeting = (tag: string, workspaceId: string) => db.meeting.create({ data: {
      workspaceId, title: tag, startsAt: now, endsAt: now,
    } });
    const ownMeeting = await meeting("Fixture home meeting", own);
    const otherMeeting = await meeting("Fixture inaccessible meeting", other);
    const session = (tag: string, workspaceId: string, meetingId?: string) => db.runtimeSession.create({ data: {
      workspaceId, meetingId, sessionKey: `coach-${tag}-${suffix}`, label: "Fixture", currentStage: "fixture", boundaryNote: "fixture",
    } });
    const ownSession = await session("home", own);
    const otherSession = await session("other", other, otherMeeting.id);
    const fallbackSession = await session("fallback", own, ownMeeting.id);
    const problem = (tag: string, workspaceId: string, runtimeSessionId: string, meetingId: string) => db.problemSpace.create({ data: {
      workspaceId, runtimeSessionId, meetingId, problemKey: `coach-problem-${tag}-${suffix}`,
      title: tag, summary: "fixture", nextStep: "fixture",
    } });
    const homeProblem = await problem("Fixture home problem", own, ownSession.id, ownMeeting.id);
    const otherProblem = await problem("Fixture inaccessible problem", other, otherSession.id, otherMeeting.id);
    const unrelatedMeeting = await problem("Fixture problem with fallback", own, fallbackSession.id, otherMeeting.id);
    const assignment = (workspaceId: string, assignedUserName: string, at: Date) => db.driAssignment.create({ data: {
      workspaceId, assignedUserName, assignedByName: "Fixture reviewer", assignmentKey: `coach-dri-${workspaceId}-${suffix}`,
      problemSpaceId: homeProblem.id, updatedAt: at,
    } });
    await assignment(own, "Fixture local assignee", now);
    await assignment(other, "Fixture inaccessible assignee", new Date(now.getTime() + 1000));
    const brief = (tag: string, order: number, runtimeSessionId: string, problemSpaceId?: string, summary = "Fixture stored summary") => db.edgeBrief.create({ data: {
      workspaceId: own, runtimeSessionId, problemSpaceId, audience: "PLAYER_COACH", briefKey: `coach-brief-${tag}-${suffix}`,
      title: tag, summary, markdown: "Fixture Markdown", updatedAt: new Date(now.getTime() + order * 1000),
    } });
    const legitimate = await brief("Fixture linked brief", 3, ownSession.id, homeProblem.id);
    const mismatched = await brief(otherProblem.title, 2, ownSession.id, otherProblem.id, "Fixture unrelated stored summary");
    const mismatchedSession = await brief("Fixture sessionless brief", 1, otherSession.id);
    const fallback = await brief("Fixture fallback brief", 0, fallbackSession.id, unrelatedMeeting.id);
    const unlinked = await brief("Fixture unlinked brief", -1, ownSession.id);
    const snapshot = () => db.edgeBrief.findMany({ where: scope, orderBy: { id: "asc" } });
    const before = await snapshot();
    const browserMember = await db.membership.findUniqueOrThrow({
      where: { id: ordinary.membershipId },
      include: { user: { include: { memberships: { include: { workspace: true } } } },
        workspace: { include: { billingAccount: true, trialState: true, workerEntitlements: true } } },
    });

    await withQueueReader(async () => {
      const response = await call();
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const { data: json } = await response.json();
      expect(json).toEqual([legitimate, fallback, unlinked].map(({ id, updatedAt }) => ({
        briefRef: id, updatedAt: updatedAt.toISOString(),
      })));
      vi.mocked(requireCurrentUser).mockResolvedValueOnce(browserMember.user);
      vi.mocked(getCurrentWorkspace).mockResolvedValueOnce(browserMember.workspace);
      const browser = await GET(businessRequest(endpoint, null));
      expect(browser.status).toBe(200);
      expect((await browser.json()).data).toEqual([
        { id: legitimate.id, title: legitimate.title, summary: legitimate.summary,
          problemSpaceId: homeProblem.id, problemSpaceTitle: homeProblem.title },
        { id: fallback.id, title: fallback.title, summary: fallback.summary,
          problemSpaceId: unrelatedMeeting.id, problemSpaceTitle: unrelatedMeeting.title },
        { id: unlinked.id, title: unlinked.title, summary: unlinked.summary, problemSpaceId: null, problemSpaceTitle: null },
      ]);

      const rows = (await getInternalOperatingRuntimeOverview(own)).playerCoachQueue;
      expect(rows.map((row) => row.id)).toEqual([legitimate.id, fallback.id, unlinked.id]);
      expect(rows[0]).toMatchObject({ problemSpaceId: homeProblem.id, problemSpaceTitle: homeProblem.title,
        href: `/meetings/${ownMeeting.id}`, driSummary: expect.stringContaining("Fixture local assignee") });
      expect(rows[1]?.href).toBe(`/meetings/${ownMeeting.id}`);
      expect(rows[2]).toMatchObject({
        problemSpaceId: null, problemSpaceTitle: null, groundingSummary: null, truthPosture: null, driSummary: null, href: "/operating",
      });
      for (const withheld of [mismatched.id, mismatched.title, mismatched.summary, mismatchedSession.id,
        otherProblem.id, otherMeeting.id, "Fixture inaccessible assignee"]) {
        expect(JSON.stringify(json)).not.toContain(withheld);
        expect(JSON.stringify(rows)).not.toContain(withheld);
      }
    });
    expect(await snapshot()).toEqual(before);
    expect(await db.driAssignment.count({ where: { problemSpaceId: homeProblem.id } })).toBe(2);

    await db.edgeBrief.create({ data: {
      workspaceId: other, runtimeSessionId: otherSession.id, briefKey: `other-coach-${suffix}`,
      audience: "PLAYER_COACH", title: "Fixture peer workspace", summary: "Fixture", markdown: "Fixture", updatedAt: now,
    } });
    for (const index of Array.from({ length: 13 }, (_, i) => i + 1)) {
      await brief(`Fixture sorted ${index}`, 10, ownSession.id);
    }
    const sortedBefore = await snapshot();
    const sorted = sortedBefore.filter(({ title }) => title.startsWith("Fixture sorted")).slice(0, 12);
    const readAudits = async () => (await db.auditLog.findMany({
      where: { ...scope, actionType: "BUSINESS_ACTION_READ_SUCCEEDED" },
      select: { id: true, userId: true, actorType: true, targetType: true, targetId: true, summary: true, payload: true, relatedObjectId: true },
    })).map(({ payload, ...row }) => ({ ...row, payload: JSON.parse(payload ?? "null") as unknown }));
    const [auditBefore, eventsBefore, readsBefore] = await Promise.all([
      db.auditLog.count({ where: scope }), db.eventLog.count({ where: scope }), readAudits(),
    ]);
    const sortedBody = { success: true, data: sorted.map(({ id, updatedAt }) => ({ briefRef: id, updatedAt: updatedAt.toISOString() })) };
    await withQueueReader(async () => {
      const sortedRead = await call();
      expect(await sortedRead.json()).toEqual(sortedBody);
    });
    // One fixed-field audit row per successful read, written before the answer; nothing else is recorded.
    expect(await db.auditLog.count({ where: scope })).toBe(auditBefore + 1);
    const seen = new Set(readsBefore.map(({ id }) => id));
    expect((await readAudits()).filter(({ id }) => !seen.has(id)).map(({ id: _id, ...row }) => row)).toEqual([{
      userId: admin.actor.userId, actorType: "USER", targetType: "MemberAgentConnection", targetId: device.connectionId,
      summary: "Operator terminal read", payload: { route, capability }, relatedObjectId: null,
    }]);
    expect(await db.eventLog.count({ where: scope })).toBe(eventsBefore);
    expect(await snapshot()).toEqual(sortedBefore);

    // Without its audit row the read answers the closed 503 and carries no data.
    // The read audit inside the transaction goes through the insert-only path, never the read-back one.
    expect(vi.mocked(writeAuditLog).mock.calls.map(([row]) => row.actionType)).not.toContain("BUSINESS_ACTION_READ_SUCCEEDED");
    expect(vi.mocked(insertAuditLog).mock.calls.map(([row]) => row.actionType)).toContain("BUSINESS_ACTION_READ_SUCCEEDED");
    vi.mocked(insertAuditLog).mockRejectedValueOnce(new Error("Fixture audit failure"));
    const unaudited = await call();
    expect([unaudited.status, unaudited.headers.get("cache-control"), await unaudited.text()])
      .toEqual([503, "no-store", JSON.stringify({ error: { code: "temporarily_unavailable" } })]);
    expect(await db.auditLog.count({ where: scope })).toBe(auditBefore + 1);

    const classify = vi.mocked(classifyBusinessActionAccessToken);
    const actual = await vi.importActual<typeof import("@/lib/ai-device/business-action-device")>("@/lib/ai-device/business-action-device");
    classify.mockImplementationOnce(async (...args) => {
      const seen = await actual.classifyBusinessActionAccessToken(...args);
      expect(seen.ok).toBe(true);
      await revokeMemberAgentConnection({ workspaceId: own, connectionId: device.connectionId, actor: admin.actor, now });
      return seen;
    });
    const revoked = await call();
    expect(revoked.status).toBe(401);
    expect(await revoked.json()).toEqual({ error: { code: "sign_in_required" } });
    expect(await snapshot()).toEqual(sortedBefore);
  });
});
