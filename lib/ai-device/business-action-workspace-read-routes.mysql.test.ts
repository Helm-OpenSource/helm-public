import { createHash, randomUUID } from "node:crypto";
import { ConsolidationJobStatus, type Prisma, WorkspaceRole } from "@prisma/client";
import { Children, isValidElement, type ComponentProps } from "react";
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
  return { ...actual, writeAuditLog: vi.fn(actual.writeAuditLog), insertAuditLog: vi.fn(actual.insertAuditLog) };
});
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, requireCurrentUser: vi.fn(actual.requireCurrentUser), getCurrentWorkspace: vi.fn(actual.getCurrentWorkspace),
    getCurrentWorkspaceSession: vi.fn(actual.getCurrentWorkspaceSession),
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
    listConsolidationJobsForWorkspace: vi.fn(actual.listConsolidationJobsForWorkspace),
    listProblemSpacesForWorkspace: vi.fn(actual.listProblemSpacesForWorkspace),
    listTerminalProblemSpaces: vi.fn(actual.listTerminalProblemSpaces),
    readProblemSpaceEdgeBrief: vi.fn(actual.readProblemSpaceEdgeBrief),
    listReflectionJobsForWorkspace: vi.fn(actual.listReflectionJobsForWorkspace),
    listTerminalRuntimeJobsForWorkspace: vi.fn(actual.listTerminalRuntimeJobsForWorkspace),
  };
});

vi.mock("@/lib/evolution/pattern-detection.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/evolution/pattern-detection.service")>();
  return { ...actual, refreshEvolutionState: vi.fn(actual.refreshEvolutionState) };
});

vi.mock("@/lib/i18n/request-locale.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/i18n/request-locale.server")>();
  return { ...actual, getRequestUiLocaleCandidate: async () => "zh-CN", getDeploymentProfileDefaultLocaleCandidate: () => undefined };
});

import ProblemSpaceBriefPage from "@/app/(workspace)/runtime/problem-spaces/[id]/brief/page";
import { BriefGenerationControls } from "@/app/(workspace)/runtime/problem-spaces/[id]/brief/generation-controls";
import { POST as createMeetingBlocker } from "@/app/api/meetings/[id]/blockers/route";
import { POST as createMeetingCommitment } from "@/app/api/meetings/[id]/commitments/route";
import { GET as meetingResult } from "@/app/api/meetings/[id]/memory-result/route";
import { refreshEvolutionState } from "@/lib/evolution/pattern-detection.service";
import { createMeetingMemoryFromBrowser, readMeetingMemoryFromBrowser } from "@/lib/memory/meeting-memory-write";
import { GET as blockersRoute } from "@/app/api/blockers/route";
import { GET as commitmentsRoute } from "@/app/api/commitments/route";
import { GET as cacheHealthRoute } from "@/app/api/helm-v2/runtime/cache-health/route";
import { GET as consolidationJobsRoute } from "@/app/api/helm-v2/runtime/consolidation/jobs/route";
import { GET as briefGenerationResult, POST as generateBrief } from "@/app/api/helm-v2/runtime/problem-spaces/[id]/brief/generate/route";
import { GET as problemSpaceBriefRoute } from "@/app/api/helm-v2/runtime/problem-spaces/[id]/brief/route";
import { GET as problemSpacesRoute } from "@/app/api/helm-v2/runtime/problem-spaces/route";
import { GET as reflectionJobsRoute } from "@/app/api/helm-v2/runtime/reflection/jobs/route";
import { GET as sessionTraceRoute } from "@/app/api/helm-v2/runtime/session-trace/route";
import { GET as readPromotion, POST as runPromotion } from "@/app/api/helm-v2/runtime/memory/promote/route";
import { resolveBusinessActionCaller } from "@/lib/ai-device/business-action-caller";
import { aiDeviceNow } from "@/lib/ai-device/device-clock";
import { classifyBusinessActionAccessToken } from "@/lib/ai-device/business-action-device";
import { insertAuditLog, writeAuditLog } from "@/lib/audit";
import { getCurrentWorkspace, getCurrentWorkspaceSession, getCurrentWorkspaceSessionOrNull, requireCurrentUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { PROBLEM_SPACE_BRIEF_REVISION_HEADER } from "@/lib/helm-v2/problem-space-brief-generation";
import {
  assignProblemSpaceDri,
  getPlayerCoachQueue,
  getRuntimeCacheHealth,
  listConsolidationJobsForWorkspace,
  listProblemSpacesForWorkspace,
  listTerminalProblemSpaces,
  listReflectionJobsForWorkspace,
  listTerminalRuntimeJobsForWorkspace,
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

const spacesKey = "helm-v2/runtime/problem-spaces:GET";
const spacesCapability = "platform.runtime-problem-space.list";
const spacesUrl = "https://site.example.test/api/helm-v2/runtime/problem-spaces";

describeOperatorReadRoutes("administrator terminal on the problem-space list", {
  readerRole: WorkspaceRole.ADMIN,
  website: { requireCurrentUser: vi.mocked(requireCurrentUser), getCurrentWorkspace: vi.mocked(getCurrentWorkspace) },
  async seed(workspaceId, marker, suffix) {
    const session = await db.runtimeSession.create({ data: {
      workspaceId, sessionKey: `spaces-session-${marker}-${suffix}`,
      label: "fixture", currentStage: "fixture", boundaryNote: "fixture",
    } });
    const id = `problem-${marker}-${suffix}`;
    await db.problemSpace.create({ data: {
      id, workspaceId, runtimeSessionId: session.id, problemKey: id,
      title: `Private problem ${marker}`, summary: "fixture", nextStep: "fixture",
    } });
  },
  routes: [{
    key: spacesKey, capability: spacesCapability,
    path: () => "/api/helm-v2/runtime/problem-spaces", get: (request) => problemSpacesRoute(request),
    reached: vi.mocked(listProblemSpacesForWorkspace), terminalReached: vi.mocked(listTerminalProblemSpaces),
    withheld: (marker) => [`Private problem ${marker}`],
    terminal: (website) => ({
      success: true, data: {
        problemSpaces: (website as { data: { id: string; status: string; updatedAt: string }[] }).data.map(
          ({ id, status, updatedAt }) => ({ problemRef: id, status, updatedAt })),
        nextCursor: null,
      },
    }),
  }],
});

(databaseUrl ? describe.sequential : describe.skip)("audited terminal problem-space list against MySQL", () => {
  let workspaceId: string;
  let admin: FixtureMember;
  let access: Awaited<ReturnType<typeof claimBusinessAccessToken>>;
  let owner: Awaited<ReturnType<typeof claimBusinessAccessToken>>;
  let operator: Awaited<ReturnType<typeof claimBusinessAccessToken>>;
  let otherWorkspace: Awaited<ReturnType<typeof claimBusinessAccessToken>>;
  let meetingId: string;
  let otherMeetingId: string;
  let currentSessionId: string;
  let suffix: string;
  const privateText = "Synthetic private problem text";
  const updatedAt = new Date("2026-01-01T00:00:00.000Z");

  const get = (query = "", token: string | null = access.accessToken) =>
    problemSpacesRoute(businessRequest(`${spacesUrl}${query}`, token));
  const audit = (connectionId: string, actionType = "BUSINESS_ACTION_READ_SUCCEEDED") =>
    db.auditLog.findMany({
      where: { targetId: connectionId, actionType },
      select: { workspaceId: true, userId: true, payload: true },
    });

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel([spacesKey]);
    const now = await databaseNow();
    suffix = `${process.pid.toString(36)}-${now.getTime().toString(36)}`;
    meetingId = `spaces-meeting-${suffix}`;
    otherMeetingId = `other-meeting-${suffix}`;
    workspaceId = await createBusinessWorkspace(`spaces-home-${suffix}`, [spacesCapability]);
    const elsewhere = await createBusinessWorkspace(`spaces-other-${suffix}`, [spacesCapability]);
    const member = (tag: string, role: WorkspaceRole, ws = workspaceId) =>
      addBusinessMember(ws, `spaces-${tag}-${suffix}@example.test`, role, now);
    admin = await member("admin", WorkspaceRole.ADMIN);
    const approver = await member("approver", WorkspaceRole.ADMIN);
    access = await claimBusinessAccessToken(admin, approver, [spacesCapability], now);
    owner = await claimBusinessAccessToken(await member("owner", WorkspaceRole.OWNER), approver, [spacesCapability], now);
    operator = await claimBusinessAccessToken(await member("operator", WorkspaceRole.OPERATOR), approver, [spacesCapability], now);
    otherWorkspace = await claimBusinessAccessToken(await member("other", WorkspaceRole.ADMIN, elsewhere),
      await member("other-approver", WorkspaceRole.ADMIN, elsewhere), [spacesCapability], now);
    const session = (ws: string, key: string) => db.runtimeSession.create({ data: {
      workspaceId: ws, sessionKey: `${key}-${suffix}`, label: "fixture", currentStage: "fixture", boundaryNote: "fixture",
    } });
    currentSessionId = (await session(workspaceId, "spaces-current")).id;
    const otherSessionId = (await session(elsewhere, "spaces-other")).id;
    const row = (ref: string, ws: string, runtimeSessionId: string, meeting: string) => ({
      id: `${suffix}-${ref}`, workspaceId: ws, runtimeSessionId, meetingId: meeting,
      problemKey: `spaces-${suffix}-${ref}`, title: privateText, summary: privateText, nextStep: privateText,
      ownerHint: privateText, evidenceRefs: privateText, updatedAt, status: "WAITING_ON_SIGNAL" as const,
    });
    const ids = Array.from({ length: 21 }, (_, index) => `p${String(index).padStart(2, "0")}`);
    await db.problemSpace.createMany({ data: [
      ...[...ids, "A", "_B", "a-c"].map((id) => row(id, workspaceId, currentSessionId, meetingId)),
      row("other-meeting", workspaceId, currentSessionId, otherMeetingId),
      row("other-workspace", elsewhere, otherSessionId, otherMeetingId),
      row("crossed-session", workspaceId, otherSessionId, meetingId),
    ] });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  it("projects only the scoped rows, follows database ID ordering and audits each page", async () => {
    const before = await db.problemSpace.count();
    const beforeEvents = await db.eventLog.count({ where: { workspaceId } });
    const expected = (await db.problemSpace.findMany({
      where: { workspaceId, meetingId, runtimeSessionId: currentSessionId },
      orderBy: { id: "asc" },
      select: { id: true },
    })).map(({ id }) => ({ problemRef: id, status: "WAITING_ON_SIGNAL", updatedAt: updatedAt.toISOString() }));
    expect(expected).toHaveLength(24);
    const firstQuery = `?meetingId=${meetingId}`;
    const cursor = expected[19].problemRef;
    const first = await get(firstQuery);
    expect([first.status, first.headers.get("cache-control"), await first.json()]).toEqual([200, "no-store", {
      success: true, data: { problemSpaces: expected.slice(0, 20), nextCursor: cursor },
    }]);
    const second = await get(`${firstQuery}&cursor=${cursor}`);
    expect([second.status, await second.json()]).toEqual([200, {
      success: true, data: { problemSpaces: expected.slice(20), nextCursor: null },
    }]);
    for (const [query, token] of [
      [`?meetingId=${meetingId}`, otherWorkspace.accessToken],
      [`?meetingId=${meetingId}&cursor=zzzzzz`, owner.accessToken],
    ]) {
      const empty = await get(query, token);
      expect([empty.status, await empty.json()]).toEqual([200, {
        success: true, data: { problemSpaces: [], nextCursor: null },
      }]);
    }
    const receipts = (await audit(access.connectionId)).map(({ payload, ...identity }) => ({
      ...identity, payload: JSON.parse(payload ?? "null"),
    }));
    expect(receipts).toEqual(Array.from({ length: 2 }, () => ({
      workspaceId, userId: admin.actor.userId, payload: { route: spacesKey, capability: spacesCapability },
    })));
    expect(await db.problemSpace.count()).toBe(before);
    expect(await db.eventLog.count({ where: { workspaceId } })).toBe(beforeEvents);
  });

  it("keeps the browser projection and narrows the terminal independently of the browser", async () => {
    const member = await db.membership.findUniqueOrThrow({ where: { id: admin.membershipId },
      include: { user: { include: { memberships: { include: { workspace: true } } } }, workspace: true } });
    vi.mocked(requireCurrentUser).mockResolvedValue(member.user);
    vi.mocked(getCurrentWorkspace).mockResolvedValue(member.workspace);
    try {
      const browser = await get(`?meetingId=${otherMeetingId}&cursor=ignored`, null);
      expect(browser.status).toBe(200);
      expect(await browser.json()).toEqual({ success: true, data: [
        expect.objectContaining({ id: `${suffix}-other-meeting`, title: privateText, evidenceRefs: privateText }),
      ] });
    } finally {
      vi.mocked(requireCurrentUser).mockReset();
      vi.mocked(getCurrentWorkspace).mockReset();
    }
  });

  it("refuses insufficient terminal role and invalid queries before reading", async () => {
    vi.mocked(listTerminalProblemSpaces).mockClear();
    const result = await get("", operator.accessToken);
    expect([result.status, result.headers.get("cache-control"), await result.json()])
      .toEqual([403, "no-store", { error: { code: "route_not_allowed" } }]);
    expect((await audit(operator.connectionId, "BUSINESS_ACTION_CALL_REFUSED")).map(({ payload }) => JSON.parse(payload ?? "null")))
      .toEqual([{ route: spacesKey, capability: spacesCapability, code: "role_refused" }]);
    await db.membership.update({ where: { id: admin.membershipId }, data: { role: WorkspaceRole.BILLING_ADMIN } });
    try {
      const downgraded = await get();
      expect([downgraded.status, downgraded.headers.get("cache-control"), await downgraded.json()])
        .toEqual([403, "no-store", { error: { code: "route_not_allowed" } }]);
    } finally {
      await db.membership.update({ where: { id: admin.membershipId }, data: { role: WorkspaceRole.ADMIN } });
    }
    for (const suffix of ["?cursor=", "?cursor=%2F", `?cursor=${"a".repeat(65)}`,
      "?cursor=a&cursor=b", "?meetingId=a&meetingId=b", "?workspaceId=elsewhere", "?meetingId=%20"]) {
      const invalid = await get(suffix);
      expect([invalid.status, invalid.headers.get("cache-control"), await invalid.json()])
        .toEqual([400, "no-store", { error: { code: "invalid_query" } }]);
    }
    vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", "");
    try {
      const disabled = await get();
      expect([disabled.status, await disabled.text()]).toEqual([404, ""]);
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", spacesKey);
    }
    expect(listTerminalProblemSpaces).not.toHaveBeenCalled();
  });

  it("withholds the projection if the read or audit is unavailable", async () => {
    const baseline = await audit(access.connectionId);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fault = Object.assign(new Error(privateText), { code: "P2024" });
    try {
      vi.mocked(listTerminalProblemSpaces).mockRejectedValueOnce(fault);
      const readFailed = await get();
      expect([readFailed.status, await readFailed.json()]).toEqual([503, { error: { code: "temporarily_unavailable" } }]);
      vi.mocked(writeAuditLog).mockRejectedValueOnce(fault);
      const auditFailed = await get();
      expect([auditFailed.status, await auditFailed.json()]).toEqual([503, { error: { code: "temporarily_unavailable" } }]);
      expect(await audit(access.connectionId)).toEqual(baseline);
      expect(warn.mock.calls.flat().join(" ")).not.toContain(privateText);
    } finally {
      warn.mockRestore();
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
      data: JSON.parse(JSON.stringify({ ...rowsBefore.find(({ id }) => id === stored), projectionJson: undefined })) }]);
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
    // The read audit inside the read's transaction goes through the insert-only path.
    const readAudit = vi.mocked(insertAuditLog);
    const originalReadAudit = readAudit.getMockImplementation()!;
    readAudit.mockImplementation(async (data, options) => {
      if (data.actionType === "BUSINESS_ACTION_READ_SUCCEEDED") throw new Error("Fixture read-audit interruption");
      return originalReadAudit(data, options);
    });
    try {
      const reply = await get(selected.id, key);
      expect([reply.status, await reply.json()]).toEqual([503, { error: { code: "temporarily_unavailable" } }]);
      expect(readAudit).toHaveBeenCalledWith(expect.objectContaining({ actionType: "BUSINESS_ACTION_READ_SUCCEEDED" }), expect.anything());
    } finally {
      readAudit.mockImplementation(originalReadAudit);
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

(databaseUrl ? describe.sequential : describe.skip)("explicit problem-space brief operations against MySQL", () => {
  const writeRoute = "helm-v2/runtime/problem-spaces/[id]/brief/generate:POST";
  const resultRoute = "helm-v2/runtime/problem-spaces/[id]/brief/generate:GET";
  const writeScope = "platform.runtime-problem-space.brief-generate";
  const resultScope = "platform.runtime-problem-space.brief-generation-result";
  const allScopes = [briefCapability, writeScope, resultScope];
  const audience = "PLAYER_COACH";
  const privateText = "Synthetic raw problem and assignment narrative";
  let workspaceId: string;
  let operator: FixtureMember;
  let writer: Awaited<ReturnType<typeof claimBusinessAccessToken>>;
  let alternate: Awaited<ReturnType<typeof claimBusinessAccessToken>>;
  let readOnly: Awaited<ReturnType<typeof claimBusinessAccessToken>>;
  let reviewer: Awaited<ReturnType<typeof claimBusinessAccessToken>>;
  let sessionId: string;
  let foreign: string;
  const routes = [briefKey, writeRoute, resultRoute];
  const url = (id: string) => `https://site.example.test/api/helm-v2/runtime/problem-spaces/${id}/brief`;
  const context = (id: string) => ({ params: Promise.resolve({ id }) });

  async function createProblem() {
    return db.problemSpace.create({ data: { workspaceId, runtimeSessionId: sessionId, problemKey: randomUUID(),
      title: privateText, summary: privateText, nextStep: privateText, evidenceRefs: JSON.stringify([privateText]), status: "WAITING_ON_AUTHORITY" } });
  }

  async function read(id: string, structured = false) {
    const query = new URLSearchParams({ audience, ...(structured && { projection: "structured-v1" }) });
    const response = await problemSpaceBriefRoute(businessRequest(`${url(id)}?${query}`, writer.accessToken), context(id));
    expect(response.status).toBe(200);
    const revision = response.headers.get(PROBLEM_SPACE_BRIEF_REVISION_HEADER);
    expect(revision).toMatch(/^[a-f0-9]{64}$/);
    return { revision, data: (await response.json()).data };
  }

  async function request(id: string, payload: object, token: string | null = writer.accessToken) {
    return generateBrief(new Request(`${url(id)}/generate`, { method: "POST",
      headers: token ? { Authorization: `Bearer ${token}` } : {}, body: JSON.stringify(payload) }), context(id));
  }

  async function original(id: string, operationKey: string, token = writer.accessToken) {
    return briefGenerationResult(businessRequest(`${url(id)}/generate?operationKey=${operationKey}`, token), context(id));
  }

  async function input(id: string, action: "generate" | "refresh" = "generate") {
    return { operationKey: randomUUID(), action, audience, expectedRevision: (await read(id)).revision };
  }

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel(routes);
    const now = await databaseNow();
    const suffix = randomUUID();
    workspaceId = await createBusinessWorkspace(`brief-write-${suffix}`, allScopes);
    const otherWorkspace = await createBusinessWorkspace(`brief-other-write-${suffix}`, allScopes);
    const admin = await addBusinessMember(workspaceId, `brief-admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
    operator = await addBusinessMember(workspaceId, `brief-write-${suffix}@example.test`, WorkspaceRole.OPERATOR, now);
    const reviewerMember = await addBusinessMember(workspaceId, `brief-review-${suffix}@example.test`, WorkspaceRole.REVIEWER, now);
    const session = (ws: string) => db.runtimeSession.create({ data: { workspaceId: ws, sessionKey: randomUUID(),
      label: "fixture", currentStage: "fixture", boundaryNote: "fixture" } });
    sessionId = (await session(workspaceId)).id;
    const otherSession = await session(otherWorkspace);
    foreign = (await db.problemSpace.create({ data: { workspaceId: otherWorkspace, runtimeSessionId: otherSession.id, problemKey: randomUUID(),
      title: "Fixture", summary: "Fixture", nextStep: "Fixture", status: "WATCHING" } })).id;
    writer = await claimBusinessAccessToken(operator, admin, allScopes, now);
    alternate = await claimBusinessAccessToken(operator, admin, allScopes, now);
    readOnly = await claimBusinessAccessToken(operator, admin, [briefCapability], now);
    reviewer = await claimBusinessAccessToken(reviewerMember, admin, allScopes, now);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  it("generates only the approved audience, exposes versioned points, and preserves the original operation receipt across refresh", async () => {
    const { id, updatedAt } = await createProblem();
    expect((await read(id)).data).toEqual({ state: "not_generated", audience, problemStatus: "WAITING_ON_AUTHORITY" });
    expect(await db.edgeBrief.count({ where: { problemSpaceId: id } })).toBe(0);
    const generate = await input(id);
    expect((await original(id, generate.operationKey)).status).toBe(404);
    const first = await request(id, generate);
    expect(first.status).toBe(200);
    const response = await first.json();
    const { data } = response;
    expect(data).toEqual({ operationKey: generate.operationKey, state: "generated", audience, revision: expect.stringMatching(/^[a-f0-9]{64}$/),
      createdAt: data.updatedAt, updatedAt: expect.any(String), points: { version: 1, source: "explicit_generation",
        problemStatusAtGeneration: "WAITING_ON_AUTHORITY", coordinationOutcome: "waiting_on_authority",
        sourceProblemUpdatedAt: updatedAt.toISOString(), generatedAt: data.updatedAt } });
    const selected = await db.edgeBrief.findFirstOrThrow({ where: { problemSpaceId: id } });
    expect(selected).toMatchObject({ workspaceId, runtimeSessionId: sessionId, audience, title: expect.stringContaining(privateText) });
    expect(JSON.stringify(response)).not.toContain(privateText);
    expect(await (await request(id, generate)).json()).toEqual(response);
    expect(await (await original(id, generate.operationKey)).json()).toEqual(response);
    expect((await original(id, generate.operationKey, alternate.accessToken)).status).toBe(404);
    const conflict = await request(id, { ...generate, audience: "DRI" });
    expect([conflict.status, await conflict.json()]).toEqual([409, { error: { code: "idempotency_conflict" } }]);
    const refreshed = await request(id, await input(id, "refresh"));
    expect(refreshed.status).toBe(200);
    const next = (await refreshed.json()).data;
    expect(next).toMatchObject({ state: "refreshed", createdAt: data.createdAt, points: { generatedAt: next.updatedAt } });
    expect(next.revision).not.toBe(data.revision);
    expect(await (await original(id, generate.operationKey)).json()).toEqual(response);
    const compatible = (await read(id)).data;
    expect(compatible).toMatchObject({ state: "available", projection: "metadata_only" });
    expect(compatible).not.toHaveProperty("points");
    expect((await read(id, true)).data).toMatchObject({ state: "available", projection: "structured", points: next.points });
    expect(await db.edgeBrief.count({ where: { problemSpaceId: id } })).toBe(1);
    expect(await db.edgeBriefGenerationReceipt.count({ where: { problemSpaceId: id } })).toBe(2);
    const writes = await db.auditLog.findMany({ where: { targetId: id, actionType: { in: ["PROBLEM_SPACE_BRIEF_GENERATED", "PROBLEM_SPACE_BRIEF_REFRESHED"] } } });
    expect(writes).toHaveLength(2);
    for (const write of writes) {
      expect([write.workspaceId, write.userId]).toEqual([workspaceId, operator.actor.userId]);
      expect(JSON.parse(write.payload ?? "null")).toEqual({ audience, receiptId: expect.any(String) });
    }
  });

  it("denies other scopes, roles, bindings and objects without creating a new brief or receipt", async () => {
    const { id } = await createProblem();
    const value = await input(id);
    const reject = async (object: string, body: object, token: string | null, status: number, code?: string) => {
      const response = await request(object, body, token);
      expect(response.status).toBe(status);
      if (code) expect(await response.json()).toEqual({ error: { code } });
    };
    await reject(id, value, null, 404);
    await reject(id, value, readOnly.accessToken, 403, "route_not_allowed");
    await reject(id, value, reviewer.accessToken, 403, "route_not_allowed");
    await reject(foreign, value, writer.accessToken, 404, "problem_space_not_found");
    await reject(id, { ...value, title: privateText }, writer.accessToken, 400, "invalid_input");
    vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", briefKey);
    try { await reject(id, value, writer.accessToken, 404); }
    finally { vi.stubEnv("HELM_BUSINESS_ACTION_ROUTES", routes.join(",")); }
    expect((await original(id, value.operationKey, readOnly.accessToken)).status).toBe(403);
    expect(await db.edgeBrief.count({ where: { problemSpaceId: { in: [id, foreign] } } })).toBe(0);
    expect(await db.edgeBriefGenerationReceipt.count({ where: { problemSpaceId: { in: [id, foreign] } } })).toBe(0);
  });

  it("recovers browser submission through the original page action and denies stale credentials without writes", async () => {
    const { id } = await createProblem();
    const terminalStanding = await classifyBusinessActionAccessToken(writer.accessToken);
    expect(terminalStanding).toMatchObject({ ok: true });
    const sessionNow = await databaseNow();
    const browser = await addBusinessMember(workspaceId, `brief-browser-${randomUUID()}@example.test`, WorkspaceRole.OPERATOR, sessionNow);
    const auth = await db.authSession.create({ data: {
      userId: browser.actor.userId, activeWorkspaceId: workspaceId, providerType: "PASSWORD",
      sessionKeyHash: createHash("sha256").update(randomUUID()).digest("hex"), expiresAt: new Date(+sessionNow + 600_000),
    } });
    const membership = await db.membership.findUniqueOrThrow({
      where: { id: browser.membershipId }, include: { user: true, workspace: true },
    });
    const session = {
      authSessionId: auth.id, membership, user: membership.user, workspace: membership.workspace,
    } as Awaited<ReturnType<typeof getCurrentWorkspaceSession>>;
    vi.mocked(getCurrentWorkspaceSession).mockResolvedValue(session);
    vi.mocked(getCurrentWorkspaceSessionOrNull).mockResolvedValue(session);
    try {
      const actions = async () => {
        const page = await ProblemSpaceBriefPage({ ...context(id), searchParams: Promise.resolve({ audience }) });
        const controls = Children.toArray(page.props.children).find((child) =>
          isValidElement<ComponentProps<typeof BriefGenerationControls>>(child) && child.type === BriefGenerationControls);
        if (!isValidElement<ComponentProps<typeof BriefGenerationControls>>(controls)) throw new Error("Missing browser controls");
        return controls.props;
      };
      const snapshot = () => Promise.all([
        db.edgeBrief.findMany({ where: { problemSpaceId: id } }),
        db.edgeBriefGenerationReceipt.findMany({ where: { problemSpaceId: id } }),
        db.auditLog.findMany({ where: { targetId: id } }),
      ]);
      const first = await actions();
      const operationKey = randomUUID();
      const original = { ...first.snapshot, operationKey };
      expect(original.action).toBe("generate");
      const before = await snapshot();
      vi.mocked(writeAuditLog).mockRejectedValueOnce(new Error(privateText));
      expect(await first.submit(original)).toEqual({ state: "temporarily_unavailable" });
      expect(await first.review(operationKey)).toEqual({ state: "operation_not_found" });
      expect(await snapshot()).toEqual(before);

      // Discard the successful response to model a dropped response after commit.
      await first.submit(original);
      const recovered = await first.review(operationKey);
      expect(recovered).toMatchObject({ state: "committed", data: { operationKey, state: "generated", audience } });
      expect(await first.submit(original)).toEqual(recovered);
      const after = await snapshot();
      expect(after.map((rows) => rows.length)).toEqual([1, 1, 1]);

      const refresh = await actions();
      const proposed = { ...refresh.snapshot, operationKey: randomUUID() };
      expect(proposed.action).toBe("refresh");
      const reject = async () => {
        expect(await refresh.submit(proposed)).toEqual({ state: "forbidden" });
        expect(await first.review(operationKey)).toEqual({ state: "forbidden" });
        expect(await snapshot()).toEqual(after);
      };
      await db.authSession.update({ where: { id: auth.id }, data: { expiresAt: sessionNow } });
      await reject();
      await db.authSession.update({ where: { id: auth.id }, data: { expiresAt: auth.expiresAt } });
      await db.membership.update({ where: { id: membership.id }, data: { role: WorkspaceRole.REVIEWER } });
      await reject();
    } finally {
      await db.membership.update({ where: { id: membership.id }, data: { role: membership.role } });
      vi.mocked(getCurrentWorkspaceSession).mockReset();
      vi.mocked(getCurrentWorkspaceSessionOrNull).mockReset();
    }
    const stillStanding = await classifyBusinessActionAccessToken(writer.accessToken);
    expect(stillStanding.ok).toBe(true);
    expect(stillStanding).toEqual(terminalStanding);
  });

  it("advances the automatic brief projection when explicit refresh commits during assignment", async () => {
    const { id } = await createProblem();
    const createdAt = new Date(+(await databaseNow()) + 60_000);
    await db.edgeBrief.createMany({ data: (["IC", audience] as const).map((target) => ({
      workspaceId, runtimeSessionId: sessionId, problemSpaceId: id, audience: target,
      briefKey: `${workspaceId}:edge-brief:${id}:${target}`,
      title: privateText, summary: privateText, markdown: privateText, createdAt, updatedAt: createdAt,
    })) });
    const proceed = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const transaction = db.$transaction.bind(db);
    // The assignment transaction cannot expose an event before its briefs commit.
    const pause = vi.spyOn(db, "$transaction").mockImplementationOnce(((...args: unknown[]) => {
      started.resolve();
      return proceed.promise.then(() => Reflect.apply(transaction, db, args));
    }) as typeof db.$transaction);
    const assignment = assignProblemSpaceDri({
      workspaceId, problemSpaceId: id, assignedUserName: "Synthetic assignee", assignedByName: "Synthetic operator",
    });
    let committed: Awaited<ReturnType<typeof db.edgeBriefGenerationReceipt.findFirstOrThrow>>;
    try {
      await Promise.race([started.promise, assignment.then(() => { throw new Error("Missing assignment transaction"); })]);
      expect((await db.problemSpace.findUniqueOrThrow({ where: { id } })).status).toBe("WAITING_ON_AUTHORITY");
      const response = await request(id, await input(id, "refresh"));
      expect([response.status, (await response.json()).success]).toEqual([200, true]);
      committed = await db.edgeBriefGenerationReceipt.findFirstOrThrow({ where: { problemSpaceId: id } });
    } finally {
      proceed.resolve();
      try { await assignment; } finally { pause.mockRestore(); }
    }
    const latest = await db.problemSpace.findUniqueOrThrow({ where: { id } });
    const brief = await db.edgeBrief.findFirstOrThrow({ where: { problemSpaceId: id, audience } });
    expect(brief.createdAt).toEqual(createdAt);
    expect.soft(+brief.updatedAt).toBeGreaterThan(+committed.briefUpdatedAt);
    expect.soft((await read(id, true)).data.points).toMatchObject({
      source: "dri_assignment", problemStatusAtGeneration: latest.status, coordinationOutcome: "action_ready",
      sourceProblemUpdatedAt: latest.updatedAt.toISOString(), generatedAt: brief.updatedAt.toISOString(),
    });
    expect(await db.edgeBriefGenerationReceipt.findUniqueOrThrow({ where: { id: committed.id } })).toEqual(committed);
  });

  it("rolls back a failed audit, accepts the original retry, and serializes competing refreshes", async () => {
    const { id } = await createProblem();
    const generate = await input(id);
    vi.mocked(writeAuditLog).mockRejectedValueOnce(new Error(privateText));
    const failure = await request(id, generate);
    expect([failure.status, await failure.json()]).toEqual([503, { error: { code: "temporarily_unavailable" } }]);
    expect((await original(id, generate.operationKey)).status).toBe(404);
    expect(await db.edgeBrief.count({ where: { problemSpaceId: id } })).toBe(0);
    expect(await db.edgeBriefGenerationReceipt.count({ where: { problemSpaceId: id } })).toBe(0);
    expect((await request(id, generate)).status).toBe(200);
    const refresh = await input(id, "refresh");
    const competitor = { ...refresh, operationKey: randomUUID() };
    const responses = await Promise.all([request(id, refresh), request(id, competitor)]);
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await responses.find(({ status }) => status === 409)?.json()).toEqual({ error: { code: "revision_changed" } });
    expect(await db.edgeBrief.count({ where: { problemSpaceId: id } })).toBe(1);
    expect(await db.edgeBriefGenerationReceipt.count({ where: { problemSpaceId: id } })).toBe(2);
  });

  it("rolls back a blocked refresh and recovers the original operation after the brief lock is released", async () => {
    const { id } = await createProblem();
    const terminalStanding = await classifyBusinessActionAccessToken(writer.accessToken);
    expect(terminalStanding).toMatchObject({ ok: true });
    const firstResponse = await request(id, await input(id));
    expect(firstResponse.status).toBe(200);
    const first = await db.edgeBrief.findFirstOrThrow({ where: { problemSpaceId: id, audience } });
    const refresh = await input(id, "refresh");
    const proceed = Promise.withResolvers<void>();
    const acquired = Promise.withResolvers<void>();
    const hold = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM EdgeBrief WHERE id = ${first.id} FOR UPDATE`;
      acquired.resolve();
      await proceed.promise;
    }, { timeout: 12_000 });
    try {
      await Promise.race([acquired.promise, hold.then(() => { throw new Error("Missing fixture row lock"); })]);
      // Keep the lock held while the application exhausts its bounded NOWAIT retries.
      const release = setTimeout(proceed.resolve, 2_000);
      try {
        const blocked = await request(id, refresh);
        expect([blocked.status, await blocked.json()]).toEqual([503, { error: { code: "temporarily_unavailable" } }]);
      } finally {
        clearTimeout(release);
      }
    } finally {
      proceed.resolve();
      await hold;
    }
    const stillStanding = await classifyBusinessActionAccessToken(writer.accessToken);
    expect(stillStanding.ok).toBe(true);
    expect(stillStanding).toEqual(terminalStanding);
    expect(await db.edgeBrief.findUniqueOrThrow({ where: { id: first.id } })).toEqual(first);
    expect(await db.edgeBriefGenerationReceipt.count({ where: { problemSpaceId: id } })).toBe(1);
    expect((await original(id, refresh.operationKey)).status).toBe(404);
    const retried = await request(id, refresh);
    expect(retried.status).toBe(200);
    const committed = await retried.json();
    expect(await (await original(id, refresh.operationKey)).json()).toEqual(committed);
    expect(await (await request(id, refresh)).json()).toEqual(committed);
    expect((await request(id, await input(id, "refresh"))).status).toBe(200);
    expect(await db.edgeBriefGenerationReceipt.count({ where: { problemSpaceId: id } })).toBe(3);
  }, 15_000);
});

it.runIf(!!databaseUrl)("rolls back automatic assignment under a real last-audience lock and replays without duplicate events", async () => {
  const workspaceId = await createBusinessWorkspace(`dri-lock-${randomUUID()}`, []);
  const session = await db.runtimeSession.create({ data: { workspaceId, sessionKey: randomUUID(), label: "Fixture", currentStage: "Fixture", boundaryNote: "Fixture" } });
  const problem = await db.problemSpace.create({ data: { workspaceId, runtimeSessionId: session.id, problemKey: randomUUID(),
    title: "Fixture", summary: "Fixture", nextStep: "Fixture", status: "WATCHING" } });
  const brief = await db.edgeBrief.create({ data: { workspaceId, runtimeSessionId: session.id, problemSpaceId: problem.id,
    briefKey: `${workspaceId}:edge-brief:${problem.id}:PLAYER_COACH`, audience: "PLAYER_COACH", title: "Original", summary: "Fixture", markdown: "Fixture" } });
  const input = { workspaceId, problemSpaceId: problem.id, assignedUserName: "Synthetic assignee", assignedByName: "Synthetic actor" };
  const snapshot = async () => ({
    status: (await db.problemSpace.findUniqueOrThrow({ where: { id: problem.id } })).status,
    assignments: await db.driAssignment.count({ where: { workspaceId } }),
    events: await db.runtimeEvent.count({ where: { workspaceId, eventType: "dri.assigned" } }),
    audiences: (await db.edgeBrief.findMany({ where: { problemSpaceId: problem.id }, orderBy: { audience: "asc" } })).map((row) => [row.audience, row.title]),
    metrics: await db.coordinationMetricsDaily.count({ where: { workspaceId } }),
  });
  const unlock = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
  const hold = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM EdgeBrief WHERE id = ${brief.id} FOR UPDATE`;
    started.resolve();
    await unlock.promise;
  });
  let refused: boolean;
  try {
    await Promise.race([started.promise, hold]);
    refused = await assignProblemSpaceDri(input).then(() => false, () => true);
  } finally {
    unlock.resolve();
    await hold;
  }
  const failed = await snapshot();
  expect(failed).toEqual({ status: "WATCHING", assignments: 0, events: 0, audiences: [["PLAYER_COACH", "Original"]], metrics: 0 });
  await assignProblemSpaceDri(input);
  const recovered = await snapshot();
  const originalAssignment = await db.driAssignment.findFirstOrThrow({ where: { workspaceId } });
  // Simulate a partial commit left by the previous implementation after the same assignment event.
  await db.edgeBrief.update({ where: { id: brief.id }, data: { projectionJson: null, title: "Original" } });
  await db.coordinationMetricsDaily.deleteMany({ where: { workspaceId } });
  await assignProblemSpaceDri(input);
  expect(await db.driAssignment.findFirstOrThrow({ where: { workspaceId } })).toEqual(originalAssignment);
  const repeated = await snapshot();
  expect(refused).toBe(true);
  expect(recovered).toEqual({ status: "ACTIVE", assignments: 1, events: 1,
    audiences: [["IC", "Fixture (IC)"], ["DRI", "Fixture (DRI)"], ["PLAYER_COACH", "Fixture (PLAYER_COACH)"]], metrics: 1 });
  expect(repeated).toEqual(recovered);
  const stored = await db.problemSpace.findUniqueOrThrow({ where: { id: problem.id } });
  const briefs = await db.edgeBrief.findMany({ where: { problemSpaceId: problem.id }, orderBy: { audience: "asc" } });
  for (const row of briefs) {
    expect(JSON.parse(row.projectionJson ?? "null")).toMatchObject({
      problemStatusAtGeneration: "ACTIVE", sourceProblemUpdatedAt: stored.updatedAt.toISOString(), generatedAt: row.updatedAt.toISOString(),
    });
  }
  await assignProblemSpaceDri(input);
  expect(await snapshot()).toEqual(recovered);
  expect(await db.edgeBrief.findMany({ where: { problemSpaceId: problem.id }, orderBy: { audience: "asc" } })).toEqual(briefs);
  const changed = { ...input, note: "Updated synthetic assignment note" };
  await assignProblemSpaceDri(changed);
  await assignProblemSpaceDri(changed);
  expect(await snapshot()).toEqual({ ...recovered, events: 2 });
}, 10000);
