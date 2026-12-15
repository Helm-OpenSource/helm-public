import { randomUUID } from "node:crypto";
import { type Prisma, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ai-device/business-action-caller", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-device/business-action-caller")>();
  return { ...actual, resolveBusinessActionCaller: vi.fn(actual.resolveBusinessActionCaller) };
});
vi.mock("@/lib/ai-device/device-clock", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ai-device/device-clock")>();
  return { ...actual, aiDeviceNow: vi.fn(actual.aiDeviceNow) };
});

// Call counters around the real session functions and the real read services.
vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return { ...actual, writeAuditLog: vi.fn(actual.writeAuditLog) };
});
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, requireCurrentUser: vi.fn(actual.requireCurrentUser), getCurrentWorkspace: vi.fn(actual.getCurrentWorkspace) };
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
    readProblemSpaceEdgeBrief: vi.fn(actual.readProblemSpaceEdgeBrief),
    listReflectionJobsForWorkspace: vi.fn(actual.listReflectionJobsForWorkspace),
  };
});

import { GET as blockersRoute } from "@/app/api/blockers/route";
import { GET as commitmentsRoute } from "@/app/api/commitments/route";
import { GET as cacheHealthRoute } from "@/app/api/helm-v2/runtime/cache-health/route";
import { GET as consolidationJobsRoute } from "@/app/api/helm-v2/runtime/consolidation/jobs/route";
import { GET as playerCoachQueueRoute } from "@/app/api/helm-v2/runtime/player-coach/queue/route";
import { GET as problemSpaceBriefRoute } from "@/app/api/helm-v2/runtime/problem-spaces/[id]/brief/route";
import { GET as problemSpacesRoute } from "@/app/api/helm-v2/runtime/problem-spaces/route";
import { GET as reflectionJobsRoute } from "@/app/api/helm-v2/runtime/reflection/jobs/route";
import { GET as sessionTraceRoute } from "@/app/api/helm-v2/runtime/session-trace/route";
import { GET as readPromotion, POST as runPromotion } from "@/app/api/helm-v2/runtime/memory/promote/route";
import { resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { aiDeviceNow } from "@/lib/ai-device/device-clock";
import { writeAuditLog } from "@/lib/audit";
import { getCurrentWorkspace, requireCurrentUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import {
  getPlayerCoachQueue,
  getRuntimeCacheHealth,
  listConsolidationJobsForWorkspace,
  listProblemSpacesForWorkspace,
  listReflectionJobsForWorkspace,
  readProblemSpaceEdgeBrief,
} from "@/lib/helm-v2/runtime-upgrade";
import { getBlockers } from "@/lib/memory/blocker.service";
import { getCommitments } from "@/lib/memory/commitment.service";
import { describeOperatorReadRoutes } from "./business-action-read-routes.mysql-test-harness";
import {
  addBusinessMember, businessRequest, claimBusinessAccessToken, createBusinessWorkspace,
  databaseNow, enableBusinessActionChannel, type FixtureMember,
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

const briefKey = "helm-v2/runtime/problem-spaces/[id]/brief:GET";
const briefCapability = "platform.runtime-problem-space.brief";
const readElsewhere = "fixture.other.read";

(databaseUrl ? describe.sequential : describe.skip)("read-only problem-space brief against MySQL", () => {
  let member: FixtureMember;
  let workspaceId: string;
  let own: string;
  let empty: string;
  let foreign: string;
  let stored: string;
  let approved: Awaited<ReturnType<typeof claimBusinessAccessToken>>;
  let wrongScope: Awaited<ReturnType<typeof claimBusinessAccessToken>>;
  const createdAt = new Date("2026-01-01T00:00:00.000Z");
  const updatedAt = new Date("2026-01-03T00:00:00.000Z");
  const privateText = "Synthetic source passage, contact name and assignment note";
  const access = (id: string, audience: string | null, token: string | null) => {
    const url = new URL(`https://site.example.test/api/helm-v2/runtime/problem-spaces/${id}/brief`);
    if (audience !== null) url.searchParams.set("audience", audience);
    return problemSpaceBriefRoute(businessRequest(url.href, token), { params: Promise.resolve({ id }) });
  };
  const terminal = (id = own, audience: string | null = null, token = approved.accessToken) => access(id, audience, token);
  const audits = () => db.auditLog.findMany({
    where: { targetId: approved.connectionId, actionType: "BUSINESS_ACTION_READ_SUCCEEDED" },
    select: { workspaceId: true, userId: true, targetId: true, payload: true },
  });
  async function browser(id: string, audience: string | null = null) {
    const record = await db.membership.findUniqueOrThrow({ where: { id: member.membershipId },
      include: { user: { include: { memberships: { include: { workspace: true } } } }, workspace: true } });
    vi.mocked(requireCurrentUser).mockResolvedValue(record.user);
    vi.mocked(getCurrentWorkspace).mockResolvedValue(record.workspace);
    try { return await access(id, audience, null); }
    finally {
      vi.mocked(requireCurrentUser).mockReset();
      vi.mocked(getCurrentWorkspace).mockReset();
    }
  }

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel([briefKey]);
    const now = await databaseNow();
    const suffix = `${process.pid.toString(36)}-${now.getTime().toString(36)}`;
    workspaceId = await createBusinessWorkspace(`brief-home-${suffix}`, [briefCapability, readElsewhere]);
    const elsewhere = await createBusinessWorkspace(`brief-other-${suffix}`, [briefCapability]);
    member = await addBusinessMember(workspaceId, `brief-member-${suffix}@example.test`, WorkspaceRole.OPERATOR, now);
    const admin = await addBusinessMember(workspaceId, `brief-admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    approved = await claimBusinessAccessToken(member, admin, [briefCapability], now);
    wrongScope = await claimBusinessAccessToken(member, admin, [readElsewhere], now);
    const session = (ws: string, key: string) => db.runtimeSession.create({ data: {
      workspaceId: ws, sessionKey: `${key}-${suffix}`, label: "fixture", currentStage: "fixture", boundaryNote: "fixture",
    } });
    const homeSession = await session(workspaceId, "home");
    const otherHomeSession = await session(workspaceId, "other-home");
    const otherSession = await session(elsewhere, "other");
    const problem = (ws: string, runtimeSessionId: string, key: string) => db.problemSpace.create({ data: {
      workspaceId: ws, runtimeSessionId, problemKey: `${key}-${suffix}`, title: "Fixture", summary: "Fixture",
      nextStep: "Fixture", status: "WAITING_ON_SIGNAL",
    } });
    const owned = await problem(workspaceId, homeSession.id, "owned");
    own = owned.id;
    empty = (await problem(workspaceId, homeSession.id, "empty")).id;
    foreign = (await problem(elsewhere, otherSession.id, "foreign")).id;
    const brief = (args: { ws: string; runtimeSessionId: string; problemSpaceId: string; key: string;
      updatedAt: Date; audience: "IC" | "PLAYER_COACH" }) => db.edgeBrief.create({ data: {
      workspaceId: args.ws, runtimeSessionId: args.runtimeSessionId, problemSpaceId: args.problemSpaceId,
      briefKey: `${args.key}-${suffix}`, title: privateText, summary: privateText, markdown: privateText,
      audience: args.audience, createdAt, updatedAt: args.updatedAt,
    } });
    stored = (await brief({ ws: workspaceId, runtimeSessionId: homeSession.id, problemSpaceId: own,
      key: "stored", updatedAt, audience: "PLAYER_COACH" })).id;
    await brief({ ws: workspaceId, runtimeSessionId: homeSession.id, problemSpaceId: own,
      key: "prior", updatedAt: createdAt, audience: "PLAYER_COACH" });
    // These rows have a valid FK but do not belong to the visible problem's workspace and session together.
    await brief({ ws: elsewhere, runtimeSessionId: otherSession.id, problemSpaceId: empty,
      key: "wrong-workspace", updatedAt: now, audience: "PLAYER_COACH" });
    await brief({ ws: workspaceId, runtimeSessionId: otherHomeSession.id, problemSpaceId: own,
      key: "wrong-session", updatedAt: now, audience: "IC" });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  it("keeps the stored browser brief and returns an audited, metadata-only terminal projection without reordering the queue", async () => {
    const rowsBefore = await db.edgeBrief.findMany({ where: { workspaceId }, orderBy: { id: "asc" } });
    const queueBefore = await getPlayerCoachQueue(workspaceId);
    expect(queueBefore.map(({ id }) => id)[0]).toBe(stored);
    const page = await browser(own);
    expect([page.status, await page.json()]).toEqual([200, { success: true,
      data: JSON.parse(JSON.stringify(rowsBefore.find(({ id }) => id === stored))) }]);
    expect(await audits()).toEqual([]);
    const result = await terminal();
    expect([result.status, result.headers.get("cache-control"), await result.json()]).toEqual([200, "no-store", {
      success: true, data: { state: "available", projection: "metadata_only", audience: "PLAYER_COACH",
        problemStatus: "WAITING_ON_SIGNAL", createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString(),
        webPath: `/runtime/problem-spaces/${own}/brief?audience=PLAYER_COACH` },
    }]);
    expect(await getPlayerCoachQueue(workspaceId)).toEqual(queueBefore);
    expect(await db.edgeBrief.findMany({ where: { workspaceId }, orderBy: { id: "asc" } })).toEqual(rowsBefore);
    expect((await audits()).map(({ payload, ...identity }) => ({ ...identity, payload: JSON.parse(payload ?? "null") }))).toEqual([{
      workspaceId, userId: member.actor.userId, targetId: approved.connectionId,
      payload: { route: briefKey, capability: briefCapability },
    }]);
  });

  it("identifies an ungenerated audience and never takes a row from a different workspace or runtime session", async () => {
    const before = await db.edgeBrief.count();
    const website = await browser(empty);
    expect(website.status).toBe(200);
    expect(await website.json()).toEqual({ success: true, data: null, message: "这份问题空间简报尚未生成。" });
    for (const [id, audience] of [[empty, "PLAYER_COACH"], [own, "IC"], [own, "DRI"]] as const) {
      const response = await terminal(id, audience);
      expect([response.status, await response.json()]).toEqual([200, { success: true,
        data: { state: "not_generated", audience, problemStatus: "WAITING_ON_SIGNAL" } }]);
    }
    expect(await db.edgeBrief.count()).toBe(before);
  });

  it("distinguishes refused callers, disabled routes and missing problems from an ungenerated brief", async () => {
    const successBefore = await audits();
    vi.mocked(readProblemSpaceEdgeBrief).mockClear();
    const refused = await terminal(own, null, wrongScope.accessToken);
    expect([refused.status, await refused.json()]).toEqual([403, { error: { code: "route_not_allowed" } }]);
    vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", "");
    try {
      const disabled = await terminal();
      expect([disabled.status, await disabled.text()]).toEqual([404, ""]);
    } finally { vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", briefKey); }
    const invalid = await terminal(own, "UNKNOWN");
    expect(invalid.status).toBe(400);
    expect(readProblemSpaceEdgeBrief).not.toHaveBeenCalled();
    for (const id of [foreign, "missing-brief-fixture"]) {
      const response = await terminal(id);
      expect([response.status, await response.json()]).toEqual([404, { error: { code: "problem_space_not_found" } }]);
      expect((await browser(id)).status).toBe(404);
    }
    expect(await audits()).toEqual(successBefore);
  });

  it("withholds metadata on read and audit failures", async () => {
    const successBefore = await audits();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const rejected = Object.assign(new Error(privateText), { code: "P2024" });
      vi.mocked(readProblemSpaceEdgeBrief).mockRejectedValueOnce(rejected);
      const readFailure = await terminal();
      expect([readFailure.status, await readFailure.json()]).toEqual([503, { error: { code: "temporarily_unavailable" } }]);
      vi.mocked(writeAuditLog).mockRejectedValueOnce(rejected);
      const auditFailure = await terminal();
      expect([auditFailure.status, await auditFailure.json()]).toEqual([503, { error: { code: "temporarily_unavailable" } }]);
      expect(await audits()).toEqual(successBefore);
      expect(warn.mock.calls.flat().join(" ")).not.toContain(privateText);
    } finally { warn.mockRestore(); }
  });
});

const promotionPath = "https://site.example.test/api/helm-v2/runtime/memory/promote";
const promotionRoutes = ["helm-v2/runtime/memory/promote:POST", "helm-v2/runtime/memory/promote:GET"];
const promotionScopes = ["platform.runtime-memory.promote-meeting", "platform.runtime-memory.promotion-result"];

(databaseUrl ? describe.sequential : describe.skip)("meeting runtime memory promotion against MySQL", () => {
  let workspaceId: string;
  let member: Awaited<ReturnType<typeof addBusinessMember>>;
  let token: string;
  let readOnlyToken: string;
  let otherToken: string;
  let foreignMeeting: string;
  const prefix = randomUUID();
  const meeting = (workspace = workspaceId, id?: string) => db.meeting.create({ data: { id, workspaceId: workspace, title: "Synthetic meeting",
    startsAt: new Date(), endsAt: new Date() } });
  const session = (meetingId: string, timestamp: Date, id?: string) => db.runtimeSession.create({ data: { id, workspaceId, meetingId,
    sessionKey: randomUUID(), label: "Fixture", currentStage: "test", boundaryNote: "fixture", createdAt: timestamp } });
  const candidate = (runtimeSessionId: string, suffix: string, data: Partial<Prisma.MemoryCandidateUncheckedCreateInput> = {}) =>
    db.memoryCandidate.create({ data: { workspaceId, runtimeSessionId, id: `${prefix}-${suffix}`, candidateKey: `${prefix}-${suffix}`,
      summary: "private fixture summary", sourceVerification: "private verification", sourceStatus: "fixture",
      reviewerNote: "private fixture review", ...data } });
  const post = (meetingId: string, operationKey: string, access = token) => runPromotion(new Request(promotionPath, {
    method: "POST", headers: { authorization: `Bearer ${access}`, "Content-Type": "application/json" },
    body: JSON.stringify({ meetingId, operationKey }),
  }));
  const get = (meetingId: string, operationKey: string, access = token, cursor?: string) => {
    const query = new URLSearchParams({ meetingId, operationKey });
    if (cursor) query.set("cursor", cursor);
    return readPromotion(businessRequest(`${promotionPath}?${query}`, access));
  };
  const parse = async (response: Response) => {
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toMatch(/private fixture|sourceVerification|rationale|reviewerNote/);
    return JSON.parse(text).data;
  };

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel(promotionRoutes);
    const now = await databaseNow();
    workspaceId = await createBusinessWorkspace(`runtime-promotion-${prefix}`, promotionScopes);
    const outside = await createBusinessWorkspace(`runtime-promotion-outside-${prefix}`, promotionScopes);
    foreignMeeting = (await meeting(outside)).id;
    member = await addBusinessMember(workspaceId, `runtime-promotion-reviewer-${prefix}@example.test`, WorkspaceRole.REVIEWER, now);
    const approver = await addBusinessMember(workspaceId, `runtime-promotion-admin-${prefix}@example.test`, WorkspaceRole.ADMIN, now);
    const other = await addBusinessMember(workspaceId, `runtime-promotion-other-${prefix}@example.test`, WorkspaceRole.OPERATOR, now);
    ({ accessToken: token } = await claimBusinessAccessToken(member, approver, promotionScopes, now));
    ({ accessToken: readOnlyToken } = await claimBusinessAccessToken(member, approver, [promotionScopes[1]], now));
    ({ accessToken: otherToken } = await claimBusinessAccessToken(other, approver, promotionScopes, now));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  it("resumes exact objects and repairs the original UTC snapshot after separate item and metric failures", async () => {
    const selected = await meeting();
    const sameWorkspaceOther = await meeting();
    const now = await databaseNow();
    const captured = new Date(now.getTime() - 86_400_000);
    captured.setUTCHours(23, 59, 59, 0);
    const date = new Date(captured);
    date.setUTCHours(0, 0, 0, 0);
    const original = await session(selected.id, captured);
    const applied = await candidate(original.id, "01", { status: "PROMOTED" });
    const changed = await candidate(original.id, "02", { status: "REJECTED" });
    const refused = await candidate(original.id, "03", { meetingId: sameWorkspaceOther.id });
    const rest = await candidate(original.id, "04", { status: "REJECTED" });
    const key = randomUUID();
    expect((await post(selected.id, key, readOnlyToken)).status).toBe(403);
    expect((await post(foreignMeeting, key)).status).toBe(404);
    expect((await get(selected.id, key)).status).toBe(404);

    const audit = vi.mocked(writeAuditLog);
    const originalAudit = audit.getMockImplementation()!;
    const clock = vi.mocked(aiDeviceNow);
    const realClock = clock.getMockImplementation()!;
    clock.mockImplementationOnce(realClock).mockResolvedValueOnce(captured);
    audit.mockImplementation(async (data, options) => {
      if (data.actionType === "MEETING_MEMORY_PROMOTION_RECORDED" && (data.payload as { candidateId?: string } | undefined)?.candidateId === changed.id) throw new Error("Fixture interruption");
      return originalAudit(data, options);
    });
    try {
      expect(await parse(await post(selected.id, key))).toMatchObject({ operationKey: key, runtimeSessionId: original.id,
        metricDate: date.toISOString(), metricsState: "PENDING", totalCandidates: 4, pending: 3, createdPromotions: 1,
        items: [{ candidateId: applied.id, state: "RECORDED", disposition: "PROMOTED" }, { state: "PENDING" },
          { state: "PENDING" }, { state: "PENDING" }] });
    } finally {
      audit.mockImplementation(originalAudit);
      clock.mockImplementation(realClock);
    }
    expect(await db.memoryPromotion.count({ where: { workspaceId, runtimeSessionId: original.id } })).toBe(1);
    expect((await get(selected.id, key, otherToken)).status).toBe(404);
    expect((await post(sameWorkspaceOther.id, key)).status).toBe(409);
    await db.memoryCandidate.update({ where: { id: changed.id }, data: { status: "PROMOTED" } });
    const newer = await session(selected.id, now);
    await candidate(newer.id, "newer", { status: "PROMOTED" });

    audit.mockImplementation(async (data, options) => {
      if (data.actionType === "MEETING_MEMORY_PROMOTION_METRICS_FINALIZED") throw new Error("Fixture metric interruption");
      return originalAudit(data, options);
    });
    try {
      expect(await parse(await post(selected.id, key))).toMatchObject({ runtimeSessionId: original.id,
        metricDate: date.toISOString(), metricsState: "PENDING", pending: 0, createdPromotions: 2,
        items: [{ candidateId: applied.id, state: "RECORDED" }, { candidateId: changed.id, state: "CANDIDATE_CHANGED", promotionId: null },
          { candidateId: refused.id, state: "SCOPE_CONFLICT", promotionId: null }, { candidateId: rest.id, state: "RECORDED", disposition: "REJECTED" }] });
    } finally {
      audit.mockImplementation(originalAudit);
    }
    expect(await db.coordinationMetricsDaily.count({ where: { workspaceId } })).toBe(0);
    expect(await parse(await get(selected.id, key))).toMatchObject({ pending: 0, metricsState: "PENDING" });
    expect(await db.coordinationMetricsDaily.count({ where: { workspaceId } })).toBe(0);
    expect(await parse(await post(selected.id, key))).toMatchObject({ metricDate: date.toISOString(), metricsState: "RECORDED" });
    expect(await db.coordinationMetricsDaily.findMany({ where: { workspaceId }, select: { metricDate: true, activeSessions: true } }))
      .toEqual([{ metricDate: date, activeSessions: 1 }]);
    expect(await db.memoryPromotion.findMany({ where: { workspaceId }, select: { memoryCandidateId: true } }))
      .toEqual(expect.arrayContaining([{ memoryCandidateId: applied.id }, { memoryCandidateId: rest.id }]));
    expect(await db.memoryPromotion.count({ where: { workspaceId } })).toBe(2);
    expect(await db.runtimeEvent.count({ where: { workspaceId, eventType: "memory-promotion.approved" } })).toBe(1);
    expect(await db.auditLog.count({ where: { workspaceId, actionType: "MEETING_MEMORY_PROMOTION_METRICS_FINALIZED" } })).toBe(1);
    audit.mockImplementation(async (data, options) => {
      if (data.actionType === "BUSINESS_ACTION_READ_SUCCEEDED") throw new Error("Fixture read-audit interruption");
      return originalAudit(data, options);
    });
    try {
      const reply = await get(selected.id, key);
      expect([reply.status, await reply.json()]).toEqual([503, { error: { code: "temporarily_unavailable" } }]);
    } finally {
      audit.mockImplementation(originalAudit);
    }
    expect(await db.auditLog.count({ where: { workspaceId, actionType: "BUSINESS_ACTION_READ_SUCCEEDED" } })).toBe(1);
  });

  it("paginates fixed candidates, retains a newer daily snapshot, and rejects both reads and writes after role loss", async () => {
    const selected = await meeting(workspaceId, "meeting-import-a");
    const noSession = await meeting();
    const key = randomUUID();
    expect((await post(noSession.id, key)).status).toBe(404);
    const now = await databaseNow();
    const snapshotDate = new Date(now);
    snapshotDate.setUTCHours(0, 0, 0, 0);
    await db.coordinationMetricsDaily.create({ data: { workspaceId, metricDate: snapshotDate, activeSessions: 111,
      updatedAt: new Date(now.getTime() + 600_000) } });
    const runtime = await session(selected.id, now, "Runtime_import_a");
    const candidateIds = [...Array.from({ length: 19 }, (_, index) => `a-import-${String(index).padStart(2, "0")}`), "B_import_19", "c-import-20"];
    for (const id of candidateIds.toReversed()) await candidate(runtime.id, id, { id });
    const first = await parse(await post(selected.id, key));
    expect(first).toMatchObject({ meetingId: selected.id, runtimeSessionId: runtime.id, pending: 1, totalCandidates: 21,
      metricsState: "PENDING", nextCursor: "B_import_19" });
    expect(first.items.map((item: { candidateId: string }) => item.candidateId)).toEqual(candidateIds.slice(0, 20));
    const second = await parse(await get(selected.id, key, token, first.nextCursor));
    expect(second).toMatchObject({ nextCursor: null, items: [{ candidateId: "c-import-20", state: "PENDING" }] });
    expect(await parse(await post(selected.id, key))).toMatchObject({ pending: 0, metricsState: "NEWER_SNAPSHOT_KEPT", createdPromotions: 21 });
    expect((await db.coordinationMetricsDaily.findUniqueOrThrow({ where: { workspaceId_metricDate: { workspaceId, metricDate: snapshotDate } } })).activeSessions).toBe(111);
    await db.membership.update({ where: { id: member.membershipId }, data: { role: "MEMBER" } });
    expect((await get(selected.id, key)).status).toBe(403);
    expect((await post(selected.id, key)).status).toBe(403);
    expect(await db.auditLog.count({ where: { workspaceId, actionType: "BUSINESS_ACTION_CALL_REFUSED" } })).toBe(3);
    await db.membership.update({ where: { id: member.membershipId }, data: { role: "REVIEWER" } });
  });

  it("keeps the original outcome open when the role is lost after a durable item", async () => {
    const selected = await meeting();
    const runtime = await session(selected.id, await databaseNow());
    await candidate(runtime.id, "loss-01", { status: "PROMOTED" });
    await candidate(runtime.id, "loss-02", { status: "PROMOTED" });
    const key = randomUUID();
    const resolver = vi.mocked(resolveBusinessActionCaller);
    const realResolver = resolver.getMockImplementation()!;
    let calls = 0;
    resolver.mockImplementation(async (request, route, options) => {
      if (++calls === 3) await db.membership.update({ where: { id: member.membershipId }, data: { role: "MEMBER" } });
      return realResolver(request, route, options);
    });
    try {
      const lost = await post(selected.id, key);
      expect([lost.status, await lost.json()]).toEqual([503, { error: { code: "temporarily_unavailable" } }]);
      expect(await db.memoryPromotion.count({ where: { workspaceId, runtimeSessionId: runtime.id } })).toBe(1);
      expect((await get(selected.id, key)).status).toBe(403);
    } finally {
      resolver.mockImplementation(realResolver);
      await db.membership.update({ where: { id: member.membershipId }, data: { role: "REVIEWER" } });
    }
    expect(await parse(await get(selected.id, key))).toMatchObject({ pending: 1, totalCandidates: 2, metricsState: "PENDING" });
    expect(await parse(await post(selected.id, key))).toMatchObject({ pending: 0, totalCandidates: 2, createdPromotions: 2 });
    expect(await db.memoryPromotion.count({ where: { workspaceId, runtimeSessionId: runtime.id } })).toBe(2);
  });
});

(databaseUrl ? describe.sequential : describe.skip)("meeting session trace against MySQL", () => {
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  it("reads only the permitted meeting's current trace, across pages and scope changes", async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw Error("Use the isolated fixture database.");
    const route = "helm-v2/runtime/session-trace:GET";
    const capability = "platform.runtime-session.trace";
    enableBusinessActionChannel([route]);
    const now = await databaseNow();
    const stamp = now.toISOString();
    const suffix = randomUUID();
    const workspaceId = await createBusinessWorkspace(`trace-${suffix}`, [capability]);
    const foreign = await createBusinessWorkspace(`trace-other-${suffix}`, []);
    const reviewer = await addBusinessMember(workspaceId, `trace-reviewer-${suffix}@example.test`, WorkspaceRole.REVIEWER, now);
    const admin = await addBusinessMember(workspaceId, `trace-admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    const { accessToken, connectionId } = await claimBusinessAccessToken(reviewer, admin, [capability], now);
    const createMeeting = async (workspaceId: string) => db.meeting.create({
      data: { workspaceId, title: "Fixture meeting", startsAt: now, endsAt: now },
    });
    const meeting = await createMeeting(workspaceId);
    const other = await createMeeting(workspaceId);
    const foreignMeeting = await createMeeting(foreign);
    const createSession = (scope: string, meetingId: string | null) => db.runtimeSession.create({ data: {
      workspaceId: scope, meetingId, sessionKey: randomUUID(), label: "Private label", boundaryNote: "Fixture",
      currentStage: "review_confirmed", status: "AWAITING_REVIEW",
      replayableEventLog: JSON.stringify([
        { stage: "meeting_ingest", at: stamp, objective: "Sensitive fixture" },
        { stage: "review_confirmed", at: stamp, reviewState: "draft", payload: "Sensitive fixture" },
      ]),
    } });
    const session = await createSession(workspaceId, meeting.id);
    const foreignSession = await createSession(foreign, foreignMeeting.id);
    const unbound = await createSession(workspaceId, null);
    const request = (options: { meetingId?: string; sessionId?: string; cursor?: string } = {}, token: string | null = accessToken) => {
      const params = new URLSearchParams({ meetingId: meeting.id, sessionId: session.id, pageSize: "1", ...options });
      return sessionTraceRoute(businessRequest(`https://site.example.test/api/helm-v2/runtime/session-trace?${params}`, token));
    };
    const unanswered = await request({}, null);
    expect([unanswered.status, await unanswered.text()]).toEqual([404, ""]);
    for (const options of [
      { meetingId: other.id }, { meetingId: foreignMeeting.id, sessionId: foreignSession.id }, { sessionId: unbound.id },
    ]) {
      const missing = await request(options);
      expect([missing.status, await missing.json()]).toEqual([404, { error: { code: "trace_not_found" } }]);
    }

    const first = await request();
    expect(first.status).toBe(200);
    const firstPage = await first.json();
    expect(firstPage).toEqual({ success: true, data: {
      events: [{ eventType: "meeting_ingest", at: stamp }], sessionStatus: "AWAITING_REVIEW", eventCount: 2,
      nextCursor: expect.stringMatching(/^[a-f0-9]{64}\.1$/),
    } });
    const cursor = firstPage.data.nextCursor;
    expect(await (await request({ cursor })).json()).toEqual({ success: true, data: {
      events: [{ eventType: "review_recorded", at: stamp }], sessionStatus: "AWAITING_REVIEW", eventCount: 2, nextCursor: null,
    } });
    const reads = await db.auditLog.findMany({
      where: { targetId: connectionId, actionType: "BUSINESS_ACTION_READ_SUCCEEDED" }, select: { payload: true },
    });
    expect(reads.map(({ payload }) => JSON.parse(payload!))).toEqual(Array.from({ length: 2 }, () => ({ route, capability })));
    expect(await db.runtimeSession.findUniqueOrThrow({ where: { id: session.id } })).toEqual(session);

    await db.runtimeSession.update({ where: { id: session.id }, data: { status: "BLOCKED" } });
    const changed = await request({ cursor });
    expect([changed.status, await changed.json()]).toEqual([409, { error: { code: "trace_cursor_changed" } }]);
    await db.runtimeSession.update({ where: { id: session.id }, data: { replayableEventLog: "x".repeat(65_537) } });
    const oversized = await request();
    expect([oversized.status, await oversized.json()]).toEqual([503, { error: { code: "trace_unavailable" } }]);

    await db.membership.update({ where: { id: reviewer.membershipId }, data: { role: WorkspaceRole.MEMBER } });
    expect((await request()).status).toBe(403);
    vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", "");
    const disabled = await request();
    expect([disabled.status, await disabled.text()]).toEqual([404, ""]);
  });
});
