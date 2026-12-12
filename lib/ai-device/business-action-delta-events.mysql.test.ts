import { ObjectType, PrismaClient, RecommendationFeedbackType, WorkspaceRole } from "@prisma/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as deltaEvents } from "@/app/api/evolution/delta-events/route";
import EvolutionEventsPage from "@/app/(workspace)/reports/evolution/page";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { parseDeltaEventPage, readDeltaEventPage } from "@/lib/evolution/delta-event-read";
import { recordRecommendationFeedbackDelta } from "@/lib/evolution/delta-event.service";
import {
  addBusinessMember, businessRequest, claimBusinessAccessToken, createBusinessWorkspace,
  databaseNow, enableBusinessActionChannel,
} from "./business-action.mysql-test-fixtures";

vi.mock("@/lib/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/session")>()),
  getCurrentWorkspaceSession: vi.fn(),
}));

const capability = "platform.evolution-delta-events.list";
const route = "evolution/delta-events:GET";
const url = "https://site.example.test/api/evolution/delta-events";
const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const readerUrl = process.env.DELTA_EVENT_READER_DATABASE_URL;
const secretField = "private-field-fixture";
const at = new Date("2026-01-02T08:30:00.123Z");
const earlier = new Date("2026-01-02T08:29:00.123Z");

(databaseUrl ? describe.sequential : describe.skip)("workspace evolution event reads against MySQL", () => {
  let alpha: string;
  let beta: string;
  let emptyWorkspace: string;
  let alphaAccess: string;
  let betaAccess: string;
  let alphaConnection: string;
  let alphaMember: Awaited<ReturnType<typeof addBusinessMember>>;
  let reader: PrismaClient;

  function browserSession(workspaceId = alpha, role: WorkspaceRole = WorkspaceRole.OPERATOR) {
    vi.mocked(getCurrentWorkspaceSession).mockResolvedValue({
      membership: { role },
      workspace: { id: workspaceId, defaultLocale: "en-US" },
    } as Awaited<ReturnType<typeof getCurrentWorkspaceSession>>);
  }

  const request = (access?: string, params = "?limit=2") =>
    deltaEvents(access ? businessRequest(url + params, access) : new Request(url + params));

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl || !readerUrl) throw new Error("Use the isolated fixture database and its delta event reader.");
    reader = new PrismaClient({ datasourceUrl: readerUrl });
    enableBusinessActionChannel([route]);
    const now = await databaseNow();
    const suffix = `${process.pid.toString(36)}-${now.getTime().toString(36)}`;
    alpha = await createBusinessWorkspace(`delta-alpha-${suffix}`, [capability]);
    beta = await createBusinessWorkspace(`delta-beta-${suffix}`, [capability]);
    emptyWorkspace = await createBusinessWorkspace(`delta-empty-${suffix}`, [capability]);
    const add = (workspaceId: string, marker: string, role: WorkspaceRole) =>
      addBusinessMember(workspaceId, `delta-${marker}-${suffix}@example.test`, role, now);
    alphaMember = await add(alpha, "alpha", WorkspaceRole.OPERATOR);
    const betaMember = await add(beta, "beta", WorkspaceRole.OPERATOR);
    ({ accessToken: alphaAccess, connectionId: alphaConnection } = await claimBusinessAccessToken(
      alphaMember, await add(alpha, "alpha-approver", WorkspaceRole.ADMIN), [capability], now,
    ));
    ({ accessToken: betaAccess } = await claimBusinessAccessToken(
      betaMember, await add(beta, "beta-approver", WorkspaceRole.ADMIN), [capability], now,
    ));
    const event = (workspaceId: string, eventType: string, objectType: string, createdAt = at) => ({
      workspaceId, eventType, objectType, createdAt, actorType: secretField, actorId: secretField,
      objectId: secretField, sourceType: secretField, sourceId: secretField, payload: secretField,
    });
    await db.deltaEvent.createMany({ data: [
      event(alpha, "blocker_created", "Blocker"),
      event(alpha, "memory_corrected", "CONTACT"),
      event(alpha, "memory_corrected", "MEETING"),
      event(alpha, "opportunity_stage_changed", "Opportunity"),
      event(alpha, "opportunity_stage_changed", "OPPORTUNITY"),
      event(alpha, "fixture-unknown-a", "fixture-object-a"),
      event(alpha, "fixture-unknown-b", "fixture-object-b"),
      event(alpha, "BLOCKER_CREATED", "Blocker", earlier),
      event(beta, "policy_changed", "PolicyRule"),
    ] });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await reader?.$disconnect();
    await db.$disconnect();
  });

  it("projects only normalized groups, retains stable ties, and reads with only four scoped columns granted", async () => {
    browserSession();
    const first = await (await request()).json();
    const cli = await request(alphaAccess);
    expect([cli.status, cli.headers.get("cache-control")]).toEqual([200, "no-store"]);
    expect((await cli.json()).data).toEqual(first.data);
    const { deltaEvents: events, nextCursor } = first.data;
    expect(events).toEqual([
      { eventType: "blocker_created", objectType: "BLOCKER", createdAt: at.toISOString(), count: 1 },
      { eventType: "memory_corrected", objectType: "CONTACT", createdAt: at.toISOString(), count: 1 },
    ]);
    expect(await readDeltaEventPage(alpha, parseDeltaEventPage(alpha, "2", null)!, reader)).toEqual(first.data);
    await expect(reader.$queryRaw`SELECT actorId, payload FROM DeltaEvent LIMIT 1`).rejects.toThrow();
    expect(JSON.parse(Buffer.from(nextCursor, "base64url").toString("utf8"))).toEqual({
      v: 1, scope: expect.stringMatching(/^[0-9a-f]{64}$/), at: at.toISOString(), eventType: "memory_corrected", objectType: "CONTACT",
    });
    const params = `?limit=2&cursor=${nextCursor}`;
    const second = (await (await request(alphaAccess, params)).json()).data;
    expect(second).toEqual((await (await request(undefined, params)).json()).data);
    expect(second.deltaEvents).toEqual([
      { eventType: "memory_corrected", objectType: "MEETING", createdAt: at.toISOString(), count: 1 },
      { eventType: "opportunity_stage_changed", objectType: "OPPORTUNITY", createdAt: at.toISOString(), count: 2 },
    ]);
    const last = (await (await request(alphaAccess, `?limit=2&cursor=${second.nextCursor}`)).json()).data;
    expect(last).toEqual({
      deltaEvents: [
        { eventType: "unknown", objectType: "unknown", createdAt: at.toISOString(), count: 2 },
        { eventType: "unknown", objectType: "BLOCKER", createdAt: earlier.toISOString(), count: 1 },
      ],
      nextCursor: null,
    });
    expect(JSON.stringify([first, second, last])).not.toMatch(/private-field|fixture-unknown|fixture-object|policy_changed/);
    expect((await (await request(betaAccess)).json()).data).toEqual({
      deltaEvents: [{ eventType: "policy_changed", objectType: "POLICY_RULE", createdAt: at.toISOString(), count: 1 }], nextCursor: null,
    });
    for (const response of [await request(betaAccess, params), await request(alphaAccess, "?cursor=%23invalid")]) {
      expect(response.status).toBe(400);
    }
    const audits = await db.auditLog.findMany({ where: { targetId: alphaConnection, actionType: "BUSINESS_ACTION_READ_SUCCEEDED" } });
    browserSession(emptyWorkspace);
    expect((await (await request()).json()).data).toEqual({ deltaEvents: [], nextCursor: null });
    expect(audits).toHaveLength(3);
    expect(audits.every(({ workspaceId, payload }) =>
      workspaceId === alpha && JSON.stringify(JSON.parse(payload ?? "null")) === JSON.stringify({ route, capability }),
    )).toBe(true);
  });

  it("rejects the browser and the current terminal member after losing insight management", async () => {
    browserSession(alpha, WorkspaceRole.MEMBER);
    expect((await request()).status).toBe(403);
    await db.membership.update({ where: { id: alphaMember.membershipId }, data: { role: WorkspaceRole.MEMBER } });
    try {
      expect((await request(alphaAccess)).status).toBe(403);
      const refused = await db.auditLog.findFirst({
        where: { workspaceId: alpha, targetId: alphaConnection, actionType: "BUSINESS_ACTION_CALL_REFUSED" },
      });
      expect(JSON.parse(refused?.payload ?? "null")).toMatchObject({ route, capability, code: "role_refused" });
    } finally {
      await db.membership.update({ where: { id: alphaMember.membershipId }, data: { role: WorkspaceRole.OPERATOR } });
    }
  });

  it("renders the authorized workspace list and a real next-page link using the same projection", async () => {
    browserSession();
    await db.deltaEvent.createMany({ data: Array.from({ length: 50 }, (_, i) => ({
      workspaceId: alpha, eventType: "policy_changed", objectType: "PolicyRule",
      createdAt: new Date(earlier.getTime() - i - 1), actorType: "SYSTEM", objectId: secretField, payload: secretField,
    })) });
    const html = renderToStaticMarkup(createElement("section", {}, await EvolutionEventsPage({ searchParams: Promise.resolve({}) })));
    expect(html).toContain("Evolution events");
    expect(html).toContain("blocker_created");
    const next = /href="\/reports\/evolution\?cursor=([A-Za-z0-9_-]+)"/.exec(html)?.[1];
    expect(next).toBeDefined();
    expect(html).toContain('rel="next"');
    const nextHtml = renderToStaticMarkup(await EvolutionEventsPage({ searchParams: Promise.resolve({ cursor: next }) }));
    expect(nextHtml).toContain("policy_changed");
    expect(nextHtml).not.toContain("blocker_created");
    expect(html).not.toContain(secretField);
    expect(nextHtml).not.toContain(secretField);
    browserSession(beta);
    const other = renderToStaticMarkup(await EvolutionEventsPage({ searchParams: Promise.resolve({}) }));
    expect(other).toContain("policy_changed");
    expect(other).not.toContain("blocker_created");
  });

  it("records ordinary recommendation feedback through the existing writer with its priority", async () => {
    for (const [feedbackType, eventType, importance] of [
      [RecommendationFeedbackType.APPROVED, "recommendation_approved", 64],
      [RecommendationFeedbackType.REJECTED, "recommendation_rejected", 78],
      [RecommendationFeedbackType.EDITED_AND_APPROVED, "recommendation_edited_and_approved", 72],
    ] as const) {
      const row = await recordRecommendationFeedbackDelta({
        workspaceId: alpha, actorId: alphaMember.actor.userId, recommendationId: "synthetic-recommendation",
        recommendationObjectType: ObjectType.OPPORTUNITY, recommendationObjectId: "synthetic-opportunity",
        actionType: "fixture-feedback", feedbackType,
      });
      expect(await db.deltaEvent.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
        eventType, importance, objectType: ObjectType.OPPORTUNITY, sourceType: "RecommendationFeedback",
      });
    }
  });
});
