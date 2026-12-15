import type { MemoryRetrievalPackSurfaceTrace } from "@/lib/memory/retrieval-pack-adapter";

export type BriefingPayload = {
  summary: string;
  recentFacts: Array<Record<string, unknown>>;
  openCommitments: Array<Record<string, unknown>>;
  activeBlockers: Array<Record<string, unknown>>;
  recommendedQuestions: string[];
  recommendedNextSteps: string[];
  recentMeetings: Array<Record<string, unknown>>;
  recentThreads: Array<Record<string, unknown>>;
  retrievalPackTrace?: MemoryRetrievalPackSurfaceTrace | null;
  generationMode?: string;
  llmMeta?: Record<string, unknown>;
};

type BriefingOutput = {
  summary: string;
  recommendedQuestions: string[];
  recommendedNextSteps: string[];
  importantFactHighlights: string[];
};

export function ruleBriefingOutput(payload: BriefingPayload): BriefingOutput {
  return {
    summary: payload.summary,
    recommendedQuestions: payload.recommendedQuestions,
    recommendedNextSteps: payload.recommendedNextSteps,
    importantFactHighlights: payload.recentFacts.map(item => String(item.content ?? item.title ?? "")).slice(0, 3),
  };
}

export function mergeBriefingOutput(base: BriefingPayload, output: BriefingOutput): BriefingPayload {
  return {
    ...base,
    summary: output.summary || base.summary,
    recommendedQuestions: output.recommendedQuestions?.length ? output.recommendedQuestions.slice(0, 4) : base.recommendedQuestions,
    recommendedNextSteps: output.recommendedNextSteps?.length ? output.recommendedNextSteps.slice(0, 4) : base.recommendedNextSteps,
    recentFacts: output.importantFactHighlights?.length
      ? output.importantFactHighlights.slice(0, 4).map((item, index) => ({
          id: `llm-highlight-${index + 1}`, title: item, content: item, confidence: 88,
        }))
      : base.recentFacts,
  };
}
