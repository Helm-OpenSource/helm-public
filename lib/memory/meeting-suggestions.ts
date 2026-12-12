import { ActionExecutionMode, ActionStatus, ActionType, ActorType, RiskLevel, SourceType, type Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";

export function meetingSuggestionTitle(text: string) {
  // Keep existing stored title matches while avoiding a split surrogate pair.
  return text.length > 26 ? `${text.slice(0, 26).replace(/[\uD800-\uDBFF]$/, "")}...` : text;
}

export async function lockMeetingActionItems(tx: Prisma.TransactionClient, workspaceId: string, meetingId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM Meeting WHERE id = ${meetingId} AND workspaceId = ${workspaceId} FOR UPDATE
  `;
  return rows.length === 1;
}

export class MeetingSuggestionAlreadyRegisteredError extends Error {
  constructor() {
    super("A meeting action already has this suggestion title");
    this.name = "MeetingSuggestionAlreadyRegisteredError";
  }
}

type MeetingSuggestionContext = {
  workspaceId: string;
  meetingId: string;
  opportunityId?: string | null;
  contactId?: string | null;
  ownerId?: string | null;
  actorUserId?: string | null;
  riskLevel?: RiskLevel;
};

function meetingFallbackSuggestionData(context: MeetingSuggestionContext, suggestion: string): Prisma.ActionItemUncheckedCreateInput {
  return {
    workspaceId: context.workspaceId,
    meetingId: context.meetingId,
    opportunityId: context.opportunityId,
    contactId: context.contactId,
    ownerId: context.ownerId,
    createdByUserId: context.actorUserId,
    contentAuthorship: context.actorUserId ? ActorType.AI : undefined,
    actionType: ActionType.CREATE_TASK,
    title: meetingSuggestionTitle(suggestion),
    description: suggestion,
    aiReason: "会议记忆链路已识别出明确下一步动作，建议先作为任务进入工作流。",
    sourceType: SourceType.SYSTEM_INFERENCE,
    sourceId: context.meetingId,
    riskLevel: context.riskLevel ?? RiskLevel.MEDIUM,
    executionMode: ActionExecutionMode.SUGGEST_ONLY,
    requiresApproval: false,
    status: ActionStatus.SUGGESTED,
    executionStatus: "suggested",
    policyName: "会议记忆建议",
    policySnapshot: JSON.stringify({ source: "meeting_memory_pipeline" }),
    statusReason: "由会议记忆处理链生成，等待人工确认。",
  };
}

export function findMeetingAction(tx: Prisma.TransactionClient, workspaceId: string, meetingId: string) {
  return tx.actionItem.findFirst({ where: { workspaceId, meetingId }, select: { id: true } });
}

export async function createMeetingFallbackSuggestions(
  tx: Prisma.TransactionClient, context: MeetingSuggestionContext, suggestions: readonly string[],
) {
  // The caller holds the meeting row lock and has checked for existing actions.
  const created = [];
  for (const suggestion of suggestions.slice(0, 3)) {
    created.push(await tx.actionItem.create({ data: meetingFallbackSuggestionData(context, suggestion) }));
  }
  return created;
}

export async function registerAutomaticMeetingSuggestions(context: MeetingSuggestionContext, suggestions: readonly string[]) {
  if (!suggestions.length) return [];
  return runWithWriteConflictRetry(() => db.$transaction(async tx => {
    if (!await lockMeetingActionItems(tx, context.workspaceId, context.meetingId)) throw new Error("Meeting is no longer available");
    if (await findMeetingAction(tx, context.workspaceId, context.meetingId)) return [];
    return createMeetingFallbackSuggestions(tx, context, suggestions);
  }, { isolationLevel: "Serializable" }));
}
