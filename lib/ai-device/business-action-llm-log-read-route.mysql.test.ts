import { WorkspaceRole } from "@prisma/client";
import { vi } from "vitest";

// Call counters around the real session function and the real read service.
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, getCurrentWorkspaceSession: vi.fn(actual.getCurrentWorkspaceSession) };
});
vi.mock("@/lib/observability/llm-metrics.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/observability/llm-metrics.service")>();
  return { ...actual, getLLMOverview: vi.fn(actual.getLLMOverview) };
});

import { GET as llmLogsRoute } from "@/app/api/llm/logs/route";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { getLLMOverview } from "@/lib/observability/llm-metrics.service";
import { describeOperatorReadRoutes } from "./business-action-read-routes.mysql-test-harness";

// The terminal gets the website's answer: each call's member by ID and name, and its summaries as they are.
describeOperatorReadRoutes<Record<string, never>>("operator terminal on the LLM call log read route", {
  website: { getCurrentWorkspaceSession: vi.mocked(getCurrentWorkspaceSession) },
  // The call log is for workspace admins (canReadWorkspaceActivityRecords); an operator is refused.
  readerRole: WorkspaceRole.ADMIN,
  refusedRole: WorkspaceRole.OPERATOR,
  async seed(workspaceId, marker, suffix) {
    const caller = await db.user.create({ data: { name: `Caller ${marker}`, email: `llm-log-${marker}-${suffix}@example.test` } });
    await db.lLMCallLog.create({ data: {
      workspaceId, userId: caller.id, provider: "fixture", model: "fixture-model", taskType: `task_${marker}`, promptVersion: "v1",
      inputSummary: `Input ${marker}`, outputSummary: `Output ${marker}`,
    } });
    return {};
  },
  routes: [
    { key: "llm/logs:GET", capability: "platform.llm-log.list",
      path: () => "/api/llm/logs?days=7",
      get: (request) => llmLogsRoute(request),
      reached: vi.mocked(getLLMOverview),
      shows: (marker) => `Input ${marker}` },
  ],
});
