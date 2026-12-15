import { OpportunityStage, RiskLevel } from "@prisma/client";
import { parseDateValue, parseOpportunityStage, parseOpportunityType, parsePriorityScore } from "@/lib/imports";

export const opportunityCsvErrors = ["missing_title", "invalid_type", "invalid_stage", "invalid_due_date", "invalid_priority"] as const;

export function readOpportunityCsvRow(fields: Record<string, string>) {
  const type = parseOpportunityType(fields.type);
  const stage = parseOpportunityStage(fields.stage);
  const dueDate = parseDateValue(fields.dueDate);
  const priorityScore = parsePriorityScore(fields.priority);
  if (!fields.title) return { error: "missing_title" } as const;
  if (!type) return { error: "invalid_type" } as const;
  if (!stage) return { error: "invalid_stage" } as const;
  if (fields.dueDate && !dueDate) return { error: "invalid_due_date" } as const;
  if (!Number.isSafeInteger(priorityScore) || priorityScore > 2147483647) return { error: "invalid_priority" } as const;
  return {
    values: {
      title: fields.title, type, stage, dueDate, priorityScore,
      nextAction: fields.nextAction || "导入后待补齐下一步动作",
      riskLevel: stage === OpportunityStage.LOST ? RiskLevel.HIGH : RiskLevel.MEDIUM,
    },
  } as const;
}
