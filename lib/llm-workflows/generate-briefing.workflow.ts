import { ObjectType } from "@prisma/client";
import { z } from "zod";
import { buildBriefingPrompt, briefingSchema, llmPromptVersions } from "@/lib/llm/prompt-registry";
import { executeLLMTask } from "@/lib/llm/provider-registry";
import { mergeBriefingOutput, ruleBriefingOutput, type BriefingPayload } from "@/lib/memory/briefing-content";
import { LlmOutputSchemaError, parseLlmJsonOrThrow } from "@/lib/llm/output-parse-error";

const acceptedBriefingSchema = z.object({
  summary: z.string(), recommendedQuestions: z.array(z.string()),
  recommendedNextSteps: z.array(z.string()), importantFactHighlights: z.array(z.string()),
}).strict();

type BriefingWorkflowInput = {
  workspaceId: string;
  userId?: string | null;
  objectType: ObjectType;
  objectLabel: string;
  currentStage?: string | null;
  fallbackPayload: BriefingPayload;
  ordinaryOperationId?: string;
};

export async function generateBriefingWithLLM(input: BriefingWorkflowInput) {
  const prompt = buildBriefingPrompt({
    objectType: input.objectType,
    objectLabel: input.objectLabel,
    currentStage: input.currentStage,
    recentFacts: input.fallbackPayload.recentFacts.map((item) => String(item.content ?? item.title ?? "")),
    openCommitments: input.fallbackPayload.openCommitments.map((item) => String(item.title ?? "")),
    activeBlockers: input.fallbackPayload.activeBlockers.map((item) => String(item.title ?? "")),
    recentMeetings: input.fallbackPayload.recentMeetings.map((item) => String(item.title ?? "")),
    recentThreads: input.fallbackPayload.recentThreads.map((item) => String(item.subject ?? "")),
  });

  const result = await executeLLMTask<{
    summary: string;
    recommendedQuestions: string[];
    recommendedNextSteps: string[];
    importantFactHighlights: string[];
  }>({
    workspaceId: input.workspaceId,
    userId: input.userId,
    taskType: taskTypeForObject(input.objectType),
    promptKey: prompt.promptKey,
    promptVersion: llmPromptVersions.briefing,
    systemPrompt: prompt.systemPrompt,
    userPrompt: prompt.userPrompt,
    inputSummary: `${input.objectLabel} 的简报生成`,
    outputMode: "json",
    jsonSchema: briefingSchema,
    fallbackOutput: ruleBriefingOutput(input.fallbackPayload),
    ordinaryOperationId: input.ordinaryOperationId,
    parseOutput: (rawText) => {
      const parsed = parseLlmJsonOrThrow<{
        summary: string;
        recommendedQuestions: string[];
        recommendedNextSteps: string[];
        importantFactHighlights: string[];
      }>(rawText);
      if (!input.ordinaryOperationId) return parsed;
      const accepted = acceptedBriefingSchema.safeParse(parsed);
      if (!accepted.success) throw new LlmOutputSchemaError("briefing_output_schema_invalid");
      return accepted.data;
    },
  });

  const payload: BriefingPayload = {
    ...mergeBriefingOutput(input.fallbackPayload, result.output),
    generationMode: result.fallbackUsed ? "fallback" : "llm_enhanced",
    llmMeta: {
      provider: result.provider,
      model: result.model,
      modelVersion: result.modelVersion,
      modelRole: result.modelRole,
      promptKey: result.promptKey,
      promptVersion: result.promptVersion,
      success: result.success,
      fallbackUsed: result.fallbackUsed,
      fallbackReason: result.fallbackReason,
      latencyMs: result.latencyMs,
    },
  };

  return {
    ...result,
    output: payload,
  };
}

function taskTypeForObject(objectType: ObjectType) {
  switch (objectType) {
    case ObjectType.CONTACT:
      return "CONTACT_BRIEFING" as const;
    case ObjectType.COMPANY:
      return "COMPANY_BRIEFING" as const;
    case ObjectType.OPPORTUNITY:
      return "OPPORTUNITY_BRIEFING" as const;
    case ObjectType.MEETING:
    default:
      return "MEETING_BRIEFING" as const;
  }
}
