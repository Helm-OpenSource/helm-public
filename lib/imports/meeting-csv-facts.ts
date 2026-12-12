import "server-only";

import { createHash } from "node:crypto";
import { ActorType, SourceType, type Prisma } from "@prisma/client";
import { z } from "zod";
import { writeAuditLog } from "@/lib/audit";
import { extractMeetingFactDrafts } from "@/lib/memory/fact-extraction.service";
import { meetingFactLinkLimit, meetingFactLinkVersion, meetingLinkableFactStatuses } from "@/lib/memory/meeting-fact-links";
import { memoryFactData } from "@/lib/memory/memory-fact.service";
import { type DueDateHint } from "@/lib/memory/shared";
import { buildMemoryFactWritePlan } from "@/lib/memory/write-dedupe";

const sourceRevision = z.string().regex(/^[a-f0-9]{64}$/);
const factCounts = z.object({
  created: z.number().int().nonnegative(), duplicates: z.number().int().nonnegative(), conflicts: z.number().int().nonnegative(),
}).strict();

const phase = z.discriminatedUnion("memoryStage", [
  z.object({ memoryStage: z.literal("pending"), sourceRevision }).strict(),
  z.object({ memoryStage: z.literal("facts_failed"), sourceRevision }).strict(),
  z.object({ memoryStage: z.literal("source_changed"), sourceRevision }).strict(),
  z.object({ memoryStage: z.literal("facts_ready"), sourceRevision, facts: factCounts }).strict(),
]);
export type MeetingCsvFactPhase = z.infer<typeof phase>;

export function readMeetingCsvFactPhase(value: string | null): MeetingCsvFactPhase | null {
  try {
    const parsed = phase.safeParse(JSON.parse(value ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export async function readMeetingCsvFactSource(tx: Prisma.TransactionClient, workspaceId: string, meetingId: string) {
  const meeting = await tx.meeting.findFirst({
    where: { id: meetingId, workspaceId },
    select: {
      id: true, title: true, startsAt: true, companyId: true, opportunityId: true, ownerId: true,
      company: { select: { workspaceId: true, name: true } },
      opportunity: { select: { workspaceId: true, title: true, type: true, stage: true, riskLevel: true, nextAction: true } },
      contacts: { orderBy: { id: "asc" }, select: { id: true, name: true, workspaceId: true, archivedAt: true, mergedIntoId: true } },
      note: {
        select: {
          id: true, workspaceId: true, updatedAt: true, relationshipSummary: true, previousConclusion: true,
          meetingGoal: true, recommendedQuestions: true, riskAlerts: true, summary: true, keyDecisions: true,
          confirmations: true, liveTranscript: true,
        },
      },
    },
  });
  if (!meeting?.note || meeting.note.workspaceId !== workspaceId ||
      (meeting.companyId && meeting.company?.workspaceId !== workspaceId) ||
      (meeting.opportunityId && meeting.opportunity?.workspaceId !== workspaceId) ||
      meeting.contacts.some(contact => contact.workspaceId !== workspaceId || contact.archivedAt || contact.mergedIntoId)) return null;

  const { id, title, startsAt, companyId, opportunityId, ownerId, company, opportunity, contacts, note } = meeting;
  const revision = createHash("sha256").update(JSON.stringify([
    id, title, startsAt, companyId, opportunityId, contacts.map(({ id, name }) => [id, name]),
    note.id, note.updatedAt, note.relationshipSummary, note.previousConclusion, note.meetingGoal,
    note.recommendedQuestions, note.riskAlerts, note.summary, note.keyDecisions, note.confirmations, note.liveTranscript,
  ])).digest("hex");
  return { revision, meeting: { id, title, startsAt, companyId, opportunityId, ownerId, company, opportunity, contacts, note } };
}

export async function stageMeetingCsvFacts(
  tx: Prisma.TransactionClient,
  source: NonNullable<Awaited<ReturnType<typeof readMeetingCsvFactSource>>>,
  actor: { workspaceId: string; userId: string; name: string },
  importItemId: string,
  overdueHints: readonly DueDateHint[],
) {
  const { workspaceId, userId, name } = actor;
  const drafts = extractMeetingFactDrafts({
    workspaceId, actorUserId: userId, actorName: name, actorType: ActorType.USER,
    sourcePage: "/imports", meeting: source.meeting,
  }, overdueHints).map(draft => ({ ...draft, title: Array.from(draft.title).slice(0, 191).join("") }));
  const originalFacts = await tx.memoryFact.findMany({
    where: { workspaceId, sourceType: SourceType.MEETING_NOTE, sourceId: source.meeting.id },
    select: {
      id: true, workspaceId: true, objectType: true, objectId: true, factType: true, title: true, content: true,
      normalizedValue: true, sourceType: true, sourceId: true, status: true, createdAt: true, updatedAt: true,
    },
  });
  const { createDrafts, duplicateSuppressions, conflictCandidates } = buildMemoryFactWritePlan({ drafts, existingFacts: originalFacts });
  const createdFacts = [];
  for (const draft of createDrafts) {
    createdFacts.push(await tx.memoryFact.create({
      data: memoryFactData(draft), select: { id: true, status: true, updatedAt: true },
    }));
  }
  // Stability belongs to the relationship selection and does not change the earlier fact deduplication plan.
  const orderedExisting = [...originalFacts].sort((left, right) =>
    left.createdAt.getTime() - right.createdAt.getTime() || left.id.localeCompare(right.id, "en-US"));
  const sourceFacts = [...orderedExisting, ...createdFacts].filter(fact => meetingLinkableFactStatuses.includes(fact.status))
    .slice(0, meetingFactLinkLimit + 1).map(meetingFactLinkVersion);

  const counts = { created: createDrafts.length, duplicates: duplicateSuppressions.length, conflicts: conflictCandidates.length };
  await writeAuditLog({
    workspaceId, userId, actor: name, actorType: ActorType.USER, actionType: "MEETING_CSV_FACTS_STAGED", targetType: "ImportItem",
    targetId: importItemId, summary: "Imported meeting facts staged", payload: counts, sourcePage: "/imports",
  }, { client: tx });
  await tx.eventLog.create({
    data: { workspaceId, userId, eventName: "meeting_csv_facts_staged", eventCategory: "memory", targetType: "ImportItem",
      targetId: importItemId, sourcePage: "/imports", metadata: JSON.stringify(counts) },
  });
  return { counts, sourceFacts };
}
