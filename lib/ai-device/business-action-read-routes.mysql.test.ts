import { WorkspaceRole } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Call counters around the real session resolver and the real read services: a
// refused call must reach neither. The browser cases sign in fixture members
// through the session resolver, as the settings route tests do.
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, getCurrentWorkspaceSession: vi.fn(actual.getCurrentWorkspaceSession) };
});
vi.mock("@/lib/evolution/evolution-insights.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/evolution/evolution-insights.service")>();
  return { ...actual, getEvolutionInsights: vi.fn(actual.getEvolutionInsights), getActivePatternFacts: vi.fn(actual.getActivePatternFacts) };
});
vi.mock("@/lib/evolution/skill-suggestion.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/evolution/skill-suggestion.service")>();
  return { ...actual, listSkillSuggestions: vi.fn(actual.listSkillSuggestions) };
});
vi.mock("@/lib/evolution/strategy-suggestion.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/evolution/strategy-suggestion.service")>();
  return { ...actual, listStrategySuggestions: vi.fn(actual.listStrategySuggestions) };
});

import { GET as insightsRoute } from "@/app/api/evolution/insights/route";
import { GET as patternsRoute } from "@/app/api/evolution/patterns/route";
import { GET as skillSuggestionsRoute } from "@/app/api/evolution/skill-suggestions/route";
import { GET as strategySuggestionsRoute } from "@/app/api/evolution/strategy-suggestions/route";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { getActivePatternFacts, getEvolutionInsights } from "@/lib/evolution/evolution-insights.service";
import { listSkillSuggestions } from "@/lib/evolution/skill-suggestion.service";
import { listStrategySuggestions } from "@/lib/evolution/strategy-suggestion.service";
import { MEMBER_MCP_TOKEN_PREFIX } from "@/lib/member-mcp/contract";
import { revokeMemberAgentConnection } from "@/lib/member-mcp/connection-service";
import { mintAiDeviceSecret } from "./device-contract";
import {
  addBusinessMember,
  businessRequest,
  claimBusinessAccessToken,
  createBusinessWorkspace,
  databaseNow,
  enableBusinessActionChannel,
  type FixtureMember,
} from "./business-action.mysql-test-fixtures";

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
const mysql = databaseUrl ? describe.sequential : describe.skip;
const suffix = `${process.pid.toString(36)}-${Date.now().toString(36)}`;
const write = "fixture.record-change.submit";
const site = "https://site.example.test";

const keys = [
  { key: "evolution/insights:GET", capability: "platform.evolution-insights.list", handler: insightsRoute,
    path: "/api/evolution/insights?limit=4", service: getEvolutionInsights },
  { key: "evolution/patterns:GET", capability: "platform.evolution-patterns.list", handler: patternsRoute,
    path: "/api/evolution/patterns?limit=12", service: getActivePatternFacts },
  { key: "evolution/skill-suggestions:GET", capability: "platform.skill-suggestion.list", handler: skillSuggestionsRoute,
    path: "/api/evolution/skill-suggestions", service: listSkillSuggestions },
  { key: "evolution/strategy-suggestions:GET", capability: "platform.strategy-suggestion.list", handler: strategySuggestionsRoute,
    path: "/api/evolution/strategy-suggestions", service: listStrategySuggestions },
] as const;
type Key = (typeof keys)[number];
const reads = keys.map((entry) => entry.capability);
const services = [getEvolutionInsights, getActivePatternFacts, listSkillSuggestions, listStrategySuggestions].map((fn) => vi.mocked(fn));
const session = vi.mocked(getCurrentWorkspaceSession);

// Each workspace's rows carry its own marker; a response may only ever show its caller's.
async function seed(workspaceId: string, marker: string) {
  await db.patternFact.create({ data: {
    workspaceId, fingerprint: `pattern-${marker}-${suffix}`, scopeType: "WORKSPACE", patternType: "followup_timing_pattern",
    patternKey: "fixture", patternValue: "fixture", title: `Pattern ${marker}`, summary: `Pattern ${marker}`,
  } });
  await db.skillSuggestion.create({ data: {
    workspaceId, fingerprint: `skill-${marker}-${suffix}`, candidateSkillKey: "fixture", candidateSkillName: "Fixture",
    candidateCategory: "fixture", candidateBoundary: "fixture", candidateEffectMode: "fixture", candidateDefaultSurface: "fixture",
    title: `Skill ${marker}`, reason: "fixture", candidateSpecJson: "{}", nonCommitmentNote: "fixture",
  } });
  await db.strategySuggestion.create({ data: {
    workspaceId, fingerprint: `strategy-${marker}-${suffix}`, suggestionType: "fixture", targetPolicyKey: "fixture",
    title: `Strategy ${marker}`, reason: "fixture",
  } });
}

mysql("operator terminal on the evolution read routes", () => {
  let now: Date;
  let home: string;
  let other: string;
  const member = {} as Record<"operator" | "approver" | "viewer" | "second" | "otherOperator" | "otherApprover", FixtureMember>;
  const tokens = {} as Record<"full" | "writeOnly" | "skillOnly" | "strategyOnly" | "revoked" | "aiClient" | "viewer" | "other", string>;
  const connections = {} as Record<keyof typeof tokens, string>;

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel(keys.map((entry) => entry.key));
    now = await databaseNow();
    home = await createBusinessWorkspace(`business-reads-home-${suffix}`, [...reads, write]);
    other = await createBusinessWorkspace(`business-reads-other-${suffix}`, [...reads, write]);
    await seed(home, "alpha");
    await seed(other, "beta");
    const email = (label: string) => `business-reads-${label}-${suffix}@example.test`;
    member.operator = await addBusinessMember(home, email("operator"), WorkspaceRole.OPERATOR, now);
    member.approver = await addBusinessMember(home, email("approver"), WorkspaceRole.ADMIN, now);
    // MEMBER does not hold the insight capability the routes check.
    member.viewer = await addBusinessMember(home, email("viewer"), WorkspaceRole.MEMBER, now);
    member.second = await addBusinessMember(home, email("second"), WorkspaceRole.OPERATOR, now);
    // The same person as the operator, in another workspace.
    member.otherOperator = await addBusinessMember(other, email("operator"), WorkspaceRole.OPERATOR, now);
    member.otherApprover = await addBusinessMember(other, email("other-approver"), WorkspaceRole.ADMIN, now);
    const claim = async (name: keyof typeof tokens, who: FixtureMember, approver: FixtureMember, scopes: string[]) => {
      const claimed = await claimBusinessAccessToken(who, approver, scopes, now);
      tokens[name] = claimed.accessToken;
      connections[name] = claimed.connectionId;
    };
    await claim("full", member.operator, member.approver, [...reads]);
    await claim("writeOnly", member.operator, member.approver, [write]);
    await claim("skillOnly", member.operator, member.approver, ["platform.skill-suggestion.list"]);
    await claim("strategyOnly", member.operator, member.approver, ["platform.strategy-suggestion.list"]);
    await claim("revoked", member.second, member.approver, [...reads]);
    await revokeMemberAgentConnection({ workspaceId: home, connectionId: connections.revoked, actor: member.second.actor, now });
    // A business credential whose connection is not the operator terminal's.
    await claim("aiClient", member.second, member.approver, [...reads]);
    await db.memberAgentConnection.update({ where: { id: connections.aiClient }, data: { clientType: "codex" } });
    await claim("viewer", member.viewer, member.approver, [...reads]);
    await claim("other", member.otherOperator, member.otherApprover, [...reads, write]);
  });
  beforeEach(() => {
    session.mockClear();
    for (const service of services) service.mockClear();
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.$disconnect();
  });

  const get = (entry: Key, token: string | null, headers: Record<string, string> = {}) =>
    entry.handler(businessRequest(`${site}${entry.path}`, token, headers));
  const auditRows = (workspaceId: string) => db.auditLog.count({ where: { workspaceId } });
  const refusalRows = (connectionId: string) => db.auditLog.findMany({
    where: { targetId: connectionId, actionType: "BUSINESS_ACTION_CALL_REFUSED" }, select: { payload: true },
  });
  async function signIn(who: FixtureMember) {
    const membership = await db.membership.findUniqueOrThrow({
      where: { id: who.membershipId }, include: { user: true, workspace: { include: { billingAccount: true, trialState: true, workerEntitlements: true } } },
    });
    session.mockResolvedValueOnce({
      authSessionId: `fixture-${suffix}`, user: membership.user, membership, workspace: membership.workspace, accessState: "ACTIVE",
    } as Awaited<ReturnType<typeof getCurrentWorkspaceSession>>);
  }
  const noReads = () => {
    expect(session).not.toHaveBeenCalled();
    for (const service of services) expect(service).not.toHaveBeenCalled();
  };

  describe.each(keys)("$key", (entry) => {
    it("answers the terminal exactly what the website answers the same member", async () => {
      await signIn(member.operator);
      const website = await get(entry, null);
      expect(session).toHaveBeenCalledTimes(1);
      expect(entry.service).toHaveBeenCalledTimes(1);
      session.mockClear();
      const terminal = await get(entry, tokens.full);
      expect(session).not.toHaveBeenCalled();
      expect(entry.service).toHaveBeenCalledTimes(2);
      expect([website.status, terminal.status]).toEqual([200, 200]);
      const body = await terminal.json();
      expect(body).toEqual(await website.json());
      const text = JSON.stringify(body);
      expect(text).toContain("alpha");
      expect(text).not.toContain("beta");
    });

    it("reads only the credential's own workspace, and refuses there once its workspace stops offering the read", async () => {
      const before = await auditRows(other);
      const answer = await get(entry, tokens.other);
      expect(answer.status).toBe(200);
      const text = JSON.stringify(await answer.json());
      expect(text).toContain("beta");
      expect(text).not.toContain("alpha");
      await db.workspace.update({ where: { id: other }, data: { featureFlagsJson: JSON.stringify({
        memberMcp: true, businessActionAccess: true, businessActionCapabilities: [write],
      }) } });
      try {
        for (const service of services) service.mockClear();
        const refused = await get(entry, tokens.other);
        expect([refused.status, await refused.text()]).toEqual([403, JSON.stringify({ error: { code: "route_not_allowed" } })]);
        noReads();
        expect(await auditRows(other)).toBe(before + 1);
      } finally {
        await db.workspace.update({ where: { id: other }, data: { featureFlagsJson: JSON.stringify({
          memberMcp: true, businessActionAccess: true, businessActionCapabilities: [...reads, write],
        }) } });
      }
    });

    const notAllowed = [403, JSON.stringify({ error: { code: "route_not_allowed" } })];
    const signInAgain = [401, JSON.stringify({ error: { code: "sign_in_required" } })];
    // Another read than this key's: capabilities are exact, one read does not open another.
    const otherRead = entry.capability === "platform.skill-suggestion.list" ? "strategyOnly" : "skillOnly";
    // `audited`: the connection that gets the one refusal row, once the caller is identified.
    const refusals: Array<{ name: string; token: () => string; headers?: Record<string, string>; answer: (string | number)[]; audited?: keyof typeof tokens }> = [
      { name: "a credential holding another read only", token: () => tokens[otherRead], answer: notAllowed, audited: otherRead },
      { name: "a write-only credential", token: () => tokens.writeOnly, answer: notAllowed, audited: "writeOnly" },
      { name: "a revoked credential", token: () => tokens.revoked, answer: signInAgain },
      { name: "a credential sent with a browser Cookie", token: () => tokens.full, headers: { cookie: "fixture=1" }, answer: notAllowed },
      { name: "a credential sent from a page", token: () => tokens.full, headers: { "sec-fetch-site": "same-origin" }, answer: notAllowed },
      { name: "a business credential of an AI client connection", token: () => tokens.aiClient, answer: signInAgain },
      { name: "a member AI client credential", token: () => `${MEMBER_MCP_TOKEN_PREFIX}${"A".repeat(43)}`, answer: signInAgain },
      { name: "a read-only AI device credential", token: () => mintAiDeviceSecret("access").value, answer: signInAgain },
    ];

    it.each(refusals)("refuses $name with no read and the expected audit rows", async ({ token, headers, answer, audited }) => {
      const before = await auditRows(home);
      const rowsBefore = audited ? (await refusalRows(connections[audited])).length : 0;
      const response = await get(entry, token(), headers);
      expect([response.status, await response.text()]).toEqual(answer);
      expect(response.headers.get("cache-control")).toBe("no-store");
      noReads();
      expect(await auditRows(home)).toBe(before + (audited ? 1 : 0));
      if (audited) {
        const rows = (await refusalRows(connections[audited])).map((row) => JSON.parse(row.payload ?? "null"));
        expect(rows).toHaveLength(rowsBefore + 1);
        expect(rows.filter((row) => row.route === entry.key)).toEqual([{ route: entry.key, capability: entry.capability, code: "scope_missing" }]);
      }
    });

    // The route's own role check answers the terminal as it answers the website.
    // It is not one of the entry's refusals and leaves no audit row.
    it("gives a member whose role may not read insights the route's own refusal", async () => {
      const before = await auditRows(home);
      await signIn(member.viewer);
      const website = await get(entry, null);
      session.mockClear();
      const terminal = await get(entry, tokens.viewer);
      expect([website.status, terminal.status]).toEqual([403, 403]);
      expect(await terminal.json()).toEqual(await website.json());
      noReads();
      expect(await auditRows(home)).toBe(before);
    });
  });

  it("leaves the website path unchanged while the channel is off", async () => {
    vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "false");
    try {
      for (const entry of keys) {
        await signIn(member.operator);
        const answer = await get(entry, tokens.full);
        expect(answer.status).toBe(200);
        expect(JSON.stringify(await answer.json())).toContain("alpha");
      }
      expect(session).toHaveBeenCalledTimes(keys.length);
    } finally {
      vi.stubEnv("HELM_BUSINESS_ACTION_ENABLED", "true");
    }
  });
});
