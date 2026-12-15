import { ActorType, RecommendationFeedbackType, type Prisma } from "@prisma/client";
import { logEvent } from "@/lib/analytics";
import { db } from "@/lib/db";
import { jsonStringify } from "@/lib/utils";
import { DELTA_EVENTS, DELTA_FEEDBACK_EVENTS } from "./delta-event-types";

type DeltaActorContext = {
  workspaceId: string;
  actorId?: string | null;
  actorType?: ActorType | string | null;
  sourcePage?: string | null;
};

type CreateDeltaEventInput = DeltaActorContext & {
  eventType: string;
  objectType: string;
  objectId: string;
  sourceType?: string | null;
  sourceId?: string | null;
  payload?: unknown;
  importance?: number;
};

function asActorType(value?: ActorType | string | null) {
  if (!value) return "SYSTEM";
  return String(value);
}

function deltaData(input: CreateDeltaEventInput): Prisma.DeltaEventUncheckedCreateInput {
  return {
    workspaceId: input.workspaceId,
    actorType: asActorType(input.actorType),
    actorId: input.actorId ?? undefined,
    eventType: input.eventType,
    objectType: input.objectType,
    objectId: input.objectId,
    sourceType: input.sourceType ?? undefined,
    sourceId: input.sourceId ?? undefined,
    payload: input.payload ? jsonStringify(input.payload) : undefined,
    importance: input.importance ?? 50,
  };
}

export async function createDeltaEvent(input: CreateDeltaEventInput, client?: Prisma.TransactionClient) {
  const created = await (client ?? db).deltaEvent.create({ data: deltaData(input) });

  // Callers composing a durable transaction already record their primary audit.
  // The separate best-effort analytics client must stay outside that transaction.
  if (client) return created;
  await logEvent({
    workspaceId: input.workspaceId,
    userId: input.actorId ?? undefined,
    eventName: "delta_event_created",
    eventCategory: "evolution",
    targetType: "DeltaEvent",
    targetId: created.id,
    metadata: {
      eventType: created.eventType,
      objectType: created.objectType,
      objectId: created.objectId,
      sourceType: created.sourceType,
      sourceId: created.sourceId,
      importance: created.importance,
    },
    sourcePage: input.sourcePage ?? undefined,
  });

  return created;
}

export async function recordRecommendationFeedbackDelta(input: DeltaActorContext & {
  recommendationId: string;
  recommendationObjectType: string;
  recommendationObjectId: string;
  actionType: string;
  feedbackType: RecommendationFeedbackType;
  edited?: boolean;
  resultNote?: string | null;
  sourceId?: string | null;
  policyResult?: string | null;
}) {
  return createDeltaEvent({
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    actorType: input.actorType,
    sourcePage: input.sourcePage,
    eventType: DELTA_FEEDBACK_EVENTS[input.feedbackType],
    objectType: input.recommendationObjectType,
    objectId: input.recommendationObjectId,
    sourceType: "RecommendationFeedback",
    sourceId: input.sourceId ?? input.recommendationId,
    importance: input.feedbackType === RecommendationFeedbackType.REJECTED ? 78 : input.feedbackType === RecommendationFeedbackType.EDITED_AND_APPROVED ? 72 : 64,
    payload: {
      recommendationId: input.recommendationId,
      actionType: input.actionType,
      feedbackType: input.feedbackType,
      edited: Boolean(input.edited),
      resultNote: input.resultNote ?? null,
      policyResult: input.policyResult ?? null,
    },
  });
}

export async function recordOpportunityStageChangedDelta(input: DeltaActorContext & {
  opportunityId: string;
  fromStage?: string | null;
  toStage: string;
  lossReason?: string | null;
}) {
  return createDeltaEvent({
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    actorType: input.actorType,
    sourcePage: input.sourcePage,
    eventType: DELTA_EVENTS.opportunityStageChanged,
    objectType: "Opportunity",
    objectId: input.opportunityId,
    sourceType: "Opportunity",
    sourceId: input.opportunityId,
    importance: 66,
    payload: {
      fromStage: input.fromStage ?? null,
      toStage: input.toStage,
      lossReason: input.lossReason ?? null,
    },
  });
}

export async function recordCommitmentDelta(input: DeltaActorContext & {
  commitmentId: string;
  relatedOpportunityId?: string | null;
  eventType: typeof DELTA_EVENTS.commitmentOverdue | typeof DELTA_EVENTS.commitmentFulfilled | typeof DELTA_EVENTS.commitmentStatusUpdated;
  previousStatus?: string | null;
  nextStatus: string;
  title: string;
}, client?: Prisma.TransactionClient, receiptOnly = false) {
  const data = {
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    actorType: input.actorType,
    sourcePage: input.sourcePage,
    eventType: input.eventType,
    objectType: "Commitment",
    objectId: input.commitmentId,
    sourceType: "Commitment",
    sourceId: input.commitmentId,
    importance: input.eventType === DELTA_EVENTS.commitmentOverdue ? 74 : 58,
    payload: {
      title: input.title,
      previousStatus: input.previousStatus ?? null,
      nextStatus: input.nextStatus,
      relatedOpportunityId: input.relatedOpportunityId ?? null,
    },
  };
  return client && receiptOnly
    ? client.deltaEvent.create({ data: deltaData(data), select: { id: true } })
    : createDeltaEvent(data, client);
}

export async function recordBlockerDelta(input: DeltaActorContext & {
  blockerId: string;
  relatedOpportunityId?: string | null;
  eventType: typeof DELTA_EVENTS.blockerCreated | typeof DELTA_EVENTS.blockerResolved | typeof DELTA_EVENTS.blockerStatusUpdated;
  blockerType: string;
  title: string;
  severity?: number;
  resolutionNote?: string | null;
}, client?: Prisma.TransactionClient, receiptOnly = false) {
  const data = {
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    actorType: input.actorType,
    sourcePage: input.sourcePage,
    eventType: input.eventType,
    objectType: "Blocker",
    objectId: input.blockerId,
    sourceType: "Blocker",
    sourceId: input.blockerId,
    importance:
      input.eventType === DELTA_EVENTS.blockerCreated
        ? Math.max(60, input.severity ?? 60)
        : input.eventType === DELTA_EVENTS.blockerResolved
          ? 48
          : 44,
    payload: {
      title: input.title,
      blockerType: input.blockerType,
      severity: input.severity ?? null,
      resolutionNote: input.resolutionNote ?? null,
      relatedOpportunityId: input.relatedOpportunityId ?? null,
    },
  };
  return client && receiptOnly
    ? client.deltaEvent.create({ data: deltaData(data), select: { id: true } })
    : createDeltaEvent(data, client);
}

export async function recordMemoryCorrectionDelta(input: DeltaActorContext & {
  memoryFactId: string;
  correctionType: string;
  objectType: string;
  objectId: string;
  reason?: string | null;
}) {
  return createDeltaEvent({
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    actorType: input.actorType,
    sourcePage: input.sourcePage,
    eventType: DELTA_EVENTS.memoryCorrected,
    objectType: input.objectType,
    objectId: input.objectId,
    sourceType: "MemoryFact",
    sourceId: input.memoryFactId,
    importance: 54,
    payload: {
      memoryFactId: input.memoryFactId,
      correctionType: input.correctionType,
      reason: input.reason ?? null,
    },
  });
}

export async function recordPolicyChangedDelta(input: DeltaActorContext & {
  policyRuleId: string;
  actionType: string;
  before?: unknown;
  after?: unknown;
  policyName: string;
}) {
  return createDeltaEvent({
    workspaceId: input.workspaceId,
    actorId: input.actorId,
    actorType: input.actorType,
    sourcePage: input.sourcePage,
    eventType: DELTA_EVENTS.policyChanged,
    objectType: "PolicyRule",
    objectId: input.policyRuleId,
    sourceType: "PolicyRule",
    sourceId: input.policyRuleId,
    importance: 62,
    payload: {
      policyName: input.policyName,
      actionType: input.actionType,
      before: input.before ?? null,
      after: input.after ?? null,
    },
  });
}
