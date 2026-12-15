import { randomUUID } from "node:crypto";
import { WorkspaceRole } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

// Count reads while exercising the real queries and workspace authorization.
vi.mock("@/lib/auth/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/session")>();
  return { ...actual, getCurrentWorkspaceSession: vi.fn(actual.getCurrentWorkspaceSession) };
});
vi.mock("@/lib/observability/llm-metrics.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/observability/llm-metrics.service")>();
  return { ...actual, getLLMOverview: vi.fn(actual.getLLMOverview), getTerminalLLMOverview: vi.fn(actual.getTerminalLLMOverview) };
});
vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return { ...actual, writeAuditLog: vi.fn(actual.writeAuditLog) };
});

import { GET as llmLogsRoute } from "@/app/api/llm/logs/route";
import { writeAuditLog } from "@/lib/audit";
import { getCurrentWorkspaceSession } from "@/lib/auth/session";
import { db } from "@/lib/db";
import { getLLMOverview, getTerminalLLMOverview } from "@/lib/observability/llm-metrics.service";
import { addBusinessMember, businessRequest, claimBusinessAccessToken, createBusinessWorkspace, databaseNow, enableBusinessActionChannel } from "./business-action.mysql-test-fixtures";
import { describeOperatorReadRoutes } from "./business-action-read-routes.mysql-test-harness";

const route = "llm/logs:GET";
const capability = "platform.llm-log.list";
const stamp = new Date(Date.now() - 60_000);
const usage = (marker: "alpha" | "beta") => marker === "alpha" ? 101 : 203;

describeOperatorReadRoutes("operator terminal on the LLM call log read route", {
  website: { getCurrentWorkspaceSession: vi.mocked(getCurrentWorkspaceSession) },
  readerRole: WorkspaceRole.ADMIN,
  refusedRole: WorkspaceRole.BILLING_ADMIN,
  async seed(workspaceId, marker, suffix) {
    const caller = await db.user.create({ data: { name: `Caller ${marker}`, email: `llm-log-${marker}-${suffix}@example.test` } });
    await db.lLMCallLog.create({ data: {
      workspaceId, userId: caller.id, provider: `provider-${marker}`, model: `model-${marker}`, taskType: `task-${marker}`,
      promptKey: `prompt-${marker}`, promptVersion: "v1", tokenUsagePrompt: usage(marker), createdAt: stamp,
      inputSummary: `Input ${marker}`, outputSummary: `Output ${marker}`, errorMessage: `Error ${marker}`,
    } });
    return null;
  },
  routes: [{ key: route, capability, path: () => "/api/llm/logs?days=7", get: llmLogsRoute,
    reached: vi.mocked(getLLMOverview), terminalReached: vi.mocked(getTerminalLLMOverview),
    shows: (marker) => `"totalPromptTokens":${usage(marker)}`,
    withheld: (marker) => [`Caller ${marker}`, `Input ${marker}`, `Output ${marker}`, `Error ${marker}`,
      `provider-${marker}`, `model-${marker}`, `task-${marker}`, `prompt-${marker}`],
    terminal: () => ({ success: true, data: {
      totalCalls: 1, successCount: 1, fallbackCount: 0, averageLatencyMs: 0,
      totalPromptTokens: 101, totalCompletionTokens: 0,
      recentLogs: [{ createdAt: stamp.toISOString(), success: true, latencyMs: null, tokenUsagePrompt: 101, tokenUsageCompletion: null }],
    } }),
  }],
});

const databaseUrl = process.env.MEMBER_MCP_DATABASE_URL;
(databaseUrl ? describe.sequential : describe.skip)("terminal LLM call log limits", () => {
  it("reads just the caller's bounded window and fails closed on query or audit errors", async () => {
    if (process.env.DATABASE_URL !== databaseUrl) throw new Error("Use the isolated fixture database.");
    enableBusinessActionChannel([route]);
    try {
      const suffix = randomUUID();
      const workspaceId = await createBusinessWorkspace("llm-log-" + suffix, [capability]);
      const otherWorkspaceId = await createBusinessWorkspace("llm-log-other-" + suffix, [capability]);
      const now = await databaseNow();
      const reader = await addBusinessMember(workspaceId, `reader-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
      const approver = await addBusinessMember(workspaceId, `approver-${suffix}@example.test`, WorkspaceRole.ADMIN, now);
      const token = await claimBusinessAccessToken(reader, approver, [capability], now);
      const get = (query = "") => llmLogsRoute(businessRequest("https://site.example.test/api/llm/logs" + query, token.accessToken));
      const audits = () => db.auditLog.findMany({ where: { workspaceId, targetId: token.connectionId,
        actionType: "BUSINESS_ACTION_READ_SUCCEEDED" }, select: { payload: true, userId: true } });

      expect(await audits()).toEqual([]);
      for (const query of ["?days=", "?days=0", "?days=-1", "?days=1.5", "?days=01", "?days=1e2", "?days=366",
        "?days=7&days=8", "?workspaceId=" + otherWorkspaceId]) {
        const invalid = await get(query);
        expect([invalid.status, invalid.headers.get("cache-control"), await invalid.json()])
          .toEqual([400, "no-store", { error: { code: "invalid_query" } }]);
      }
      expect(await audits()).toEqual([]);
      const createdAt = new Date(now.getTime() - 60_000);
      const sensitive = "sensitive-" + suffix;
      const baseLog = {
        provider: sensitive, model: sensitive, taskType: sensitive, promptKey: sensitive, promptVersion: sensitive,
        inputSummary: sensitive, outputSummary: sensitive, fallbackReason: sensitive, errorMessage: sensitive,
      };
      await db.lLMCallLog.createMany({ data: [
        { ...baseLog, workspaceId, createdAt: new Date(now.getTime() - 8 * 86_400_000), tokenUsagePrompt: 20_000 },
        { ...baseLog, workspaceId: otherWorkspaceId, createdAt: now, tokenUsagePrompt: 30_000 },
      ] });
      const empty = await get();
      expect([empty.status, empty.headers.get("cache-control"), await empty.json()]).toEqual([200, "no-store", {
        success: true, data: { totalCalls: 0, successCount: 0, fallbackCount: 0, averageLatencyMs: 0,
          totalPromptTokens: 0, totalCompletionTokens: 0, recentLogs: [] },
      }]);

      await db.lLMCallLog.createMany({ data: [
        ...Array.from({ length: 82 }, (_, index) => ({
          ...baseLog,
          id: `log-${suffix}-${String(index).padStart(2, "0")}`, workspaceId, createdAt,
          userId: reader.actor.userId, success: index !== 79, latencyMs: index === 81 ? null : index === 79 ? 999 : 12,
          tokenUsagePrompt: index >= 2 ? index : 10_000, tokenUsageCompletion: index === 81 ? null : 2,
        })),
      ] });

      const projected = {
        success: true, data: { totalCalls: 80, successCount: 79, fallbackCount: 1, averageLatencyMs: 12,
          totalPromptTokens: 3320, totalCompletionTokens: 158,
          recentLogs: Array.from({ length: 16 }, (_, index) => {
            const value = 81 - index;
            return { createdAt: createdAt.toISOString(), success: value !== 79,
              latencyMs: value === 81 ? null : value === 79 ? 999 : 12,
              tokenUsagePrompt: value, tokenUsageCompletion: value === 81 ? null : 2 };
          }),
        },
      };
      for (const query of ["", "?days=7", "?days=1"]) {
        const result = await get(query);
        expect([result.status, result.headers.get("cache-control"), await result.json()]).toEqual([200, "no-store", projected]);
      }
      const expectedAudit = { userId: reader.actor.userId, payload: { route, capability } };
      expect((await audits()).map(({ payload, ...row }) => ({ ...row, payload: JSON.parse(payload ?? "null") })))
        .toEqual(Array.from({ length: 4 }, () => expectedAudit));

      vi.mocked(writeAuditLog).mockRejectedValueOnce(new Error(sensitive));
      const refused = await get();
      expect([refused.status, refused.headers.get("cache-control"), await refused.json()])
        .toEqual([503, "no-store", { error: { code: "temporarily_unavailable" } }]);
      expect(await audits()).toHaveLength(4);

      await db.membership.update({ where: { id: reader.membershipId }, data: { role: WorkspaceRole.OWNER } });
      expect((await get()).status).toBe(200);
      await db.membership.update({ where: { id: reader.membershipId }, data: { role: WorkspaceRole.OPERATOR } });
      const downgraded = await get();
      expect([downgraded.status, downgraded.headers.get("cache-control"), await downgraded.json()])
        .toEqual([403, "no-store", { error: { code: "route_not_allowed" } }]);
      expect(await audits()).toHaveLength(5);
    } finally {
      vi.unstubAllEnvs();
      await db.$disconnect();
    }
  });
});
