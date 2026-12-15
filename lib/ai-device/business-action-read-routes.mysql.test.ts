import { WorkspaceRole } from "@prisma/client";
import { vi } from "vitest";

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

import { GET as insightsRoute } from "@/app/api/evolution/insights/route";
import { GET as patternsRoute } from "@/app/api/evolution/patterns/route";
import { GET as skillSuggestionsRoute } from "@/app/api/evolution/skill-suggestions/route";
import { GET as strategySuggestionsRoute } from "@/app/api/evolution/strategy-suggestions/route";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { getActivePatternFacts, getEvolutionInsights } from "@/lib/evolution/evolution-insights.service";
import { listSkillSuggestions } from "@/lib/evolution/skill-suggestion.service";
import { listStrategySuggestions } from "@/lib/evolution/strategy-suggestion.service";
import { describeOperatorReadRoutes } from "./business-action-read-routes.mysql-test-harness";

describeOperatorReadRoutes("operator terminal on the evolution read routes", {
  website: { getCurrentWorkspaceSession: vi.mocked(getCurrentWorkspaceSession) },
  // MEMBER does not hold the insight capability these routes check.
  refusedRole: WorkspaceRole.MEMBER,
  async seed(workspaceId, marker, suffix) {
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
    return null;
  },
  routes: [
    { key: "evolution/insights:GET", capability: "platform.evolution-insights.list", path: () => "/api/evolution/insights?limit=4",
      get: (request) => insightsRoute(request), reached: vi.mocked(getEvolutionInsights) },
    { key: "evolution/patterns:GET", capability: "platform.evolution-patterns.list", path: () => "/api/evolution/patterns?limit=12",
      get: (request) => patternsRoute(request), reached: vi.mocked(getActivePatternFacts) },
    { key: "evolution/skill-suggestions:GET", capability: "platform.skill-suggestion.list", path: () => "/api/evolution/skill-suggestions",
      get: (request) => skillSuggestionsRoute(request), reached: vi.mocked(listSkillSuggestions) },
    { key: "evolution/strategy-suggestions:GET", capability: "platform.strategy-suggestion.list", path: () => "/api/evolution/strategy-suggestions",
      get: (request) => strategySuggestionsRoute(request), reached: vi.mocked(listStrategySuggestions) },
  ],
});
