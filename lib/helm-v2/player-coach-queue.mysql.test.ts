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

import { GET } from "@/app/api/helm-v2/runtime/player-coach/queue/route";
import { getInternalOperatingRuntimeOverview } from "@/features/internal-operating-workspace/queries";
import {
  addBusinessMember, businessRequest, claimBusinessAccessToken, createBusinessWorkspace, databaseNow,
  enableBusinessActionChannel,
} from "@/lib/ai-device/business-action.mysql-test-fixtures";
import { db } from "@/lib/db";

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
    parsed.username = login;
    parsed.password = "";
    const client = new PrismaClient({ datasources: { db: { url: parsed.href } } });
    try {
      await expect(client.$executeRawUnsafe("UPDATE EdgeBrief SET title=title WHERE 1=0")).rejects.toThrow();
      await expect(client.$queryRawUnsafe("SELECT id FROM AuditLog")).rejects.toThrow();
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
    const own = await createBusinessWorkspace(`coach-own-${suffix}`, [capability]);
    const other = await createBusinessWorkspace(`coach-other-${suffix}`, []);
    const reader = await addBusinessMember(own, `coach-reader-${suffix}@example.test`, WorkspaceRole.MEMBER, now);
    const admin = await addBusinessMember(own, `coach-admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    const device = await claimBusinessAccessToken(reader, admin, [capability], now);
    const call = () => GET(businessRequest(endpoint, device.accessToken));
    const scope = { workspaceId: own };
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

    await withQueueReader(async () => {
      const response = await call();
      expect(response.status).toBe(200);
      const { data: json } = await response.json();
      expect(json).toEqual([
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
  });
});
