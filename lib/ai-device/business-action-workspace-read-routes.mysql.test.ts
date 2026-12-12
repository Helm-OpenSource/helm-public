import { createHash, randomUUID } from "node:crypto";
import { WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Call counters around the real session functions and the real read services.
vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return { ...actual, writeAuditLog: vi.fn(actual.writeAuditLog) };
});
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, requireCurrentUser: vi.fn(actual.requireCurrentUser), getCurrentWorkspace: vi.fn(actual.getCurrentWorkspace),
    getCurrentWorkspaceSessionOrNull: vi.fn(actual.getCurrentWorkspaceSessionOrNull) };
});
vi.mock("@/lib/memory/blocker.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/memory/blocker.service")>();
  return { ...actual, getBlockers: vi.fn(actual.getBlockers) };
});
vi.mock("@/lib/memory/commitment.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/memory/commitment.service")>();
  return { ...actual, getCommitments: vi.fn(actual.getCommitments) };
});
vi.mock("@/lib/helm-v2/runtime-upgrade", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/helm-v2/runtime-upgrade")>();
  return {
    ...actual,
    getRuntimeCacheHealth: vi.fn(actual.getRuntimeCacheHealth),
    getPlayerCoachQueue: vi.fn(actual.getPlayerCoachQueue),
    listConsolidationJobsForWorkspace: vi.fn(actual.listConsolidationJobsForWorkspace),
    listProblemSpacesForWorkspace: vi.fn(actual.listProblemSpacesForWorkspace),
    listReflectionJobsForWorkspace: vi.fn(actual.listReflectionJobsForWorkspace),
  };
});

vi.mock("@/lib/evolution/pattern-detection.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/evolution/pattern-detection.service")>();
  return { ...actual, refreshEvolutionState: vi.fn(actual.refreshEvolutionState) };
});

import { POST as createMeetingBlocker } from "@/app/api/meetings/[id]/blockers/route";
import { POST as createMeetingCommitment } from "@/app/api/meetings/[id]/commitments/route";
import { GET as meetingResult } from "@/app/api/meetings/[id]/memory-result/route";
import { refreshEvolutionState } from "@/lib/evolution/pattern-detection.service";
import { createMeetingMemoryFromBrowser, readMeetingMemoryFromBrowser } from "@/lib/memory/meeting-memory-write";
import { GET as blockersRoute } from "@/app/api/blockers/route";
import { GET as commitmentsRoute } from "@/app/api/commitments/route";
import { GET as cacheHealthRoute } from "@/app/api/helm-v2/runtime/cache-health/route";
import { GET as consolidationJobsRoute } from "@/app/api/helm-v2/runtime/consolidation/jobs/route";
import { GET as playerCoachQueueRoute } from "@/app/api/helm-v2/runtime/player-coach/queue/route";
import { GET as problemSpacesRoute } from "@/app/api/helm-v2/runtime/problem-spaces/route";
import { GET as reflectionJobsRoute } from "@/app/api/helm-v2/runtime/reflection/jobs/route";
import { writeAuditLog } from "@/lib/audit";
import { getCurrentWorkspace, getCurrentWorkspaceSessionOrNull, requireCurrentUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import {
  getPlayerCoachQueue,
  getRuntimeCacheHealth,
  listConsolidationJobsForWorkspace,
  listProblemSpacesForWorkspace,
  listReflectionJobsForWorkspace,
} from "@/lib/helm-v2/runtime-upgrade";
import { getBlockers } from "@/lib/memory/blocker.service";
import { getCommitments } from "@/lib/memory/commitment.service";
import { describeOperatorReadRoutes } from "./business-action-read-routes.mysql-test-harness";
import {
  addBusinessMember, businessRequest, claimBusinessAccessToken, createBusinessWorkspace,
  databaseNow, enableBusinessActionChannel,
} from "./business-action.mysql-test-fixtures";

// The cache health answer is counts only, so each workspace's rows save a different number of tokens.
const tokensSaved = { alpha: 7101, beta: 7202 } as const;

describeOperatorReadRoutes("operator terminal on the workspace list read routes", {
  website: { requireCurrentUser: vi.mocked(requireCurrentUser), getCurrentWorkspace: vi.mocked(getCurrentWorkspace) },
  async seed(workspaceId, marker, suffix) {
    const source = { sourceType: "MEETING_NOTE", sourceId: "fixture" } as const;
    await db.blocker.create({ data: { workspaceId, title: `Blocker ${marker}`, blockerType: "fixture", blockerText: "fixture", ...source } });
    await db.commitment.create({ data: { workspaceId, title: `Commitment ${marker}`, commitmentText: "fixture", ...source } });
    await db.promptCacheTelemetry.create({ data: {
      workspaceId, cacheKey: `cache-${marker}-${suffix}`, promptLabel: "fixture", cacheStatus: "hit",
      tokensBefore: 10_000, tokensAfter: 10_000 - tokensSaved[marker], tokensSaved: tokensSaved[marker],
    } });
    const session = await db.runtimeSession.create({ data: {
      workspaceId, sessionKey: `session-${marker}-${suffix}`, label: "fixture", currentStage: "fixture", boundaryNote: "fixture",
    } });
    await db.problemSpace.create({ data: {
      workspaceId, runtimeSessionId: session.id, problemKey: `problem-${marker}-${suffix}`, title: `Problem ${marker}`, summary: "fixture", nextStep: "fixture",
    } });
    await db.edgeBrief.create({ data: {
      workspaceId, runtimeSessionId: session.id, briefKey: `brief-${marker}-${suffix}`, audience: "PLAYER_COACH",
      title: `Brief ${marker}`, summary: "fixture", markdown: "fixture",
    } });
    for (const [jobType, label] of [["fixture_consolidation", "Consolidation"], ["meeting_reflection", "Reflection"]] as const) {
      await db.consolidationJob.create({ data: {
        workspaceId, runtimeSessionId: session.id, jobKey: `${jobType}-${marker}-${suffix}`, jobType,
        inputSummary: `${label} ${marker}`, reviewPosture: "fixture",
      } });
    }
    return null;
  },
  routes: [
    { key: "blockers:GET", capability: "platform.blocker.list", path: () => "/api/blockers",
      get: (request) => blockersRoute(request), reached: vi.mocked(getBlockers) },
    { key: "commitments:GET", capability: "platform.commitment.list", path: () => "/api/commitments",
      get: (request) => commitmentsRoute(request), reached: vi.mocked(getCommitments) },
    { key: "helm-v2/runtime/cache-health:GET", capability: "platform.runtime-cache.health", path: () => "/api/helm-v2/runtime/cache-health",
      get: (request) => cacheHealthRoute(request), reached: vi.mocked(getRuntimeCacheHealth),
      shows: (marker) => `"tokensSaved":${tokensSaved[marker]}` },
    { key: "helm-v2/runtime/consolidation/jobs:GET", capability: "platform.runtime-consolidation-job.list",
      path: () => "/api/helm-v2/runtime/consolidation/jobs", get: (request) => consolidationJobsRoute(request),
      reached: vi.mocked(listConsolidationJobsForWorkspace) },
    { key: "helm-v2/runtime/player-coach/queue:GET", capability: "platform.runtime-player-coach.queue",
      path: () => "/api/helm-v2/runtime/player-coach/queue", get: (request) => playerCoachQueueRoute(request),
      reached: vi.mocked(getPlayerCoachQueue) },
    { key: "helm-v2/runtime/problem-spaces:GET", capability: "platform.runtime-problem-space.list",
      path: () => "/api/helm-v2/runtime/problem-spaces", get: (request) => problemSpacesRoute(request),
      reached: vi.mocked(listProblemSpacesForWorkspace) },
    { key: "helm-v2/runtime/reflection/jobs:GET", capability: "platform.runtime-reflection-job.list",
      path: () => "/api/helm-v2/runtime/reflection/jobs", get: (request) => reflectionJobsRoute(request),
      reached: vi.mocked(listReflectionJobsForWorkspace) },
  ],
});

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const cacheHealthKey = "helm-v2/runtime/cache-health:GET";
const cacheHealthCapability = "platform.runtime-cache.health";
const cacheHealthUrl = "https://site.example.test/api/helm-v2/runtime/cache-health";

(databaseUrl ? describe.sequential : describe.skip)("audited runtime cache health against MySQL", () => {
  let workspaceId: string;
  let userId: string;
  let accessToken: string;
  let connectionId: string;
  const access = () => cacheHealthRoute(businessRequest(cacheHealthUrl, accessToken));
  const reads = () => db.auditLog.findMany({
    where: { targetId: connectionId, actionType: "BUSINESS_ACTION_READ_SUCCEEDED" },
    select: { workspaceId: true, userId: true, actor: true, actorType: true, targetType: true, targetId: true, payload: true },
  });

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel([cacheHealthKey]);
    const now = await databaseNow();
    const suffix = `${process.pid.toString(36)}-${now.getTime().toString(36)}`;
    workspaceId = await createBusinessWorkspace(`cache-health-${suffix}`, [cacheHealthCapability]);
    const operator = await addBusinessMember(workspaceId, `cache-health-member-${suffix}@example.test`, WorkspaceRole.OPERATOR, now);
    const approver = await addBusinessMember(workspaceId, `cache-health-approver-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    userId = operator.actor.userId;
    ({ accessToken, connectionId } = await claimBusinessAccessToken(operator, approver, [cacheHealthCapability], now));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  it("preserves an empty workspace and summarizes only the newest 50 samples with identity-only audit rows", async () => {
    const empty = await access();
    expect([empty.status, empty.headers.get("cache-control"), await empty.json()]).toEqual([
      200, "no-store", { success: true, data: { entries: 0, hitRate: 0, tokensSaved: 0 } },
    ]);
    const initialAudit = (await reads()).map(({ payload, ...identity }) => ({ ...identity, payload: JSON.parse(payload ?? "null") }));
    expect(initialAudit).toEqual([{
      workspaceId, userId, targetId: connectionId, actor: "Operator terminal", actorType: "USER",
      targetType: "MemberAgentConnection", payload: { route: cacheHealthKey, capability: cacheHealthCapability },
    }]);
    await db.promptCacheTelemetry.createMany({ data: Array.from({ length: 51 }, (_, index) => ({
      workspaceId, cacheKey: `${workspaceId}-cache-${index}`, promptLabel: "synthetic label",
      cacheStatus: index % 2 === 0 ? "hit" : "miss", tokensBefore: 200, tokensAfter: index === 0 ? 100 : 198,
      tokensSaved: index === 0 ? 100 : 2, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
    })) });
    const sampled = await access();
    expect([sampled.status, await sampled.json()]).toEqual([
      200, { success: true, data: { entries: 50, hitRate: 50, tokensSaved: 100 } },
    ]);
    const audit = await reads();
    expect(audit).toHaveLength(2);
    expect(audit[1]).toEqual(audit[0]);
  });

  it("returns unavailable when the cache read fails, without attempting a success audit", async () => {
    const baseline = await reads();
    const audits = vi.mocked(writeAuditLog).mock.calls.length;
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(getRuntimeCacheHealth).mockRejectedValueOnce(Object.assign(new Error("fixture-only cache read error"), { code: "P2024" }));
    try {
      const response = await access();
      expect([response.status, response.headers.get("cache-control"), await response.json()]).toEqual([
        503, "no-store", { error: { code: "temporarily_unavailable" } },
      ]);
      expect(writeAuditLog).toHaveBeenCalledTimes(audits);
      expect(await reads()).toEqual(baseline);
      expect(log).toHaveBeenCalledWith("[business-action]", JSON.stringify({
        event: "read_failed", route: cacheHealthKey, error: "Error:P2024",
      }));
    } finally {
      log.mockRestore();
    }
  });

  it("withholds the summary when the audit write fails, leaving no success row", async () => {
    const baseline = await reads();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(writeAuditLog).mockRejectedValueOnce(Object.assign(new Error("fixture-only audit error"), { code: "P2024" }));
    try {
      const response = await access();
      expect([response.status, response.headers.get("cache-control"), await response.json()]).toEqual([
        503, "no-store", { error: { code: "temporarily_unavailable" } },
      ]);
      expect(await reads()).toEqual(baseline);
      expect(log).toHaveBeenCalledWith("[business-action]", JSON.stringify({
        event: "read_audit_failed", route: cacheHealthKey, error: "Error:P2024",
      }));
    } finally {
      log.mockRestore();
    }
  });
});

(databaseUrl ? describe.sequential : describe.skip)("explicit blockers and commitments in a visible meeting", () => {
  const keys = ["meetings/[id]/blockers:POST", "meetings/[id]/commitments:POST", "meetings/[id]/memory-result:GET"];
  const scopes = ["platform.meeting-blocker.create", "platform.meeting-commitment.create", "platform.meeting-memory.result"];
  const fixtureText = "Synthetic meeting narrative";
  let workspaceId: string, first: string, second: string, foreign: string;
  let reviewer: FixtureMember, visitor: FixtureMember;
  let full: Awaited<ReturnType<typeof claimBusinessAccessToken>>, visitorToken: typeof full, resultOnly: typeof full, otherActor: typeof full;
  let browserSession: NonNullable<Awaited<ReturnType<typeof getCurrentWorkspaceSessionOrNull>>>;
  const blocker = () => ({ kind: "blocker" as const, title: fixtureText, blockerText: fixtureText, blockerType: "Fixture", operationKey: randomUUID() });
  const commitment = () => ({ kind: "commitment" as const, title: fixtureText, commitmentText: fixtureText,
    dueDate: "2026-01-01T00:00:00.000Z", operationKey: randomUUID() });
  const context = (id: string) => ({ params: Promise.resolve({ id }) });
  const url = (id: string, segment: string) => `https://site.example.test/api/meetings/${id}/${segment}`;
  async function write(id: string, body: object, kind: "blockers" | "commitments", token: string | null = full.accessToken) {
    const handler = kind === "blockers" ? createMeetingBlocker : createMeetingCommitment;
    const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
    return handler(new Request(url(id, kind), { method: "POST", headers, body: JSON.stringify(body) }), context(id));
  }
  function result(id: string, operationKey: string, token = full.accessToken) {
    return meetingResult(businessRequest(`${url(id, "memory-result")}?operationKey=${operationKey}`, token), context(id));
  }
  async function useBrowser<T>(callback: () => Promise<T>) {
    vi.mocked(getCurrentWorkspaceSessionOrNull).mockResolvedValue(browserSession);
    try { return await callback(); }
    finally { vi.mocked(getCurrentWorkspaceSessionOrNull).mockReset(); }
  }

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel(keys);
    const now = await databaseNow();
    workspaceId = await createBusinessWorkspace(`meeting-write-${randomUUID()}`, scopes);
    const otherWorkspace = await createBusinessWorkspace(`meeting-write-other-${randomUUID()}`, scopes);
    reviewer = await addBusinessMember(workspaceId, `${randomUUID()}@example.test`, WorkspaceRole.REVIEWER, now);
    visitor = await addBusinessMember(workspaceId, `${randomUUID()}@example.test`, WorkspaceRole.MEMBER, now);
    const admin = await addBusinessMember(workspaceId, `${randomUUID()}@example.test`, WorkspaceRole.ADMIN, now);
    const another = await addBusinessMember(workspaceId, `${randomUUID()}@example.test`, WorkspaceRole.OPERATOR, now);
    const foreignAdmin = await addBusinessMember(otherWorkspace, `${randomUUID()}@example.test`, WorkspaceRole.ADMIN, now);
    full = await claimBusinessAccessToken(reviewer, admin, scopes, now);
    visitorToken = await claimBusinessAccessToken(visitor, admin, scopes, now);
    otherActor = await claimBusinessAccessToken(another, admin, scopes, now);
    resultOnly = await claimBusinessAccessToken(reviewer, admin, [scopes[2]], now);
    const createMeeting = (ws: string, ownerId = admin.actor.userId) => db.meeting.create({ data: { workspaceId: ws, ownerId,
      title: fixtureText, startsAt: now, endsAt: new Date(+now + 3600_000) } });
    first = (await createMeeting(workspaceId)).id;
    second = (await createMeeting(workspaceId)).id;
    foreign = (await createMeeting(otherWorkspace, foreignAdmin.actor.userId)).id;
    const auth = await db.authSession.create({ data: { userId: reviewer.actor.userId, activeWorkspaceId: workspaceId,
      providerType: "PASSWORD", sessionKeyHash: createHash("sha256").update(randomUUID()).digest("hex"), expiresAt: new Date(+now + 600_000) } });
    const membership = await db.membership.findUniqueOrThrow({ where: { id: reviewer.membershipId }, include: { user: true, workspace: true } });
    browserSession = { authSessionId: auth.id, membership, user: membership.user, workspace: membership.workspace } as typeof browserSession;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  it("serializes browser and terminal creation to one blocker, and either entry reads the first receipt", async () => {
    const input = blocker();
    const [browser, terminal] = await Promise.all([useBrowser(() => createMeetingMemoryFromBrowser(first, input)), write(first, input, "blockers")]);
    expect(browser.state).toBe("committed");
    expect(terminal.status).toBe(200);
    const receipt = (await terminal.json()).data;
    expect(receipt).toMatchObject({ operationKey: input.operationKey, meetingId: first, status: "OPEN", kind: "blocker", delta: "recorded" });
    expect(JSON.stringify(receipt)).not.toContain(fixtureText);
    if (browser.state === "committed") expect(browser.data.recordId).toBe(receipt.recordId);
    const fromBrowser = await useBrowser(() => readMeetingMemoryFromBrowser(first, input.operationKey));
    expect(fromBrowser).toMatchObject({ state: "committed", data: { recordId: receipt.recordId } });
    expect((await (await result(first, input.operationKey, resultOnly.accessToken)).json()).data.recordId).toBe(receipt.recordId);
    expect((await result(second, input.operationKey)).status).toBe(404);
    expect((await result(first, input.operationKey, otherActor.accessToken)).status).toBe(404);
    expect((await write(second, input, "blockers")).status).toBe(409);
    const row = await db.blocker.findUniqueOrThrow({ where: { id: receipt.recordId } });
    expect(row).toMatchObject({ workspaceId, relatedMeetingId: first, sourceId: first, sourceType: "MEETING", severity: 70 });
    expect(await db.blocker.count({ where: { relatedMeetingId: first } })).toBe(1);
    expect(await db.deltaEvent.count({ where: { objectId: row.id, eventType: "blocker_created" } })).toBe(1);
    const audit = await db.auditLog.findMany({ where: { targetId: row.id, actionType: "BLOCKER_CREATED" } });
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toContain(fixtureText);
  });

  it("writes an overdue commitment for the authenticated actor and refuses invalid roles, associations and revoked standing", async () => {
    const input = commitment();
    expect((await write(first, input, "commitments", null)).status).toBe(404);
    expect((await write(first, input, "commitments", visitorToken.accessToken)).status).toBe(403);
    expect((await write(first, input, "commitments", resultOnly.accessToken)).status).toBe(403);
    expect((await write(foreign, input, "commitments")).status).toBe(404);
    expect((await write(first, { ...input, relatedCompanyId: "other" }, "commitments")).status).toBe(400);
    expect((await write(first, { ...input, ownerUserId: visitor.actor.userId }, "commitments")).status).toBe(400);
    const success = await write(first, input, "commitments");
    expect(success.status).toBe(200);
    const { data } = await success.json();
    expect(data).toMatchObject({ status: "OVERDUE", kind: "commitment", operationKey: input.operationKey });
    const record = await db.commitment.findUniqueOrThrow({ where: { id: data.recordId } });
    expect(record).toMatchObject({ sourceId: first, sourceType: "MEETING", relatedMeetingId: first, ownerUserId: reviewer.actor.userId,
      overdueFlag: true, status: "OVERDUE" });
    expect(await db.deltaEvent.count({ where: { objectId: record.id, eventType: "commitment_overdue" } })).toBe(1);
    expect(await useBrowser(() => readMeetingMemoryFromBrowser(first, input.operationKey))).toMatchObject({ state: "committed", data: { recordId: record.id } });
    await db.membership.update({ where: { id: reviewer.membershipId }, data: { role: "MEMBER" } });
    try {
      expect(await useBrowser(() => readMeetingMemoryFromBrowser(first, input.operationKey))).toEqual({ state: "forbidden" });
      expect(await useBrowser(() => createMeetingMemoryFromBrowser(first, commitment()))).toEqual({ state: "forbidden" });
      expect([401, 403]).toContain((await result(first, input.operationKey)).status);
    } finally { await db.membership.update({ where: { id: reviewer.membershipId }, data: { role: "REVIEWER" } }); }
    expect(await db.commitment.count({ where: { workspaceId } })).toBe(1);
  });

  it("rolls back the source, delta and receipt on audit failure and recovers a pending refresh without making another record", async () => {
    const input = blocker();
    const before = await db.deltaEvent.count({ where: { workspaceId } });
    vi.mocked(writeAuditLog).mockRejectedValueOnce(new Error(fixtureText));
    expect((await write(second, input, "blockers")).status).toBe(503);
    expect((await result(second, input.operationKey)).status).toBe(404);
    expect(await db.blocker.count({ where: { relatedMeetingId: second } })).toBe(0);
    expect(await db.deltaEvent.count({ where: { workspaceId } })).toBe(before);
    vi.mocked(refreshEvolutionState).mockRejectedValueOnce(new Error(fixtureText));
    const pending = await write(second, input, "blockers");
    expect(pending.status).toBe(200);
    const firstReceipt = (await pending.json()).data;
    expect(firstReceipt).toMatchObject({ delta: "recorded", evolution: "pending" });
    await db.meetingMemoryWriteReceipt.updateMany({ where: { meetingId: second }, data: { evolutionAttemptId: randomUUID(),
      evolutionLeaseUntil: new Date(0) } });
    const recovered = await useBrowser(() => createMeetingMemoryFromBrowser(second, input));
    expect(recovered).toMatchObject({ state: "committed", data: { ...firstReceipt, createdAt: expect.any(Date), evolution: "complete" } });
    expect(await db.blocker.count({ where: { relatedMeetingId: second } })).toBe(1);
    expect(await db.deltaEvent.count({ where: { workspaceId } })).toBe(before + 1);
    expect(await db.meetingMemoryWriteReceipt.count({ where: { meetingId: second } })).toBe(1);
    expect(await db.auditLog.count({ where: { targetId: firstReceipt.recordId, actionType: "BLOCKER_CREATED" } })).toBe(1);
  });

  it("does not let an expired attempt release a newer claim for the same committed operation", async () => {
    const input = blocker();
    const firstStarted = Promise.withResolvers<void>(), secondStarted = Promise.withResolvers<void>();
    const firstFinished = Promise.withResolvers<never>(), secondFinished = Promise.withResolvers<Awaited<ReturnType<typeof refreshEvolutionState>>>();
    vi.mocked(refreshEvolutionState)
      .mockImplementationOnce(() => { firstStarted.resolve(); return firstFinished.promise; })
      .mockImplementationOnce(() => { secondStarted.resolve(); return secondFinished.promise; });
    const firstRequest = write(second, input, "blockers");
    let secondRequest: Promise<Response> | undefined;
    const select = { where: { workspaceId, operationDigest: createHash("sha256").update(input.operationKey).digest("hex") } };
    try {
      await firstStarted.promise;
      const abandoned = await db.meetingMemoryWriteReceipt.findFirstOrThrow(select);
      await db.meetingMemoryWriteReceipt.update({ where: { id: abandoned.id }, data: { evolutionLeaseUntil: new Date(0) } });
      secondRequest = write(second, input, "blockers");
      await secondStarted.promise;
      const claimed = await db.meetingMemoryWriteReceipt.findFirstOrThrow(select);
      expect(claimed.evolutionAttemptId).not.toBe(abandoned.evolutionAttemptId);
      firstFinished.reject(new Error("Synthetic late failure"));
      expect((await (await firstRequest).json()).data.evolution).toBe("pending");
      expect((await db.meetingMemoryWriteReceipt.findFirstOrThrow(select)).evolutionAttemptId).toBe(claimed.evolutionAttemptId);
      secondFinished.resolve([]);
      expect((await (await secondRequest).json()).data.evolution).toBe("complete");
      expect(await db.deltaEvent.count({ where: { objectId: abandoned.recordId } })).toBe(1);
      expect(await db.auditLog.count({ where: { targetId: abandoned.recordId, actionType: "BLOCKER_CREATED" } })).toBe(1);
    } finally {
      firstFinished.reject(new Error("Synthetic cleanup"));
      secondFinished.resolve([]);
      await Promise.allSettled([firstRequest, secondRequest]);
    }
  });
});
