import { WorkspaceRole } from "@prisma/client";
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
