import { ObjectType, type RecommendationFeedbackType } from "@prisma/client";

export const DELTA_EVENTS = {
  opportunityStageChanged: "opportunity_stage_changed",
  commitmentOverdue: "commitment_overdue",
  commitmentFulfilled: "commitment_fulfilled",
  commitmentStatusUpdated: "commitment_status_updated",
  blockerCreated: "blocker_created",
  blockerResolved: "blocker_resolved",
  blockerStatusUpdated: "blocker_status_updated",
  memoryCorrected: "memory_corrected",
  policyChanged: "policy_changed",
} as const;

export const DELTA_FEEDBACK_EVENTS = {
  APPROVED: "recommendation_approved",
  REJECTED: "recommendation_rejected",
  EDITED_AND_APPROVED: "recommendation_edited_and_approved",
  IGNORED: "recommendation_ignored",
  AUTO_EXECUTED: "action_auto_executed",
  FAILED: "recommendation_failed",
} as const satisfies Record<RecommendationFeedbackType, string>;

export const DELTA_OBJECT_ALIASES = {
  Opportunity: ObjectType.OPPORTUNITY,
  Commitment: "COMMITMENT",
  Blocker: "BLOCKER",
  PolicyRule: ObjectType.POLICY_RULE,
} as const;

export const DELTA_EVENT_TYPES = [...Object.values(DELTA_EVENTS), ...Object.values(DELTA_FEEDBACK_EVENTS)] as const;
export const DELTA_OBJECT_TYPES = [...Object.values(ObjectType), "COMMITMENT", "BLOCKER"] as const;
