import { vi } from "vitest";

// Call counters around the real session functions and code the handlers run
// once past the entry. These routes write an analytics event per read; the
// harness asserts the terminal writes the same event rows as the website.
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, requireCurrentUser: vi.fn(actual.requireCurrentUser), getCurrentWorkspace: vi.fn(actual.getCurrentWorkspace) };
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
  return { ...actual, getRecommendationExplanation: vi.fn(actual.getRecommendationExplanation) };
});

import { GET as memoryFactsRoute } from "@/app/api/memory/facts/route";
import { GET as memoryTimelineRoute } from "@/app/api/memory/timeline/route";
import { GET as explanationRoute } from "@/app/api/recommendations/[id]/explanation/route";
import { getCurrentWorkspace, requireCurrentUser } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { getMemoryFacts } from "@/lib/memory/memory-fact.service";
import { parseMemoryTimelineCursor } from "@/lib/memory/query-contract";
import { getRecommendationExplanation } from "@/lib/recommendations/recommendation.service";
import { describeOperatorReadRoutes } from "./business-action-read-routes.mysql-test-harness";

type Seeded = { contactId: string; recommendationId: string };

describeOperatorReadRoutes<Seeded>("operator terminal on the memory and recommendation read routes", {
  website: { requireCurrentUser: vi.mocked(requireCurrentUser), getCurrentWorkspace: vi.mocked(getCurrentWorkspace) },
  async seed(workspaceId, marker) {
    const contact = await db.contact.create({ data: { workspaceId, name: `Contact ${marker}` } });
    const fact = await db.memoryFact.create({ data: {
      workspaceId, objectType: "CONTACT", objectId: contact.id, factType: "NEXT_STEP",
      title: `Fact ${marker}`, content: "fixture", sourceType: "MEETING_NOTE", sourceId: "fixture",
    } });
    const recommendation = await db.recommendationLog.create({ data: {
      workspaceId, objectType: "CONTACT", objectId: contact.id, actionType: "CREATE_TASK", title: `Recommendation ${marker}`,
      description: "fixture", policyResult: "SUGGEST_ONLY", explanation: "fixture", supportingFactIds: JSON.stringify([fact.id]),
    } });
    return { contactId: contact.id, recommendationId: recommendation.id };
  },
  routes: [
    { key: "memory/facts:GET", capability: "platform.memory-fact.list",
      path: ({ contactId }) => `/api/memory/facts?objectType=CONTACT&objectId=${contactId}`,
      get: (request) => memoryFactsRoute(request), reached: vi.mocked(getMemoryFacts) },
    { key: "memory/timeline:GET", capability: "platform.memory.timeline",
      // A search also writes its second event.
      path: ({ contactId }) => `/api/memory/timeline?objectType=CONTACT&objectId=${contactId}&query=Fact`,
      get: (request) => memoryTimelineRoute(request), reached: vi.mocked(parseMemoryTimelineCursor) },
    { key: "recommendations/[id]/explanation:GET", capability: "platform.recommendation.explanation",
      path: ({ recommendationId }) => `/api/recommendations/${recommendationId}/explanation`,
      get: (request, { recommendationId }) => explanationRoute(request, { params: Promise.resolve({ id: recommendationId }) }),
      reached: vi.mocked(getRecommendationExplanation),
      missing: { contactId: "missing-contact", recommendationId: "missing-recommendation" } },
  ],
});
