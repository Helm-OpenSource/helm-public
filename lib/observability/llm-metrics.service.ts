import { db } from "@/lib/db";

/**
 * Call totals for the window. The calls themselves (who called, with what
 * input) are listed only when `recentLogs` is set; callers set it for viewers
 * who may read them.
 */
export async function getLLMOverview(workspaceId: string, since: Date | undefined, options: { recentLogs: boolean }) {
  const where = { workspaceId, ...(since ? { createdAt: { gte: since } } : {}) };
  const orderBy = [{ createdAt: "desc" as const }];
  const [logs, recentLogs] = await Promise.all([
    db.lLMCallLog.findMany({
      where,
      select: {
        provider: true, model: true, taskType: true, promptKey: true, promptVersion: true, success: true,
        latencyMs: true, fallbackReason: true, tokenUsagePrompt: true, tokenUsageCompletion: true,
      },
      orderBy,
      take: 80,
    }),
    options.recentLogs
      ? db.lLMCallLog.findMany({ where, include: { user: { select: { id: true, name: true } } }, orderBy, take: 16 })
      : null,
  ]);

  const taskBreakdown = Object.entries(
    logs.reduce<Record<string, number>>((acc, item) => {
      acc[item.taskType] = (acc[item.taskType] ?? 0) + 1;
      return acc;
    }, {}),
  )
    .map(([taskType, count]) => ({ taskType, count }))
    .sort((left, right) => right.count - left.count)
    .slice(0, 8);

  const promptBreakdown = Object.entries(
    logs.reduce<Record<string, number>>((acc, item) => {
      const key = item.promptKey ? `${item.promptKey}@${item.promptVersion}` : item.promptVersion;
      acc[key] = (acc[key] ?? 0) + 1;
      return acc;
    }, {}),
  )
    .map(([promptKey, count]) => ({ promptKey, count }))
    .sort((left, right) => right.count - left.count)
    .slice(0, 8);

  const fallbackBreakdown = Object.entries(
    logs.reduce<Record<string, number>>((acc, item) => {
      if (!item.fallbackReason) return acc;
      acc[item.fallbackReason] = (acc[item.fallbackReason] ?? 0) + 1;
      return acc;
    }, {}),
  )
    .map(([reason, count]) => ({ reason, count }))
    .sort((left, right) => right.count - left.count)
    .slice(0, 8);

  const providerBreakdown = Object.entries(
    logs.reduce<Record<string, number>>((acc, item) => {
      const key = `${item.provider}:${item.model}`;
      acc[key] = (acc[key] ?? 0) + 1;
      return acc;
    }, {}),
  )
    .map(([providerModel, count]) => ({ providerModel, count }))
    .sort((left, right) => right.count - left.count)
    .slice(0, 8);

  return {
    ...summarizeLLMCalls(logs),
    taskBreakdown,
    promptBreakdown,
    fallbackBreakdown,
    providerBreakdown,
    recentLogs,
  };
}

type LLMCallMetrics = {
  success: boolean;
  latencyMs: number | null;
  tokenUsagePrompt: number | null;
  tokenUsageCompletion: number | null;
};

function summarizeLLMCalls(logs: readonly LLMCallMetrics[]) {
  const totalPromptTokens = logs.reduce((sum, item) => sum + (item.tokenUsagePrompt ?? 0), 0);
  const totalCompletionTokens = logs.reduce((sum, item) => sum + (item.tokenUsageCompletion ?? 0), 0);
  const successfulLogs = logs.filter((item) => item.success);
  const averageLatencyMs = successfulLogs.length
    ? Math.round(successfulLogs.reduce((sum, item) => sum + (item.latencyMs ?? 0), 0) / successfulLogs.length)
    : 0;

  return {
    totalCalls: logs.length,
    successCount: successfulLogs.length,
    fallbackCount: logs.length - successfulLogs.length,
    averageLatencyMs,
    totalPromptTokens,
    totalCompletionTokens,
  };
}

/** The terminal receives only numeric metrics and the time and result of a call. */
export async function getTerminalLLMOverview(workspaceId: string, since: Date) {
  const logs = await db.lLMCallLog.findMany({
    where: { workspaceId, createdAt: { gte: since } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { createdAt: true, success: true, latencyMs: true, tokenUsagePrompt: true, tokenUsageCompletion: true },
    take: 80,
  });

  return { ...summarizeLLMCalls(logs), recentLogs: logs.slice(0, 16) };
}
