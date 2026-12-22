import { MembershipStatus, WorkspaceRole } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// Call counters around the real session functions, the website's read services
// and the terminal projections. The website writes an analytics event per read
// of facts, the timeline and an explanation; the terminal writes none.
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, requireCurrentUser: vi.fn(actual.requireCurrentUser), getCurrentWorkspace: vi.fn(actual.getCurrentWorkspace) };
});
vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return { ...actual, writeAuditLog: vi.fn(actual.writeAuditLog), insertAuditLog: vi.fn(actual.insertAuditLog) };
});
vi.mock("@/lib/memory/blocker.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/memory/blocker.service")>();
  return { ...actual, getBlockers: vi.fn(actual.getBlockers) };
});
vi.mock("@/lib/memory/commitment.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/memory/commitment.service")>();
  return { ...actual, getCommitments: vi.fn(actual.getCommitments) };
});
vi.mock("@/lib/memory/memory-fact.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/memory/memory-fact.service")>();
  return { ...actual, getMemoryFacts: vi.fn(actual.getMemoryFacts) };
});
// The timeline queries inline; parsing its cursor is a step it takes once past the session.
vi.mock("@/lib/memory/query-contract", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/memory/query-contract")>();
  return { ...actual, parseMemoryTimelineCursor: vi.fn(actual.parseMemoryTimelineCursor) };
});
vi.mock("@/lib/recommendations/recommendation.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/recommendations/recommendation.service")>();
  return {
    ...actual,
    getRecommendationExplanation: vi.fn(actual.getRecommendationExplanation),
    refreshRecommendationExplanationWithLLM: vi.fn(actual.refreshRecommendationExplanationWithLLM),
  };
});
vi.mock("@/lib/memory/terminal-memory-reads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/memory/terminal-memory-reads")>();
  return {
    ...actual,
    readBlockersForTerminal: vi.fn(actual.readBlockersForTerminal),
    readCommitmentsForTerminal: vi.fn(actual.readCommitmentsForTerminal),
    readMemoryFactsForTerminal: vi.fn(actual.readMemoryFactsForTerminal),
    readRecommendationExplanationForTerminal: vi.fn(actual.readRecommendationExplanationForTerminal),
  };
});
vi.mock("@/lib/memory/terminal-memory-timeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/memory/terminal-memory-timeline")>();
  return { ...actual, readMemoryTimelineForTerminal: vi.fn(actual.readMemoryTimelineForTerminal) };
});

import { GET as blockersRoute } from "@/app/api/blockers/route";
import { GET as commitmentsRoute } from "@/app/api/commitments/route";
import { GET as memoryFactsRoute } from "@/app/api/memory/facts/route";
import { GET as memoryTimelineRoute } from "@/app/api/memory/timeline/route";
import { GET as explanationRoute } from "@/app/api/recommendations/[id]/explanation/route";
import { insertAuditLog, writeAuditLog } from "@/lib/audit";
import { getCurrentWorkspace, requireCurrentUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { getBlockers } from "@/lib/memory/blocker.service";
import { getCommitments } from "@/lib/memory/commitment.service";
import { getMemoryFacts } from "@/lib/memory/memory-fact.service";
import { parseMemoryTimelineCursor } from "@/lib/memory/query-contract";
import {
  readBlockersForTerminal,
  readCommitmentsForTerminal,
  readMemoryFactsForTerminal,
  readRecommendationExplanationForTerminal,
} from "@/lib/memory/terminal-memory-reads";
import { readMemoryTimelineForTerminal } from "@/lib/memory/terminal-memory-timeline";
import { getRecommendationExplanation, refreshRecommendationExplanationWithLLM } from "@/lib/recommendations/recommendation.service";
import { describeOperatorReadRoutes } from "./business-action-read-routes.mysql-test-harness";
import {
  addBusinessMember, businessRequest, claimBusinessAccessToken, createBusinessWorkspace, databaseNow,
  enableBusinessActionChannel, type FixtureMember,
} from "./business-action.mysql-test-fixtures";

type Seeded = { contactId: string; recommendationId: string };
type Json = Record<string, unknown>;
type Rows = { data: Json[] };
type Items = { data: { items: Json[] } };

// Every free-text column of the seeded rows carries this text; the website shows it and the terminal never does.
const secret = (marker: string) => `SECRET-${marker}`;
const recommendationUpdatedAt = new Map<string, string>();
const missingRecord: Seeded = { contactId: "mr-missing-contact", recommendationId: "mr-missing-recommendation" };

describeOperatorReadRoutes<Seeded>("administrator terminal on the memory and recommendation read routes", {
  readerRole: WorkspaceRole.ADMIN,
  website: { requireCurrentUser: vi.mocked(requireCurrentUser), getCurrentWorkspace: vi.mocked(getCurrentWorkspace) },
  async seed(workspaceId, marker, suffix) {
    // Row IDs carry the marker, so the terminal's answer shows a workspace by its references alone.
    const id = (kind: string) => `mr-${marker}-${suffix}-${kind}`;
    const text = secret(marker);
    const source = { sourceType: "MEETING_NOTE", sourceId: `${text}-source` } as const;
    const contact = await db.contact.create({ data: { id: id("contact"), workspaceId, name: `Contact ${text}` } });
    const fact = await db.memoryFact.create({ data: {
      id: id("fact"), workspaceId, objectType: "CONTACT", objectId: contact.id, factType: "NEXT_STEP", title: `Fact ${text}`,
      content: `${text} content`, normalizedValue: `"${text}"`, ...source, createdAt: new Date("2026-01-03T00:00:00Z"),
    } });
    const blocker = await db.blocker.create({ data: {
      id: id("blocker"), workspaceId, title: `Blocker ${text}`, blockerType: `${text}-type`, blockerText: `${text} text`,
      resolutionNote: `${text} note`, relatedContactId: contact.id, ...source, createdAt: new Date("2026-01-02T00:00:00Z"),
    } });
    const commitment = await db.commitment.create({ data: {
      id: id("commitment"), workspaceId, title: `Commitment ${text}`, commitmentText: `${text} text`, statusNote: `${text} note`,
      relatedContactId: contact.id, ...source, createdAt: new Date("2026-01-01T00:00:00Z"),
    } });
    const recommendation = await db.recommendationLog.create({ data: {
      id: id("recommendation"), workspaceId, objectType: "CONTACT", objectId: contact.id, actionType: "CREATE_TASK",
      title: `Recommendation ${text}`, description: `${text} description`, policyResult: "SUGGEST_ONLY", explanation: `${text} explanation`,
      recommendationPayload: JSON.stringify({ appliedPolicyRules: [{ name: `${text} policy`, mode: null, reason: `${text} reason` }] }),
      supportingFactIds: JSON.stringify([fact.id]), blockerIds: JSON.stringify([blocker.id]), commitmentIds: JSON.stringify([commitment.id]),
    } });
    recommendationUpdatedAt.set(recommendation.id, recommendation.updatedAt.toISOString());
    return { contactId: contact.id, recommendationId: recommendation.id };
  },
  routes: [
    { key: "blockers:GET", capability: "platform.blocker.list", path: () => "/api/blockers",
      get: (request) => blockersRoute(request), reached: vi.mocked(getBlockers), terminalReached: vi.mocked(readBlockersForTerminal),
      terminalEvents: false, withheld: (marker) => [secret(marker)],
      terminal: (website) => ({ success: true, data: { nextCursor: null, rows: (website as Rows).data.map((row) => ({
        blockerRef: row.id, status: row.status, severity: row.severity, sourceType: row.sourceType,
        relatedContactRef: row.relatedContactId, relatedCompanyRef: row.relatedCompanyId,
        relatedOpportunityRef: row.relatedOpportunityId, relatedMeetingRef: row.relatedMeetingId,
        firstSeenAt: row.firstSeenAt, resolvedAt: row.resolvedAt, createdAt: row.createdAt, updatedAt: row.updatedAt,
      })) } }) },
    { key: "commitments:GET", capability: "platform.commitment.list", path: () => "/api/commitments",
      get: (request) => commitmentsRoute(request), reached: vi.mocked(getCommitments), terminalReached: vi.mocked(readCommitmentsForTerminal),
      terminalEvents: false, withheld: (marker) => [secret(marker)],
      terminal: (website) => ({ success: true, data: { nextCursor: null, rows: (website as Rows).data.map((row) => ({
        commitmentRef: row.id, status: row.status, priority: row.priority, confidence: row.confidence, sourceType: row.sourceType,
        ownerUserRef: row.ownerUserId, relatedContactRef: row.relatedContactId, relatedCompanyRef: row.relatedCompanyId,
        relatedOpportunityRef: row.relatedOpportunityId, relatedMeetingRef: row.relatedMeetingId,
        dueAt: row.dueDate, fulfilledAt: row.fulfilledAt, createdAt: row.createdAt, updatedAt: row.updatedAt,
      })) } }) },
    { key: "memory/facts:GET", capability: "platform.memory-fact.list",
      path: ({ contactId }) => `/api/memory/facts?objectType=CONTACT&objectId=${contactId}`,
      get: (request) => memoryFactsRoute(request), reached: vi.mocked(getMemoryFacts), terminalReached: vi.mocked(readMemoryFactsForTerminal),
      terminalEvents: false, withheld: (marker) => [secret(marker)], missing: missingRecord,
      terminal: (website) => ({ success: true, data: { nextCursor: null, rows: (website as Items).data.items.map((row) => ({
        factRef: row.id, objectType: row.objectType, objectRef: row.objectId, factType: row.factType, status: row.status,
        sourceType: row.sourceType, confidence: row.confidence, importance: row.importance, freshnessScore: row.freshnessScore,
        confirmedByUser: row.confirmedByUser, createdBySystem: row.createdBySystem, createdAt: row.createdAt, updatedAt: row.updatedAt,
      })) } }) },
    { key: "memory/timeline:GET", capability: "platform.memory.timeline",
      path: ({ contactId }) => `/api/memory/timeline?objectType=CONTACT&objectId=${contactId}`,
      get: (request) => memoryTimelineRoute(request), reached: vi.mocked(parseMemoryTimelineCursor),
      terminalReached: vi.mocked(readMemoryTimelineForTerminal), terminalEvents: false, withheld: (marker) => [secret(marker)],
      terminal: (website) => ({ success: true, data: { nextCursor: null, rows: (website as Items).data.items.map((row) => ({
        type: row.type, ref: row.id, status: row.status, occurredAt: row.occurredAt,
      })) } }) },
    { key: "recommendations/[id]/explanation:GET", capability: "platform.recommendation.explanation",
      path: ({ recommendationId }) => `/api/recommendations/${recommendationId}/explanation`,
      get: (request, { recommendationId }) => explanationRoute(request, { params: Promise.resolve({ id: recommendationId }) }),
      reached: vi.mocked(getRecommendationExplanation), terminalReached: vi.mocked(readRecommendationExplanationForTerminal),
      terminalEvents: false, withheld: (marker) => [secret(marker)], missing: missingRecord,
      terminal(website) {
        const { recommendation: log, supportingFacts, blockers, commitments } =
          (website as { data: { recommendation: Json; supportingFacts: Json[]; blockers: Json[]; commitments: Json[] } }).data;
        return { success: true, data: {
          recommendationRef: log.recommendationId, objectType: log.objectType, objectRef: log.objectId, actionType: log.actionType,
          status: log.status, policyResult: log.policyResult, score: log.score, urgencyScore: log.urgencyScore, impactScore: log.impactScore,
          confidenceScore: log.confidenceScore, personalizationScore: log.personalizationScore, policyFitScore: log.policyFitScore,
          riskScore: log.riskScore, createdAt: log.createdAt, updatedAt: recommendationUpdatedAt.get(log.recommendationId as string),
          supportingFactRefs: supportingFacts.map((row) => row.id), blockerRefs: blockers.map((row) => row.id),
          commitmentRefs: commitments.map((row) => row.id), truncated: false,
        } };
      } },
  ],
});

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const site = "https://site.example.test";
const KEYS = {
  blockers: { key: "blockers:GET", capability: "platform.blocker.list" },
  commitments: { key: "commitments:GET", capability: "platform.commitment.list" },
  facts: { key: "memory/facts:GET", capability: "platform.memory-fact.list" },
  timeline: { key: "memory/timeline:GET", capability: "platform.memory.timeline" },
  explanation: { key: "recommendations/[id]/explanation:GET", capability: "platform.recommendation.explanation" },
} as const;
type Kind = keyof typeof KEYS;
const kinds = Object.keys(KEYS) as Kind[];
const capabilities = Object.values(KEYS).map((entry) => entry.capability);
const invalid = [400, "no-store", JSON.stringify({ error: { code: "invalid_input" } })];
const missing = [404, "no-store", ""];
const notAllowed = [403, "no-store", JSON.stringify({ error: { code: "route_not_allowed" } })];
const signInAgain = [401, "no-store", JSON.stringify({ error: { code: "sign_in_required" } })];
const unavailable = [503, "no-store", JSON.stringify({ error: { code: "temporarily_unavailable" } })];

(databaseUrl ? describe.sequential : describe.skip)("operator terminal memory projections against MySQL", () => {
  const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
  const mark = `PRIVATE-MARK-${suffix}`;
  const at = new Date("2026-02-01T00:00:00.000Z");
  const ref = (kind: string, n: number) => `tm-${suffix}-${kind}-${String(n).padStart(3, "0")}`;
  let home: string, away: string, contactId: string, awayContactId: string, recommendationId: string, oddRecommendationId: string;
  const member = {} as Record<"admin" | "owner" | "approver" | "suspended" | "external" | "awayAdmin" | "awayApprover", FixtureMember>;
  const tokens: Record<string, string> = {};
  const connections: Record<string, string> = {};
  const refused = [WorkspaceRole.OPERATOR, WorkspaceRole.MEMBER, WorkspaceRole.REVIEWER, WorkspaceRole.BILLING_ADMIN];

  const handlers: Record<Kind, (query: string, token: string | null, id?: string) => Promise<Response>> = {
    blockers: (query, token) => blockersRoute(businessRequest(`${site}/api/blockers${query}`, token)),
    commitments: (query, token) => commitmentsRoute(businessRequest(`${site}/api/commitments${query}`, token)),
    facts: (query, token) => memoryFactsRoute(businessRequest(`${site}/api/memory/facts${query}`, token)),
    timeline: (query, token) => memoryTimelineRoute(businessRequest(`${site}/api/memory/timeline${query}`, token)),
    explanation: (query, token, id = recommendationId) =>
      explanationRoute(businessRequest(`${site}/api/recommendations/${id}/explanation${query}`, token), { params: Promise.resolve({ id }) }),
  };
  const call = (kind: Kind, query: string, token: string, id?: string) => handlers[kind](query, token, id);
  const answer = async (response: Response) => [response.status, response.headers.get("cache-control"), await response.text()];
  const objectQuery = () => `?objectType=CONTACT&objectId=${contactId}`;
  // The query each read needs, ready for one more parameter.
  const base = (kind: Kind) => (kind === "facts" || kind === "timeline" ? `${objectQuery()}&` : "?");
  const plain = (kind: Kind) => (kind === "facts" || kind === "timeline" ? objectQuery() : "");
  const readAudits = (connectionId: string) => db.auditLog.count({ where: { targetId: connectionId, actionType: "BUSINESS_ACTION_READ_SUCCEEDED" } });
  const refusalCodes = async (connectionId: string) => (await db.auditLog.findMany({
    where: { targetId: connectionId, actionType: "BUSINESS_ACTION_CALL_REFUSED" }, select: { payload: true }, orderBy: { createdAt: "asc" },
  })).map((row) => JSON.parse(row.payload ?? "null") as { route: string; capability: string; code: string });

  // Follows nextCursor to the end, checking each page's size and cache header.
  async function pages(kind: Kind, start: string, token: string, limit = 50) {
    const seen: Json[] = [];
    const sizes: number[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const response = await call(kind, cursor === null ? start : `${start}cursor=${cursor}`, token);
      expect([response.status, response.headers.get("cache-control")]).toEqual([200, "no-store"]);
      const { data } = await response.json() as { data: { rows: Json[]; nextCursor: string | null } };
      expect(data.rows.length).toBeLessThanOrEqual(limit);
      sizes.push(data.rows.length);
      seen.push(...data.rows);
      cursor = data.nextCursor;
      if (cursor === null) return { seen, sizes };
    }
    throw new Error("Too many pages.");
  }

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel(Object.values(KEYS).map((entry) => entry.key));
    const now = await databaseNow();
    home = await createBusinessWorkspace(`memory-terminal-home-${suffix}`, capabilities);
    away = await createBusinessWorkspace(`memory-terminal-away-${suffix}`, capabilities);
    const add = (label: string, role: WorkspaceRole, workspaceId = home) =>
      addBusinessMember(workspaceId, `memory-terminal-${label}-${suffix}@example.test`, role, now);
    member.admin = await add("admin", WorkspaceRole.ADMIN);
    member.approver = await add("approver", WorkspaceRole.ADMIN);
    member.owner = await add("owner", WorkspaceRole.OWNER);
    member.suspended = await add("suspended", WorkspaceRole.ADMIN);
    member.external = await add("external", WorkspaceRole.ADMIN);
    member.awayAdmin = await add("away-admin", WorkspaceRole.ADMIN, away);
    member.awayApprover = await add("away-approver", WorkspaceRole.ADMIN, away);
    const claim = async (name: string, who: FixtureMember, approver: FixtureMember) => {
      const claimed = await claimBusinessAccessToken(who, approver, capabilities, now);
      tokens[name] = claimed.accessToken;
      connections[name] = claimed.connectionId;
    };
    await claim("admin", member.admin, member.approver);
    await claim("owner", member.owner, member.admin);
    await claim("suspended", member.suspended, member.approver);
    await claim("external", member.external, member.approver);
    await claim("away", member.awayAdmin, member.awayApprover);
    for (const role of refused) await claim(role, await add(role.toLowerCase(), role), member.approver);

    const text = (kind: string) => `${mark} ${kind}`;
    contactId = (await db.contact.create({ data: { id: ref("contact", 0), workspaceId: home, name: text("contact") } })).id;
    awayContactId = (await db.contact.create({ data: { id: ref("away-contact", 0), workspaceId: away, name: text("contact") } })).id;
    const source = { sourceType: "MEETING_NOTE", sourceId: text("source") } as const;
    // 53 of each, all at one time, so every page boundary falls between rows that share every sort key but the ID.
    await db.memoryFact.createMany({ data: Array.from({ length: 53 }, (_, n) => ({
      id: ref("fact", n), workspaceId: home, objectType: "CONTACT" as const, objectId: contactId, factType: "NEXT_STEP" as const,
      title: text("fact"), content: text("content"), ...source, createdAt: at, updatedAt: at,
    })) });
    await db.blocker.createMany({ data: Array.from({ length: 53 }, (_, n) => ({
      id: ref("blocker", n), workspaceId: home, title: text("blocker"), blockerType: text("type"), blockerText: text("text"),
      relatedContactId: contactId, severity: 40, ...source, createdAt: at, updatedAt: at,
    })) });
    const day = 86_400_000;
    await db.commitment.createMany({ data: Array.from({ length: 53 }, (_, n) => ({
      id: ref("commitment", n), workspaceId: home, title: text("commitment"), commitmentText: text("text"), statusNote: text("note"),
      relatedContactId: contactId, ...source, createdAt: at, updatedAt: at,
      dueDate: n % 3 === 0 ? null : new Date(now.getTime() + (n % 3 === 1 ? -day : day) * (1 + (n % 5))),
    })) });
    // One row of each other timeline source, at the same time.
    await db.meeting.create({ data: {
      id: ref("meeting", 0), workspaceId: home, title: text("meeting"), startsAt: at, endsAt: new Date(at.getTime() + 3_600_000),
      contacts: { connect: { id: contactId } },
    } });
    const action = await db.actionItem.create({ data: {
      id: ref("action", 0), workspaceId: home, actionType: "CREATE_TASK", title: text("action"), contactId, createdAt: at,
    } });
    await db.approvalTask.create({ data: { id: ref("approval", 0), workspaceId: home, actionItemId: action.id, createdAt: at } });
    await db.emailThread.create({ data: {
      id: ref("thread", 0), workspaceId: home, subject: text("subject"), counterpart: text("counterpart"), contactId, updatedAt: at,
    } });
    await db.memoryEntry.create({ data: {
      id: ref("entry", 0), workspaceId: home, contactId, entityType: "CONTACT", memoryType: "NOTE", title: text("entry"),
      content: text("entry"), source: text("source"), createdAt: at,
    } });
    await db.memoryCorrection.create({ data: {
      id: ref("correction", 0), workspaceId: home, memoryFactId: ref("fact", 0), correctionType: "CONFIRM",
      correctedByUserId: member.admin.actor.userId, reason: text("reason"), beforeValue: text("before"), createdAt: at,
    } });
    const awayFact = await db.memoryFact.create({ data: {
      id: ref("away-fact", 0), workspaceId: away, objectType: "CONTACT", objectId: awayContactId, factType: "NEXT_STEP",
      title: text("fact"), content: text("content"), ...source,
    } });
    recommendationId = (await db.recommendationLog.create({ data: {
      id: ref("recommendation", 0), workspaceId: home, objectType: "CONTACT", objectId: contactId, actionType: "CREATE_TASK",
      title: text("title"), description: text("description"), policyResult: "SUGGEST_ONLY", explanation: text("explanation"),
      recommendationPayload: JSON.stringify({ appliedPolicyRules: [{ name: text("policy"), mode: null, reason: text("reason") }] }),
      // More stored facts than one page, one of another workspace, one missing and one that is not an ID.
      supportingFactIds: JSON.stringify([...Array.from({ length: 53 }, (_, n) => ref("fact", n)), awayFact.id, ref("fact", 999), "not an id"]),
      blockerIds: JSON.stringify([ref("blocker", 1), ref("blocker", 2)]),
      commitmentIds: "not json",
    } })).id;
    // Stored lists that hold no IDs at all.
    oddRecommendationId = (await db.recommendationLog.create({ data: {
      id: ref("recommendation", 1), workspaceId: home, objectType: "CONTACT", objectId: contactId, actionType: "CREATE_TASK",
      title: text("title"), description: text("description"), policyResult: "SUGGEST_ONLY", explanation: text("explanation"),
      supportingFactIds: JSON.stringify([7, { id: ref("fact", 1) }]), blockerIds: JSON.stringify({ id: ref("blocker", 1) }), commitmentIds: null,
    } })).id;
  });
  afterEach(() => { vi.mocked(writeAuditLog).mockClear(); vi.mocked(insertAuditLog).mockClear(); });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  it("pages each list with no row repeated or missed, in a stable order", async () => {
    const desc = (kind: string) => Array.from({ length: 53 }, (_, n) => ref(kind, n)).sort().reverse();
    const blockers = await pages("blockers", "?", tokens.admin!);
    expect(blockers.sizes).toEqual([50, 3]);
    expect(blockers.seen.map((row) => row.blockerRef)).toEqual(desc("blocker"));
    const small = await pages("blockers", "?limit=7&", tokens.admin!, 7);
    expect(small.sizes).toEqual([7, 7, 7, 7, 7, 7, 7, 4]);
    expect(small.seen.map((row) => row.blockerRef)).toEqual(desc("blocker"));

    const commitments = await pages("commitments", "?", tokens.admin!);
    const rows = await db.commitment.findMany({ where: { workspaceId: home }, select: { id: true, dueDate: true } });
    const expected = rows.sort((left, right) => (left.dueDate?.getTime() ?? -Infinity) - (right.dueDate?.getTime() ?? -Infinity)
      || (left.id < right.id ? 1 : -1)).map((row) => row.id);
    expect(commitments.sizes).toEqual([50, 3]);
    expect(commitments.seen.map((row) => row.commitmentRef)).toEqual(expected);
    expect(new Set(commitments.seen.map((row) => row.status))).toEqual(new Set(["OPEN", "OVERDUE"]));

    const facts = await pages("facts", base("facts"), tokens.admin!);
    expect(facts.sizes).toEqual([50, 3]);
    expect(facts.seen.map((row) => row.factRef)).toEqual(desc("fact"));

    const types = { fact: "MEMORY_FACT", entry: "MEMORY_ENTRY", correction: "MEMORY_CORRECTION", meeting: "MEETING", thread: "EMAIL_THREAD",
      commitment: "COMMITMENT", blocker: "BLOCKER", approval: "APPROVAL", action: "ACTION" } as const;
    const timelineOrder = Object.entries(types).flatMap(([kind, type]) =>
      (["fact", "commitment", "blocker"].includes(kind) ? desc(kind) : [ref(kind, 0)]).map((id) => ({ type, ref: id })));
    for (const [start, limit, sizes] of [
      [base("timeline"), 50, [50, 50, 50, 15]], ["?", 50, [50, 50, 50, 15]], [`${base("timeline")}limit=13&`, 13, [...Array(12).fill(13), 9]],
    ] as const) {
      const timeline = await pages("timeline", start, tokens.admin!, limit);
      expect(timeline.sizes).toEqual(sizes);
      expect(timeline.seen.map((row) => ({ type: row.type, ref: row.ref }))).toEqual(timelineOrder);
      expect(timeline.seen.every((row) => row.occurredAt === at.toISOString())).toBe(true);
    }
  });

  it("refuses unknown, repeated, malformed and over-limit parameters before reading", async () => {
    const cases: Array<[Kind, string]> = [
      ...(["blockers", "commitments", "facts", "timeline"] as const).flatMap((kind) => [
        "limit=51", "limit=0", "limit=07", "limit=abc", "limit=1&limit=2", "cursor=", "cursor=a&cursor=b", `query=${mark}`,
        "workspaceId=other", "cursor=bad%20cursor",
      ].map((query) => [kind, `${base(kind)}${query}`] as [Kind, string])),
      ["blockers", "?status=CLOSED"], ["blockers", "?onlyActive=yes"], ["blockers", "?relatedContactId=bad%20id"],
      ["commitments", "?status=DONE"], ["commitments", "?onlyOpen=1"], ["commitments", "?onlyOpen=true&onlyOpen=true"],
      ["facts", ""], ["facts", "?objectType=CONTACT"], ["facts", `?objectId=${contactId}`], ["facts", `?objectType=PERSON&objectId=${contactId}`],
      ["facts", `${objectQuery()}&factType=GUESS`], ["facts", `${objectQuery()}&status=LIVE`],
      ["timeline", "?objectType=CONTACT"], ["timeline", `?objectId=${contactId}`], ["timeline", `?objectType=ACTION_ITEM&objectId=${contactId}`],
      ["timeline", `?cursor=${ref("blocker", 1)}`], ["timeline", `?cursor=note.${ref("blocker", 1)}`], ["timeline", "?source=HELM"],
      ["timeline", "?objectLevel=CONTACT"],
      ["explanation", "?refresh=true"], ["explanation", "?force=1"],
    ];
    const before = await readAudits(connections.admin!);
    for (const [kind, query] of cases) expect([kind, query, ...await answer(await call(kind, query, tokens.admin!))]).toEqual([kind, query, ...invalid]);
    expect(await readAudits(connections.admin!)).toBe(before);
  });

  it("answers another workspace's object, record and cursor as it answers a missing one", async () => {
    const before = await readAudits(connections.away!);
    const cases: Array<[Kind, string, string?]> = [
      ["blockers", `?cursor=${ref("blocker", 3)}`], ["blockers", "?cursor=missing-anchor"],
      ["commitments", `?cursor=${ref("commitment", 3)}`], ["commitments", "?cursor=missing-anchor"],
      ["facts", `?objectType=CONTACT&objectId=${contactId}`], ["facts", "?objectType=CONTACT&objectId=missing-contact"],
      ["facts", `?objectType=CONTACT&objectId=${awayContactId}&cursor=${ref("fact", 3)}`],
      ["timeline", `?objectType=CONTACT&objectId=${contactId}`], ["timeline", "?objectType=CONTACT&objectId=missing-contact"],
      ["timeline", `?cursor=blocker.${ref("blocker", 3)}`], ["timeline", "?cursor=blocker.missing-anchor"],
      ["explanation", "", recommendationId], ["explanation", "", "missing-recommendation"], ["explanation", "", "not an id"],
    ];
    for (const [kind, query, id] of cases) {
      expect([kind, query, ...await answer(await call(kind, query, tokens.away!, id))]).toEqual([kind, query, ...missing]);
    }
    expect(await readAudits(connections.away!)).toBe(before);
    // A filter naming another workspace's object reads that workspace's rows: none.
    const filtered = await call("blockers", `?relatedContactId=${contactId}`, tokens.away!);
    expect(await filtered.json()).toEqual({ success: true, data: { rows: [], nextCursor: null } });
  });

  it("refuses every other role from the closed set with one audit row, rechecking the role on each call", async () => {
    for (const role of refused) {
      for (const kind of kinds) {
        const before = await refusalCodes(connections[role]!);
        expect([role, kind, ...await answer(await call(kind, plain(kind), tokens[role]!))]).toEqual([role, kind, ...notAllowed]);
        expect(await refusalCodes(connections[role]!)).toEqual([...before, { route: KEYS[kind].key, capability: KEYS[kind].capability, code: "role_refused" }]);
      }
      expect(await readAudits(connections[role]!)).toBe(0);
    }
    for (const kind of kinds) expect([kind, (await call(kind, plain(kind), tokens.owner!)).status]).toEqual([kind, 200]);
    await db.membership.update({ where: { id: member.admin.membershipId }, data: { role: WorkspaceRole.OPERATOR } });
    try {
      for (const kind of kinds) expect([kind, ...await answer(await call(kind, plain(kind), tokens.admin!))]).toEqual([kind, ...notAllowed]);
    } finally {
      await db.membership.update({ where: { id: member.admin.membershipId }, data: { role: WorkspaceRole.ADMIN } });
    }
    expect((await call("blockers", "", tokens.admin!)).status).toBe(200);
  });

  it("refuses an inactive member and an external member", async () => {
    await db.membership.update({ where: { id: member.suspended.membershipId }, data: { status: MembershipStatus.INACTIVE } });
    await db.membership.update({ where: { id: member.external.membershipId }, data: { accessScope: "fixture-external-surface" } });
    for (const name of ["suspended", "external"]) {
      for (const kind of kinds) {
        expect([name, kind, ...await answer(await call(kind, plain(kind), tokens[name]!))]).toEqual([name, kind, ...signInAgain]);
      }
      expect(await readAudits(connections[name]!)).toBe(0);
    }
  });

  it("answers 503 with no data when the read's audit row cannot be written", async () => {
    for (const kind of kinds) {
      const before = await readAudits(connections.admin!);
      // The read audit inside the read's transaction goes through the insert-only path.
      vi.mocked(insertAuditLog).mockRejectedValueOnce(new Error(`${mark} audit fixture`));
      expect([kind, ...await answer(await call(kind, plain(kind), tokens.admin!))]).toEqual([kind, ...unavailable]);
      expect(await readAudits(connections.admin!)).toBe(before);
    }
  });

  it("reads a stored explanation as stored, with no generation, refresh or model call", async () => {
    const stored = await db.recommendationLog.findUniqueOrThrow({ where: { id: recommendationId } });
    vi.mocked(refreshRecommendationExplanationWithLLM).mockClear();
    vi.mocked(getRecommendationExplanation).mockClear();
    const response = await call("explanation", "", tokens.admin!);
    expect(response.status).toBe(200);
    const { data } = await response.json() as { data: Json };
    expect(data).toMatchObject({
      recommendationRef: recommendationId, objectType: "CONTACT", objectRef: contactId, actionType: "CREATE_TASK", status: "ACTIVE",
      policyResult: "SUGGEST_ONLY", supportingFactRefs: Array.from({ length: 53 }, (_, n) => ref("fact", n)).sort().reverse().slice(0, 50),
      blockerRefs: [ref("blocker", 2), ref("blocker", 1)], commitmentRefs: [], truncated: true,
    });
    const odd = await call("explanation", "", tokens.admin!, oddRecommendationId);
    expect((await odd.json() as { data: Json }).data).toMatchObject({
      recommendationRef: oddRecommendationId, supportingFactRefs: [], blockerRefs: [], commitmentRefs: [], truncated: false,
    });
    expect(refreshRecommendationExplanationWithLLM).not.toHaveBeenCalled();
    expect(getRecommendationExplanation).not.toHaveBeenCalled();
    expect(await db.recommendationLog.findUniqueOrThrow({ where: { id: recommendationId } })).toEqual(stored);
  });

  it("keeps free text, cursors and object IDs out of the answers, the audit rows, the events and the logs", async () => {
    const output: string[] = [];
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { output.push(args.map(String).join(" ")); }));
    const auditsBefore = await db.auditLog.findMany({ where: { workspaceId: home }, select: { id: true } });
    const eventsBefore = await db.eventLog.count({ where: { workspaceId: home } });
    const answers: string[] = [];
    const cursors: string[] = [];
    try {
      for (const kind of kinds) {
        let query = plain(kind);
        for (let page = 0; page < 5; page++) {
          const body = await (await call(kind, query, tokens.admin!)).text();
          answers.push(body);
          const next = (JSON.parse(body) as { data: { nextCursor?: string | null } }).data.nextCursor;
          if (!next) break;
          cursors.push(next);
          query = `${base(kind)}cursor=${next}`;
        }
        vi.mocked(insertAuditLog).mockRejectedValueOnce(new Error(`${mark} ${contactId} audit fixture`));
        answers.push(await (await call(kind, plain(kind), tokens.admin!)).text());
        expect(answers.at(-1)).toBe(JSON.stringify({ error: { code: "temporarily_unavailable" } }));
        answers.push(await (await call(kind, `${base(kind)}query=${mark}`, tokens.admin!)).text());
        answers.push(await (await call(kind, plain(kind), tokens.MEMBER!)).text());
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(cursors.length).toBeGreaterThan(3);
    const seen = new Set(auditsBefore.map((row) => row.id));
    const audits = JSON.stringify(await db.auditLog.findMany({ where: { workspaceId: home, id: { notIn: [...seen] } } }));
    expect(answers.join("\n")).not.toContain(mark);
    for (const text of [mark, contactId, ...cursors]) {
      expect(output.join("\n")).not.toContain(text);
      expect(audits).not.toContain(text);
    }
    expect(audits).toContain("BUSINESS_ACTION_READ_SUCCEEDED");
    expect(audits).toContain("role_refused");
    expect(await db.eventLog.count({ where: { workspaceId: home } })).toBe(eventsBefore);
  });

  it("leaves the website's answers as they were", async () => {
    const workspace = await db.workspace.findUniqueOrThrow({ where: { id: home } });
    const membership = await db.membership.findUniqueOrThrow({ where: { id: member.admin.membershipId }, include: { user: true } });
    vi.mocked(requireCurrentUser).mockResolvedValue(membership.user as never);
    vi.mocked(getCurrentWorkspace).mockResolvedValue(workspace as never);
    try {
      const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
      const website = async (kind: Kind, query: string) => {
        const response = await handlers[kind](query, null);
        expect(response.status).toBe(200);
        return response.json();
      };
      expect(await website("blockers", "?onlyActive=true")).toEqual(json({ success: true, message: "ok",
        data: await getBlockers({ workspaceId: home, onlyActive: true }) }));
      const commitments = await website("commitments", "");
      expect(commitments).toEqual(json({ success: true, message: "ok", data: await getCommitments({ workspaceId: home }) }));
      expect(JSON.stringify(commitments)).toContain(`${mark} note`);
      expect(await website("explanation", "")).toEqual(json({ success: true, message: "ok",
        data: await getRecommendationExplanation(home, recommendationId) }));
      const factPage = await website("facts", `${objectQuery()}&query=${encodeURIComponent(mark)}`) as { data: { items: Json[]; pageInfo: Json } };
      expect(factPage.data.items).toHaveLength(50);
      expect(factPage.data.items[0]).toMatchObject({ title: `${mark} fact`, content: `${mark} content`, sourceId: `${mark} source` });
      expect(factPage.data.pageInfo).toMatchObject({ limit: 50, hasNextPage: true });
      const timeline = await website("timeline", objectQuery()) as Items;
      expect(timeline.data.items).toHaveLength(50);
      expect(timeline.data.items[0]).toMatchObject({ title: `${mark} fact`, occurredAt: at.toISOString() });
      const everything = await website("timeline", `${objectQuery()}&limit=100`) as Items;
      expect(everything.data.items.find((item) => item.type === "EMAIL_THREAD")).toMatchObject({ title: `${mark} subject` });
    } finally {
      vi.mocked(requireCurrentUser).mockReset();
      vi.mocked(getCurrentWorkspace).mockReset();
    }
  });
});
