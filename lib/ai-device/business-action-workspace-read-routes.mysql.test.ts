import { vi } from "vitest";

// Call counters around the real session functions and the real read services.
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
