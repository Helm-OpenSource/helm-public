import { randomUUID } from "node:crypto";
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
    readProblemSpaceEdgeBrief: vi.fn(actual.readProblemSpaceEdgeBrief),
    listReflectionJobsForWorkspace: vi.fn(actual.listReflectionJobsForWorkspace),
  };
});

import { GET as blockersRoute } from "@/app/api/blockers/route";
import { GET as commitmentsRoute } from "@/app/api/commitments/route";
import { GET as cacheHealthRoute } from "@/app/api/helm-v2/runtime/cache-health/route";
import { GET as consolidationJobsRoute } from "@/app/api/helm-v2/runtime/consolidation/jobs/route";
import { GET as playerCoachQueueRoute } from "@/app/api/helm-v2/runtime/player-coach/queue/route";
import { GET as briefGenerationResult, POST as generateBrief } from "@/app/api/helm-v2/runtime/problem-spaces/[id]/brief/generate/route";
import { GET as problemSpaceBriefRoute } from "@/app/api/helm-v2/runtime/problem-spaces/[id]/brief/route";
import { GET as problemSpacesRoute } from "@/app/api/helm-v2/runtime/problem-spaces/route";
import { GET as reflectionJobsRoute } from "@/app/api/helm-v2/runtime/reflection/jobs/route";
import { writeAuditLog } from "@/lib/audit";
import { getCurrentWorkspace, requireCurrentUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { PROBLEM_SPACE_BRIEF_REVISION_HEADER } from "@/lib/helm-v2/problem-space-brief-generation";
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
});
