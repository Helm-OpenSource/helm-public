import "server-only";

import { ActorType, OpportunityType, RiskLevel, type Prisma } from "@prisma/client";
import { z } from "zod";
import { generatePostMeetingActionSuggestions } from "@/lib/ai";
import { writeAuditLog } from "@/lib/audit";
import { generateMeetingActionTexts } from "@/lib/imports";
import {
  canRetainMeetingCsvOwner, type MeetingCsvCommitmentReceipt,
} from "@/lib/imports/meeting-csv-commitments";
import { type readMeetingCsvFactSource } from "@/lib/imports/meeting-csv-facts";
import { createMeetingFallbackSuggestions, findMeetingAction } from "@/lib/memory/meeting-suggestions";

export const meetingCsvSuggestionItemType = "meeting_suggestions";

export function meetingCsvSuggestionKey(jobId: string, rowNumber: number) {
  return { importJobId: jobId, externalType: meetingCsvSuggestionItemType, externalId: String(rowNumber) };
}

const phase = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("pending") }).strict(),
  z.object({ stage: z.literal("failed") }).strict(),
  z.object({ stage: z.literal("source_changed") }).strict(),
  z.object({ stage: z.literal("original_actions_missing") }).strict(),
  z.object({ stage: z.literal("context_unproven") }).strict(),
  z.object({ stage: z.literal("contact_unproven") }).strict(),
  z.object({ stage: z.literal("context_changed") }).strict(),
  z.object({ stage: z.literal("ready"), mode: z.literal("deterministic"), created: z.number().int().min(0).max(3),
    preservedExisting: z.boolean() }).strict(),
]);
const receipt = z.object({
  origin: z.object({
    originalActions: z.number().int().nonnegative(), opportunityType: z.enum(OpportunityType).nullable(),
    riskLevel: z.enum(RiskLevel), primaryContactId: z.string().min(1).nullable().optional(),
  }).strict().optional(),
  phase,
}).strict();
export type MeetingCsvSuggestionReceipt = z.infer<typeof receipt>;

export function readMeetingCsvSuggestionReceipt(value: string | null): MeetingCsvSuggestionReceipt | null {
  try {
    const parsed = receipt.safeParse(JSON.parse(value ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export async function stageMeetingCsvDeterministicSuggestions(
  tx: Prisma.TransactionClient,
  source: NonNullable<Awaited<ReturnType<typeof readMeetingCsvFactSource>>>,
  actor: { workspaceId: string; userId: string; name: string },
  importItemId: string,
  context: { origin?: MeetingCsvSuggestionReceipt["origin"]; commitment?: MeetingCsvCommitmentReceipt; prerequisitesReady: boolean },
): Promise<MeetingCsvSuggestionReceipt["phase"] | null> {
  const { workspaceId, userId, name } = actor;
  const { meeting } = source;
  const hasActions = Boolean(await findMeetingAction(tx, workspaceId, meeting.id));
  let created = 0;
  if (!hasActions) {
    if (!context.prerequisitesReady) return null;
    const { origin, commitment } = context;
    const originalActions = origin?.originalActions ?? generateMeetingActionTexts(
      meeting.note.summary ?? "", commitment?.confirmationsAuthored === false ? undefined : meeting.note.confirmations ?? undefined,
    ).length;
    if (originalActions) return { stage: "original_actions_missing" };

    const originalOwnerId = commitment?.ownerId;
    if (meeting.opportunityId && (!origin || originalOwnerId === undefined)) {
      return { stage: "context_unproven" };
    }
    const assignedOwner = originalOwnerId ?? null;
    const currentRisk = meeting.opportunity?.riskLevel ?? RiskLevel.MEDIUM;
    if (meeting.ownerId !== assignedOwner || !await canRetainMeetingCsvOwner(tx, workspaceId, assignedOwner)
        || (origin && (origin.opportunityType !== (meeting.opportunity?.type ?? null) || origin.riskLevel !== currentRisk))) {
      return { stage: "context_changed" };
    }
    const suggestions = [...new Set(generatePostMeetingActionSuggestions({ opportunity: meeting.opportunity, note: meeting.note }))];
    const primaryContactId = origin?.primaryContactId;
    const contactUnproven = primaryContactId === undefined ? meeting.contacts.length > 1
      : primaryContactId === null ? meeting.contacts.length > 0
        : !meeting.contacts.some(contact => contact.id === primaryContactId);
    if (suggestions.length && contactUnproven) return { stage: "contact_unproven" };
    const items = await createMeetingFallbackSuggestions(tx, {
      workspaceId, meetingId: meeting.id, opportunityId: meeting.opportunityId,
      contactId: primaryContactId ?? meeting.contacts[0]?.id,
      ownerId: assignedOwner ?? userId, actorUserId: userId, riskLevel: currentRisk,
    }, suggestions);
    created = items.length;
  }

  const outcome = { mode: "deterministic" as const, created, preservedExisting: hasActions };
  await writeAuditLog({
    workspaceId, userId, actor: name, actorType: ActorType.USER, actionType: "MEETING_CSV_SUGGESTIONS_REGISTERED",
    targetType: "ImportItem", targetId: importItemId, summary: "Imported meeting suggestions registered", payload: outcome, sourcePage: "/imports",
  }, { client: tx });
  await tx.eventLog.create({
    data: { workspaceId, userId, eventName: "meeting_csv_suggestions_registered", eventCategory: "memory",
      targetType: "ImportItem", targetId: importItemId, sourcePage: "/imports", metadata: JSON.stringify(outcome) },
  });
  return { stage: "ready", ...outcome };
}
