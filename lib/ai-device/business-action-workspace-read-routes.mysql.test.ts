import { ConsolidationJobStatus, WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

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
    listReflectionJobsForWorkspace: vi.fn(actual.listReflectionJobsForWorkspace),
    listTerminalRuntimeJobsForWorkspace: vi.fn(actual.listTerminalRuntimeJobsForWorkspace),
  };
});

import { GET as blockersRoute } from "@/app/api/blockers/route";
import { GET as commitmentsRoute } from "@/app/api/commitments/route";
import { GET as cacheHealthRoute } from "@/app/api/helm-v2/runtime/cache-health/route";
import { GET as consolidationJobsRoute } from "@/app/api/helm-v2/runtime/consolidation/jobs/route";
import { GET as playerCoachQueueRoute } from "@/app/api/helm-v2/runtime/player-coach/queue/route";
import { GET as problemSpacesRoute } from "@/app/api/helm-v2/runtime/problem-spaces/route";
import { GET as reflectionJobsRoute } from "@/app/api/helm-v2/runtime/reflection/jobs/route";
import { writeAuditLog } from "@/lib/audit";
import { getCurrentWorkspace, requireCurrentUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import {
  getPlayerCoachQueue,
  getRuntimeCacheHealth,
  listConsolidationJobsForWorkspace,
  listProblemSpacesForWorkspace,
  listReflectionJobsForWorkspace,
  listTerminalRuntimeJobsForWorkspace,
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
const runtimeJobRoutes = [
  { kind: "consolidation", key: "helm-v2/runtime/consolidation/jobs:GET", capability: "platform.runtime-consolidation-job.list",
    path: "/api/helm-v2/runtime/consolidation/jobs", get: consolidationJobsRoute, reached: vi.mocked(listConsolidationJobsForWorkspace),
    types: ["fixture_consolidation", "fixture_rollup"] },
  { kind: "reflection", key: "helm-v2/runtime/reflection/jobs:GET", capability: "platform.runtime-reflection-job.list",
    path: "/api/helm-v2/runtime/reflection/jobs", get: reflectionJobsRoute, reached: vi.mocked(listReflectionJobsForWorkspace),
    types: ["meeting_reflection", "retro_reflection", "execution_reflection", "nightly_workspace_reflection"] },
] as const;
const runtimeJobMarkers = new Map<string, {
  rows: Array<{ jobRef: string; status: ConsolidationJobStatus; createdAt: string; pausedAt: string | null; completedAt: string | null }>;
  meetingId: string;
}>();

const jobReads = runtimeJobRoutes.map(({ kind, key, capability, path, get, reached, types }) => ({
  key, capability, get, reached, path: () => path, terminalReached: vi.mocked(listTerminalRuntimeJobsForWorkspace),
  shows: (marker: "alpha" | "beta") => runtimeJobMarkers.get(`${kind}-${marker}`)!.rows[0]!.jobRef,
  withheld: (marker: "alpha" | "beta") => [`Input ${marker}`, `Output ${marker}`, `Review ${marker}`, `Label ${marker}`,
    `/meetings/${runtimeJobMarkers.get(`${kind}-${marker}`)!.meetingId}`],
  terminal(website: unknown) {
    const expected = runtimeJobMarkers.get(`${kind}-alpha`)!;
    const { data } = website as { data: Array<{ id: string; meetingId: string; href: string; jobType: string }> };
    expect(data.map((row) => row.id)).toEqual(expected.rows.map((row) => row.jobRef));
    expect(new Set(data.map((row) => row.jobType))).toEqual(new Set(types));
    expect(data.every((row) => row.meetingId === expected.meetingId && row.href === `/meetings/${expected.meetingId}`)).toBe(true);
    return { success: true, data: expected.rows };
  },
}));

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
    const meeting = await db.meeting.create({ data: {
      workspaceId, title: `Synthetic meeting ${marker}`, startsAt: new Date("2026-01-01T00:00:00Z"), endsAt: new Date("2026-01-01T01:00:00Z"),
    } });
    const session = await db.runtimeSession.create({ data: {
      workspaceId, sessionKey: `session-${marker}-${suffix}`, label: `Label ${marker}`, currentStage: "fixture", boundaryNote: "fixture",
      meetingId: meeting.id,
    } });
    await db.problemSpace.create({ data: {
      workspaceId, runtimeSessionId: session.id, problemKey: `problem-${marker}-${suffix}`, title: `Problem ${marker}`, summary: "fixture", nextStep: "fixture",
    } });
    await db.edgeBrief.create({ data: {
      workspaceId, runtimeSessionId: session.id, briefKey: `brief-${marker}-${suffix}`, audience: "PLAYER_COACH",
      title: `Brief ${marker}`, summary: "fixture", markdown: "fixture",
    } });
    const statuses = Object.values(ConsolidationJobStatus);
    for (const { kind, types } of runtimeJobRoutes) {
      const rows = [];
      for (let index = 13; index >= 0; index--) {
        const status = statuses[index % statuses.length]!;
        const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, index, 123));
        const pausedAt = status === "PAUSED" ? new Date(createdAt.getTime() + 1000) : null;
        const completedAt = status === "COMPLETED" ? new Date(createdAt.getTime() + 2000) : null;
        const { id } = await db.consolidationJob.create({ data: {
          workspaceId, runtimeSessionId: session.id, jobKey: `${kind}-${marker}-${suffix}-${index}`, jobType: types[index % types.length]!,
          status, createdAt, pausedAt, completedAt, inputSummary: `Input ${marker}`, outputSummary: `Output ${marker}`, reviewPosture: `Review ${marker}`,
        } });
        rows.push({ jobRef: id, status, createdAt: createdAt.toISOString(), pausedAt: pausedAt?.toISOString() ?? null, completedAt: completedAt?.toISOString() ?? null });
      }
      runtimeJobMarkers.set(`${kind}-${marker}`, { rows: rows.slice(0, 12), meetingId: meeting.id });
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
    { key: "helm-v2/runtime/player-coach/queue:GET", capability: "platform.runtime-player-coach.queue",
      path: () => "/api/helm-v2/runtime/player-coach/queue", get: (request) => playerCoachQueueRoute(request),
      reached: vi.mocked(getPlayerCoachQueue) },
    { key: "helm-v2/runtime/problem-spaces:GET", capability: "platform.runtime-problem-space.list",
      path: () => "/api/helm-v2/runtime/problem-spaces", get: (request) => problemSpacesRoute(request),
      reached: vi.mocked(listProblemSpacesForWorkspace) },
    ...jobReads,
  ],
});

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const cacheHealthKey = "helm-v2/runtime/cache-health:GET";
const cacheHealthCapability = "platform.runtime-cache.health";
const cacheHealthUrl = "https://site.example.test/api/helm-v2/runtime/cache-health";

(databaseUrl ? describe.sequential : describe.skip)("audited terminal runtime job lists against MySQL", () => {
  let workspaceId: string;
  let userId: string;
  let accessToken: string;
  let connectionId: string;
  const routes = runtimeJobRoutes.map((route) => ({
    ...route, read: () => route.get(businessRequest(`https://site.example.test${route.path}`, accessToken)),
  }));
  const auditReads = () => db.auditLog.findMany({
    where: { targetId: connectionId, actionType: "BUSINESS_ACTION_READ_SUCCEEDED" },
    select: { workspaceId: true, userId: true, targetType: true, targetId: true, payload: true },
  });

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel(routes.map((route) => route.key));
    const now = await databaseNow();
    const suffix = `${process.pid.toString(36)}-${now.getTime().toString(36)}`;
    const capabilities = routes.map((route) => route.capability);
    workspaceId = await createBusinessWorkspace(`runtime-job-read-${suffix}`, capabilities);
    const operator = await addBusinessMember(workspaceId, `job-read-member-${suffix}@example.test`, WorkspaceRole.OPERATOR, now);
    const approver = await addBusinessMember(workspaceId, `job-read-approver-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    userId = operator.actor.userId;
    ({ accessToken, connectionId } = await claimBusinessAccessToken(operator, approver, capabilities, now));
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  it.each(routes)("audits an empty $kind result for the identified member", async ({ key, capability, read }) => {
    const before = await auditReads();
    const result = await read();
    expect([result.status, result.headers.get("cache-control"), await result.json()]).toEqual([
      200, "no-store", { success: true, data: [] },
    ]);
    const committed = await auditReads();
    expect(committed).toHaveLength(before.length + 1);
    expect(committed.map(({ payload, ...record }) => ({ ...record, payload: JSON.parse(payload ?? "null") }))).toContainEqual({
      workspaceId, userId, targetType: "MemberAgentConnection", targetId: connectionId, payload: { route: key, capability },
    });
  });

  it.each(routes)("withholds the $kind list on either read or audit failure", async ({ key, kind, types, read }) => {
    const job = await db.consolidationJob.create({ data: {
      workspaceId, jobKey: `${workspaceId}-${kind}`, jobType: types[0]!, inputSummary: "Fixture input", reviewPosture: "Fixture review",
    } });
    const before = await auditReads();
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      vi.mocked(listTerminalRuntimeJobsForWorkspace).mockRejectedValueOnce(Object.assign(new Error("Fixture job read fault"), { code: "P2024" }));
      const beforeAudit = vi.mocked(writeAuditLog).mock.calls.length;
      const failedRead = await read();
      expect([failedRead.status, failedRead.headers.get("cache-control"), await failedRead.json()]).toEqual([
        503, "no-store", { error: { code: "temporarily_unavailable" } },
      ]);
      expect(vi.mocked(writeAuditLog)).toHaveBeenCalledTimes(beforeAudit);

      vi.mocked(writeAuditLog).mockRejectedValueOnce(Object.assign(new Error("Fixture audit fault"), { code: "P2024" }));
      const failedAudit = await read();
      expect([failedAudit.status, failedAudit.headers.get("cache-control"), await failedAudit.json()]).toEqual([
        503, "no-store", { error: { code: "temporarily_unavailable" } },
      ]);
      for (const event of ["read_failed", "read_audit_failed"]) {
        expect(log).toHaveBeenCalledWith("[business-action]", JSON.stringify({ event, route: key, error: "Error:P2024" }));
      }
      expect(await auditReads()).toEqual(before);
      expect(await db.consolidationJob.findUnique({ where: { id: job.id } })).toEqual(job);
    } finally {
      log.mockRestore();
    }
  });
});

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
