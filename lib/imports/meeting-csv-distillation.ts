import "server-only";

import { ActorType, ObjectType, SourceType, type Prisma } from "@prisma/client";
import { z } from "zod";
import { writeAuditLog } from "@/lib/audit";
import { meetingCsvFactLinksKey, readMeetingCsvFactLinksReceipt } from "@/lib/imports/meeting-csv-fact-links";
import { type readMeetingCsvFactSource } from "@/lib/imports/meeting-csv-facts";
import { persistReviewRequiredDistillationCandidates } from "@/lib/memory/distillation-candidate-store";
import { meetingDistillationSubjectLimit, selectMeetingDistillationSubjects, type MeetingDistillationSubject } from "@/lib/memory/meeting-distillation-subjects";
import { meetingFactLinkLimit, selectMeetingFactLinkVersions } from "@/lib/memory/meeting-fact-links";

export const meetingCsvDistillationItemType = "meeting_distillation";

export function meetingCsvDistillationKey(jobId: string, rowNumber: number) {
  return { importJobId: jobId, externalType: meetingCsvDistillationItemType, externalId: String(rowNumber) };
}

const count = z.number().int().nonnegative();
const counts = z.object({ candidates: count, created: count, updated: count, omitted: count, reviewed: count });
const progress = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending") }).strict(),
  z.object({ state: z.literal("failed") }).strict(),
  counts.extend({ state: z.literal("ready") }).strict(),
]);
const subject = z.object({ objectType: z.enum(ObjectType), objectId: z.string().min(1), progress }).strict();
const receipt = z.object({
  subjects: z.array(subject).max(meetingDistillationSubjectLimit)
    .refine(subjects => new Set(subjects.map(({ objectType, objectId }) => `${objectType}:${objectId}`)).size === subjects.length),
  started: z.literal(true).optional(),
  stopReason: z.enum(["scope_unproven", "source_changed"]).optional(),
}).strict();
export type MeetingCsvDistillationReceipt = z.infer<typeof receipt>;
type FactSource = NonNullable<Awaited<ReturnType<typeof readMeetingCsvFactSource>>>;

export function meetingCsvDistillationReceipt(subjects: readonly MeetingDistillationSubject[] | null): MeetingCsvDistillationReceipt {
  if (!subjects) return { subjects: [], stopReason: "scope_unproven" };
  return { subjects: subjects.map(subject => ({ ...subject, progress: { state: "pending" } })) };
}

export function readMeetingCsvDistillationReceipt(value: string | null): MeetingCsvDistillationReceipt | null {
  try {
    const parsed = receipt.safeParse(JSON.parse(value ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export function projectMeetingCsvDistillation(receipt: MeetingCsvDistillationReceipt) {
  const ready = receipt.subjects.flatMap(subject => subject.progress.state === "ready" ? [subject.progress] : []);
  const aggregate = ready.reduce((total, progress) => ({
    candidates: total.candidates + progress.candidates,
    created: total.created + progress.created,
    updated: total.updated + progress.updated,
    omitted: total.omitted + progress.omitted,
    reviewed: total.reviewed + progress.reviewed,
  }), { candidates: 0, created: 0, updated: 0, omitted: 0, reviewed: 0 });
  const failed = receipt.subjects.filter(subject => subject.progress.state === "failed").length;
  const stage = receipt.stopReason ?? (failed ? "failed" : ready.length === receipt.subjects.length ? "ready" : "in_progress");
  return {
    stage, objects: receipt.subjects.length, processed: ready.length, failed, ...aggregate,
    ...(stage === "scope_unproven" && { nextAction: "review_meeting_distillation_scope" as const }),
  };
}

function isLinkedSubject(source: FactSource, { objectType, objectId }: MeetingDistillationSubject) {
  const { meeting } = source;
  switch (objectType) {
    case "MEETING": return objectId === meeting.id;
    case "COMPANY": return objectId === meeting.companyId;
    case "OPPORTUNITY": return objectId === meeting.opportunityId;
    case "CONTACT": return meeting.contacts.some(contact => contact.id === objectId);
    default: return false;
  }
}

export function selectMeetingCsvDistillationSubjects(
  source: FactSource,
  facts: readonly { objectType: ObjectType; objectId: string | null; id: string; createdAt: Date }[],
) {
  const ordered = [...facts].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id, "en-US"));
  const subjects = selectMeetingDistillationSubjects(ordered);
  return subjects.every(subject => isLinkedSubject(source, subject)) ? subjects : null;
}

export async function recoverMeetingCsvDistillationSubjects(
  tx: Prisma.TransactionClient, workspaceId: string, source: FactSource, jobId: string, rowNumber: number,
) {
  const linked = await tx.importItem.findFirst({
    where: { ...meetingCsvFactLinksKey(jobId, rowNumber), workspaceId }, select: { normalizedPayload: true },
  });
  const selected = linked && readMeetingCsvFactLinksReceipt(linked.normalizedPayload)?.sourceFacts;
  if (!selected || selected.length >= meetingFactLinkLimit + 1) return null;
  const facts = await tx.memoryFact.findMany({
    where: { workspaceId, sourceType: SourceType.MEETING_NOTE, sourceId: source.meeting.id },
    select: { id: true, objectType: true, objectId: true, status: true, updatedAt: true, createdAt: true },
    take: meetingFactLinkLimit + 1,
  });
  // A complete, unchanged fact-link witness bounds the historical object selection.
  const current = selectMeetingFactLinkVersions(facts);
  if (facts.length !== selected.length || current.length !== selected.length ||
      current.some((fact, index) => fact.id !== selected[index].id || fact.updatedAt !== selected[index].updatedAt)) return null;
  return selectMeetingCsvDistillationSubjects(source, facts);
}

export async function stageMeetingCsvDistillationSubject(
  tx: Prisma.TransactionClient, importItemId: string, index: number,
  actor: { workspaceId: string; userId: string; name: string }, subject: MeetingDistillationSubject,
): Promise<z.infer<typeof progress>> {
  const { workspaceId, userId, name } = actor;
  const synced = await persistReviewRequiredDistillationCandidates(tx, { workspaceId, objectId: subject.objectId, objectType: subject.objectType });
  if (!synced) return { state: "failed" };
  const outcome = {
    candidates: synced.candidateCount, created: synced.createdCount, updated: synced.updatedCount,
    omitted: synced.omittedCount, reviewed: synced.skippedReviewedCount,
  };
  const payload = { index, objectType: subject.objectType, ...outcome };
  await writeAuditLog({
    workspaceId, userId, actor: name, actorType: ActorType.USER, actionType: "MEETING_CSV_DISTILLATION_STAGED",
    targetType: "ImportItem", targetId: importItemId, summary: "Imported meeting distillation candidates staged for review",
    payload, sourcePage: "/imports",
  }, { client: tx });
  await tx.eventLog.create({ data: {
    workspaceId, userId, eventName: "meeting_csv_distillation_staged", eventCategory: "memory",
    targetType: "ImportItem", targetId: importItemId, sourcePage: "/imports", metadata: JSON.stringify(payload),
  } });
  return { state: "ready", ...outcome };
}
