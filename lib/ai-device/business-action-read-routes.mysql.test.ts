import { randomUUID } from "node:crypto";
import { WorkspaceRole } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

// Call counters around the real session function and the real read services.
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

vi.mock("@/lib/evolution/terminal-evolution-read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/evolution/terminal-evolution-read")>();
  return { ...actual, readTerminalEvolutionPatterns: vi.fn(actual.readTerminalEvolutionPatterns) };
});
vi.mock("@/lib/evolution/terminal-suggestion-read", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/evolution/terminal-suggestion-read")>();
  return { ...actual, readTerminalSuggestions: vi.fn(actual.readTerminalSuggestions) };
});
vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return { ...actual, writeAuditLog: vi.fn(actual.writeAuditLog) };
});

import { GET as insightsRoute } from "@/app/api/evolution/insights/route";
import { GET as patternsRoute } from "@/app/api/evolution/patterns/route";
import { GET as skillSuggestionsRoute } from "@/app/api/evolution/skill-suggestions/route";
import { GET as strategySuggestionsRoute } from "@/app/api/evolution/strategy-suggestions/route";
import { writeAuditLog } from "@/lib/audit";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { getActivePatternFacts, getEvolutionInsights } from "@/lib/evolution/evolution-insights.service";
import { listSkillSuggestions } from "@/lib/evolution/skill-suggestion.service";
import { listStrategySuggestions } from "@/lib/evolution/strategy-suggestion.service";
import { readTerminalSuggestions } from "@/lib/evolution/terminal-suggestion-read";
import { readTerminalEvolutionPatterns } from "@/lib/evolution/terminal-evolution-read";
import { addBusinessMember, businessRequest, claimBusinessAccessToken, createBusinessWorkspace, databaseNow, enableBusinessActionChannel } from "./business-action.mysql-test-fixtures";
import { describeOperatorReadRoutes } from "./business-action-read-routes.mysql-test-harness";

const detected = new Date("2026-10-01T00:00:00Z");
const markerPattern = (marker: "alpha" | "beta") => marker === "alpha" ? "approval_pattern" : "blocker_pattern";
const projected = (key: "insights" | "patterns") => ({
  success: true, data: { [key]: [{
    patternType: markerPattern("alpha"), scopeType: "WORKSPACE", confidence: 50, evidenceCount: 1,
    lastDetectedAt: detected.toISOString(),
  }] },
});

const suggestionTime = (marker: "alpha" | "beta") => marker === "alpha" ? detected : new Date("2026-10-02T00:00:00Z");
const projectedSuggestion = (suggestionType: string) => ({
  success: true, data: { suggestions: [{
    suggestionType, status: "OPEN", createdAt: detected.toISOString(), updatedAt: detected.toISOString(),
  }], hasMore: false },
});

describeOperatorReadRoutes("operator terminal on the evolution read routes", {
  website: { getCurrentWorkspaceSession: vi.mocked(getCurrentWorkspaceSession) },
  // MEMBER does not hold the insight capability these routes check.
  refusedRole: WorkspaceRole.MEMBER,
  async seed(workspaceId, marker, suffix) {
    await db.patternFact.create({ data: {
      workspaceId, fingerprint: `pattern-${marker}-${suffix}`, scopeType: "WORKSPACE", patternType: markerPattern(marker), lastDetectedAt: detected,
      patternKey: "fixture", patternValue: "fixture", title: `Pattern ${marker}`, summary: `Pattern ${marker}`,
    } });
    await db.skillSuggestion.create({ data: {
      workspaceId, fingerprint: `skill-${marker}-${suffix}`, candidateSkillKey: "fixture", candidateSkillName: "Fixture",
      candidateCategory: "fixture", candidateBoundary: "fixture", candidateEffectMode: "fixture", candidateDefaultSurface: "fixture",
      title: `Skill ${marker}`, reason: "fixture", candidateSpecJson: "{}", nonCommitmentNote: "fixture",
      createdAt: suggestionTime(marker), updatedAt: suggestionTime(marker),
    } });
    await db.strategySuggestion.create({ data: {
      workspaceId, fingerprint: `strategy-${marker}-${suffix}`, suggestionType: "POLICY_MODE_CHANGE", targetPolicyKey: "fixture",
      title: `Strategy ${marker}`, reason: "fixture", createdAt: suggestionTime(marker), updatedAt: suggestionTime(marker),
    } });
    return null;
  },
  routes: [
    { key: "evolution/insights:GET", capability: "platform.evolution-insights.list", path: () => "/api/evolution/insights?limit=4",
      get: (request) => insightsRoute(request), reached: vi.mocked(getEvolutionInsights),
      terminalReached: vi.mocked(readTerminalEvolutionPatterns), terminal: () => projected("insights"),
      shows: markerPattern, withheld: (marker) => [`Pattern ${marker}`] },
    { key: "evolution/patterns:GET", capability: "platform.evolution-patterns.list", path: () => "/api/evolution/patterns?limit=12",
      get: (request) => patternsRoute(request), reached: vi.mocked(getActivePatternFacts),
      terminalReached: vi.mocked(readTerminalEvolutionPatterns), terminal: () => projected("patterns"),
      shows: markerPattern, withheld: (marker) => [`Pattern ${marker}`] },
    { key: "evolution/skill-suggestions:GET", capability: "platform.skill-suggestion.list", path: () => "/api/evolution/skill-suggestions",
      get: (request) => skillSuggestionsRoute(request), reached: vi.mocked(listSkillSuggestions),
      terminalReached: vi.mocked(readTerminalSuggestions), terminal: () => projectedSuggestion("NEW_SKILL_CANDIDATE"),
      shows: (marker) => suggestionTime(marker).toISOString(), withheld: (marker) => [`Skill ${marker}`] },
    { key: "evolution/strategy-suggestions:GET", capability: "platform.strategy-suggestion.list", path: () => "/api/evolution/strategy-suggestions",
      get: (request) => strategySuggestionsRoute(request), reached: vi.mocked(listStrategySuggestions),
      terminalReached: vi.mocked(readTerminalSuggestions), terminal: () => projectedSuggestion("POLICY_MODE_CHANGE"),
      shows: (marker) => suggestionTime(marker).toISOString(), withheld: (marker) => [`Strategy ${marker}`] },
  ],
});

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
(databaseUrl ? describe.sequential : describe.skip)("terminal evolution row boundaries", () => {
  it("projects only active allowed rows, validates parameters, and requires a successful read audit", async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    const keys = ["evolution/insights:GET", "evolution/patterns:GET"];
    const capabilities = ["platform.evolution-insights.list", "platform.evolution-patterns.list"];
    enableBusinessActionChannel(keys);
    try {
      const suffix = randomUUID();
      const workspaceId = await createBusinessWorkspace("evolution-" + suffix, capabilities);
      const otherWorkspaceId = await createBusinessWorkspace("evolution-other-" + suffix, capabilities);
      const now = await databaseNow();
      const reader = await addBusinessMember(workspaceId, `evolution-reader-${suffix}@example.test`, WorkspaceRole.OPERATOR, now);
      const approver = await addBusinessMember(workspaceId, `evolution-approver-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
      const token = await claimBusinessAccessToken(reader, approver, capabilities, now);
      const marker = "private-evidence-" + suffix;
      await db.patternFact.createMany({ data: [
        { workspaceId, scopeType: "WORKSPACE", confidence: 70 },
        { workspaceId, scopeType: "TEAM", confidence: 71, scopeId: "private-team" },
        { workspaceId, scopeType: "USER", confidence: 72, scopeId: reader.actor.userId },
        { workspaceId, scopeType: "USER", confidence: 73, scopeId: approver.actor.userId },
        { workspaceId, scopeType: "WORKSPACE", confidence: 74, status: "INACTIVE" },
        { workspaceId: otherWorkspaceId, scopeType: "WORKSPACE", confidence: 75 },
        { workspaceId, scopeType: "WORKSPACE", confidence: 76, patternType: marker },
      ].map((row, i) => ({
        patternType: "approval_pattern", patternKey: marker, patternValue: marker, fingerprint: `${marker}-${i}`,
        lastDetectedAt: detected, title: marker, summary: marker, evidenceSnapshot: JSON.stringify({ secret: marker }), ...row,
      })) });
      const reads = () => db.auditLog.findMany({ where: { workspaceId, targetId: token.connectionId,
        actionType: "BUSINESS_ACTION_READ_SUCCEEDED" }, select: { payload: true } });
      const get = (name: "patterns" | "insights", query = "") =>
        (name === "patterns" ? patternsRoute : insightsRoute)(businessRequest(
          `https://site.example.test/api/evolution/${name}${query}`, token.accessToken));
      const shape = (scopeType: string, confidence: number) => ({ scopeType, confidence, patternType: "approval_pattern",
        evidenceCount: 1, lastDetectedAt: detected.toISOString() });
      expect(await reads()).toHaveLength(0);
      for (const query of ["?userId=other", "?userScoped=true", "?limit=51", "?limit=0", "?limit=1.5", "?limit=1&limit=2", "?scope=TEAM"]) {
        for (const name of ["patterns", "insights"] as const) {
          const response = await get(name, query);
          expect([response.status, response.headers.get("cache-control"), await response.json()])
            .toEqual([400, "no-store", { error: { code: "invalid_query" } }]);
        }
      }
      expect(await reads()).toHaveLength(0);
      for (const [name, expected] of [
        ["patterns", [shape("TEAM", 71), shape("WORKSPACE", 70)]],
        ["insights", [shape("USER", 72), shape("TEAM", 71), shape("WORKSPACE", 70)]],
      ] as const) {
        const response = await get(name);
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual({ success: true, data: { [name]: expected } });
      }
      const committed = await reads();
      expect(committed.map(({ payload }) => JSON.parse(payload!))).toEqual(expect.arrayContaining(keys.map((route, i) =>
        ({ route, capability: capabilities[i] }))));
      expect(committed).toHaveLength(2);
      const limited = await get("insights", "?limit=1");
      expect(await limited.json()).toEqual({ success: true, data: { insights: [shape("USER", 72)] } });
      vi.mocked(writeAuditLog).mockRejectedValueOnce(new Error("Synthetic read audit failure"));
      const failed = await get("patterns");
      expect([failed.status, failed.headers.get("cache-control"), await failed.json()])
        .toEqual([503, "no-store", { error: { code: "temporarily_unavailable" } }]);
      expect(await reads()).toHaveLength(3);
      expect(await db.patternFact.count({ where: { workspaceId } })).toBe(6);
    } finally {
      vi.unstubAllEnvs();
      await db.$disconnect();
    }
  });
});

(databaseUrl ? describe.sequential : describe.skip)("terminal suggestion list bounds", () => {
  it.each([
    { kind: "skill", route: skillSuggestionsRoute, types: ["NEW_SKILL_CANDIDATE"] },
    { kind: "strategy", route: strategySuggestionsRoute, types: ["POLICY_MODE_CHANGE", "RISK_WEIGHT_CHANGE"] },
  ] as const)("returns the latest six open $kind suggestions and closes unknown types", async ({ kind, route, types }) => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    const key = `evolution/${kind}-suggestions:GET`;
    const capability = `platform.${kind}-suggestion.list`;
    enableBusinessActionChannel([key]);
    try {
      const suffix = randomUUID();
      const workspaceId = await createBusinessWorkspace(`suggestion-${suffix}`, [capability]);
      const now = await databaseNow();
      const owner = await addBusinessMember(workspaceId, `suggestion-owner-${suffix}@example.test`, WorkspaceRole.OWNER, now);
      const admin = await addBusinessMember(workspaceId, `suggestion-admin-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
      const token = await claimBusinessAccessToken(owner, admin, [capability], now);
      const auditCount = () => db.auditLog.count({ where: {
        workspaceId, targetId: token.connectionId, actionType: "BUSINESS_ACTION_READ_SUCCEEDED",
      } });
      const get = (query = "") => route(businessRequest(`https://site.example.test/api/evolution/${kind}-suggestions${query}`, token.accessToken));
      expect(await (await get()).json()).toEqual({ success: true, data: { suggestions: [], hasMore: false } });
      for (const query of ["?status=OPEN", "?workspaceId=other", "?limit=7"]) {
        const response = await get(query);
        expect([response.status, response.headers.get("cache-control"), await response.json()])
          .toEqual([400, "no-store", { error: { code: "invalid_query" } }]);
      }
      expect(await auditCount()).toBe(1);
      const time = (index: number) => new Date(detected.getTime() + index * 1000);
      const insert = (index: number, status = "OPEN", suggestionType: string = types[index % types.length]!) => {
        const marker = "private-suggestion-" + suffix;
        const data = { workspaceId, fingerprint: `${marker}-${index}`, title: marker, reason: marker,
          evidenceSnapshot: marker, suggestionType, status, createdAt: time(index), updatedAt: time(index + 10) };
        return kind === "skill"
          ? db.skillSuggestion.create({ data: { ...data, candidateSkillKey: marker, candidateSkillName: marker,
            candidateCategory: marker, candidateBoundary: marker, candidateEffectMode: marker, candidateDefaultSurface: marker,
            candidateSpecJson: marker, nonCommitmentNote: marker } })
          : db.strategySuggestion.create({ data: { ...data, targetPolicyKey: marker, suggestedValue: marker } });
      };
      for (let index = 0; index < 7; index++) await insert(index);
      await insert(7, "ACCEPTED");
      const response = await get();
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({ success: true, data: {
        suggestions: [6, 5, 4, 3, 2, 1].map((index) => ({
          suggestionType: types[index % types.length], status: "OPEN",
          createdAt: time(index).toISOString(), updatedAt: time(index + 10).toISOString(),
        })),
        hasMore: true,
      } });
      expect(await auditCount()).toBe(2);
      await insert(8, "OPEN", "private-unknown-type");
      const unknown = await get();
      expect([unknown.status, unknown.headers.get("cache-control"), await unknown.json()])
        .toEqual([503, "no-store", { error: { code: "temporarily_unavailable" } }]);
      expect(await auditCount()).toBe(2);
    } finally {
      vi.unstubAllEnvs();
      await db.$disconnect();
    }
  });
});
