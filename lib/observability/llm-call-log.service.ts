import { db } from "@/lib/db";
import { detectPIIInOutput } from "@/lib/llm/output-pii-scrubber";
import { trimText } from "@/lib/utils";

type RecordLLMCallInput = {
  workspaceId: string;
  userId?: string | null;
  provider: string;
  model: string;
  modelVersion?: string | null;
  modelRole?: string | null;
  taskType: string;
  promptKey?: string | null;
  promptVersion: string;
  budgetTier?: string | null;
  outputMode?: string | null;
  inputSummary?: string | null;
  outputSummary?: string | null;
  // Nullable on purpose, and `null` is not the same statement as omitting the
  // field: `null` records "the provider did not report a usable count for this
  // call", which a consumer of the ledger must be able to tell apart from a
  // measured 0. Writing 0 for a missing count is exactly the defect this
  // distinction exists to prevent.
  tokenUsagePrompt?: number | null;
  tokenUsageCompletion?: number | null;
  latencyMs?: number;
  success: boolean;
  fallbackReason?: string | null;
  errorMessage?: string | null;
};

export async function recordLLMCall(input: RecordLLMCallInput) {
  const workspace = await db.workspace.findUnique({
    where: { id: input.workspaceId },
    select: { id: true },
  });
  if (!workspace) {
    return null;
  }

  return db.lLMCallLog.create({
    data: {
      workspaceId: input.workspaceId,
      userId: input.userId ?? undefined,
      provider: input.provider,
      model: input.model,
      modelVersion: trimNullable(input.modelVersion),
      modelRole: trimNullable(input.modelRole),
      taskType: input.taskType,
      promptKey: trimNullable(input.promptKey),
      promptVersion: input.promptVersion,
      budgetTier: trimNullable(input.budgetTier),
      outputMode: trimNullable(input.outputMode),
      inputSummary: trimNullable(input.inputSummary),
      outputSummary: sanitizeLLMCallOutputSummary({
        taskType: input.taskType,
        outputSummary: input.outputSummary,
      }),
      tokenUsagePrompt: input.tokenUsagePrompt,
      tokenUsageCompletion: input.tokenUsageCompletion,
      latencyMs: input.latencyMs,
      success: input.success,
      fallbackReason: trimNullable(input.fallbackReason),
      errorMessage: trimNullable(input.errorMessage),
    },
  });
}

export function sanitizeLLMCallOutputSummary(input: {
  taskType: string;
  outputSummary?: string | null;
}) {
  const summary = input.outputSummary?.trim();
  if (!summary) {
    return null;
  }

  const piiResult = detectPIIInOutput(summary);
  const piiTypes = [...new Set(piiResult.hits.map((hit) => hit.type))];

  if (input.taskType === "AUDIO_TRANSCRIPTION") {
    const piiNote = piiTypes.length > 0 ? `；检测到 PII 模式：${piiTypes.join(", ")}` : "";
    return trimText(
      `ASR 转写完成（${summary.length} 字）${piiNote}；原文未落库。`,
      240,
    );
  }

  const piiNote = piiTypes.length > 0 ? `；检测到 PII 模式：${piiTypes.join(", ")}` : "";
  return trimText(
    `LLM 输出完成（${summary.length} 字）${piiNote}；原文未落库。`,
    240,
  );
}

export async function getRecentLLMCallLogs(workspaceId: string, limit = 20) {
  return db.lLMCallLog.findMany({
    where: { workspaceId },
    include: {
      user: { select: { id: true, name: true } },
    },
    orderBy: { createdAt: "desc" },
    take: limit,
  });
}

function trimNullable(value?: string | null) {
  if (!value) return null;
  return trimText(value, 240);
}
