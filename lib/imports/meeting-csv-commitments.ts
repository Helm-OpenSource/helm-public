import "server-only";

import { ActorType, CommitmentStatus, SourceType, type Prisma } from "@prisma/client";
import { z } from "zod";
import { writeAuditLog } from "@/lib/audit";
import { externalScopeOf } from "@/lib/auth/external-member-scope";
import { recordCommitmentDelta } from "@/lib/evolution/delta-event.service";
import { type readMeetingCsvFactSource } from "@/lib/imports/meeting-csv-facts";
import { meetingCommitmentCandidates } from "@/lib/memory/commitment-extraction.service";
import { commitmentData } from "@/lib/memory/commitment.service";
import { dueDateForHint, dueDateHintKinds } from "@/lib/memory/shared";

export const meetingCsvCommitmentItemType = "meeting_commitments";
export const meetingCsvCommitmentCalendar = "calendar";
export const meetingCsvFollowupPlaceholder = "导入后请在会议页确认会后动作。";

export function meetingCsvCommitmentKey(jobId: string, row: number | typeof meetingCsvCommitmentCalendar) {
  return { importJobId: jobId, externalType: meetingCsvCommitmentItemType, externalId: String(row) };
}

const phase = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("pending") }).strict(),
  z.object({ stage: z.literal("failed") }).strict(),
  z.object({ stage: z.literal("source_changed") }).strict(),
  z.object({ stage: z.literal("owner_changed") }).strict(),
  z.object({ stage: z.literal("owner_unproven") }).strict(),
  z.object({ stage: z.literal("calendar_unproven") }).strict(),
  z.object({ stage: z.literal("confirmation_source_unproven") }).strict(),
  z.object({ stage: z.literal("ready"), created: z.number().int().nonnegative(), duplicates: z.number().int().nonnegative() }).strict(),
]);
const receipt = z.object({
  ownerId: z.string().min(1).nullable().optional(), confirmationsAuthored: z.boolean().optional(), phase,
}).strict();
export type MeetingCsvCommitmentReceipt = z.infer<typeof receipt>;

const instant = z.number().int().min(-8.64e15).max(8.64e15);
const calendar = z.object({
  referenceTime: instant.nullable(),
  deadlines: z.array(z.record(z.enum(dueDateHintKinds), instant).nullable()),
}).strict();
type MeetingCsvCommitmentCalendar = z.infer<typeof calendar>;

function read<T>(schema: z.ZodType<T>, value: string | null): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(value ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export function readMeetingCsvCommitmentReceipt(value: string | null) {
  return read(receipt, value);
}

export function readMeetingCsvCommitmentCalendar(value: string | null) {
  return read(calendar, value);
}

export function serializeMeetingCsvCommitmentCalendar(starts: (Date | null)[]) {
  return JSON.stringify({
    referenceTime: null,
    deadlines: starts.map(start => {
      if (!start) return null;
      const deadlines = dueDateHintKinds.map(hint => [hint, dueDateForHint(start, hint).getTime()] as const);
      return deadlines.some(([, time]) => !Number.isFinite(time)) ? null : Object.fromEntries(deadlines);
    }),
  });
}

export async function canRetainMeetingCsvOwner(tx: Prisma.TransactionClient, workspaceId: string, ownerId: string | null) {
  if (!ownerId) return true;
  const member = await tx.membership.findUnique({
    where: { workspaceId_userId: { workspaceId, userId: ownerId } }, select: { status: true, accessScope: true },
  });
  return member?.status === "ACTIVE" && externalScopeOf(member) === null;
}

export async function stageMeetingCsvCommitments(
  tx: Prisma.TransactionClient,
  source: NonNullable<Awaited<ReturnType<typeof readMeetingCsvFactSource>>>,
  actor: { workspaceId: string; userId: string; name: string },
  importItemId: string,
  context: {
    originalOwnerId?: string | null;
    confirmationsAuthored: boolean;
    deadlines: MeetingCsvCommitmentCalendar["deadlines"][number];
    referenceTime: number;
  },
) {
  const { workspaceId, userId, name } = actor;
  const attribution = { workspaceId, actorUserId: userId, actorName: name, actorType: ActorType.USER, sourcePage: "/imports" };
  const { note } = source.meeting;
  const authoredNote = { ...note, confirmations: context.confirmationsAuthored ? note.confirmations : null };
  const drafts = meetingCommitmentCandidates({ ...attribution, meeting: { ...source.meeting, note: authoredNote } });
  const existing = drafts.length ? await tx.commitment.findMany({
    where: { workspaceId, sourceType: SourceType.MEETING_NOTE, sourceId: source.meeting.id },
    select: { commitmentText: true },
  }) : [];
  const previous = new Set(existing.map(row => row.commitmentText));
  const missing = drafts.filter(draft => !previous.has(draft.commitmentText));
  const { originalOwnerId, deadlines, referenceTime } = context;
  if (missing.length) {
    // A legacy linked row cannot prove the owner it inherited. An unlinked import has no inherited owner.
    if (originalOwnerId === undefined && source.meeting.opportunityId) return { stage: "owner_unproven" } as const;
    const ownerId = originalOwnerId ?? null;
    if (source.meeting.ownerId !== ownerId || !await canRetainMeetingCsvOwner(tx, workspaceId, ownerId)) {
      return { stage: "owner_changed" } as const;
    }
    if (!deadlines && missing.some(draft => draft.dueHint)) return { stage: "calendar_unproven" } as const;
  }
  for (const { dueHint, ...draft } of missing) {
    const dueDate = dueHint && deadlines ? new Date(deadlines[dueHint]) : null;
    const commitment = await tx.commitment.create({ data: commitmentData({ ...draft, dueDate }, referenceTime) });
    await recordCommitmentDelta({
      workspaceId, actorId: userId, actorType: ActorType.USER, commitmentId: commitment.id,
      relatedOpportunityId: commitment.relatedOpportunityId, title: "Imported meeting commitment", nextStatus: commitment.status,
      eventType: commitment.status === CommitmentStatus.OVERDUE ? "commitment_overdue" : "commitment_status_updated",
    }, tx);
  }

  const counts = { created: missing.length, duplicates: drafts.length - missing.length };
  await writeAuditLog({
    workspaceId, userId, actor: name, actorType: ActorType.USER, actionType: "MEETING_CSV_COMMITMENTS_STAGED",
    targetType: "ImportItem", targetId: importItemId, summary: "Imported meeting commitments staged", payload: counts, sourcePage: "/imports",
  }, { client: tx });
  await tx.eventLog.create({
    data: { workspaceId, userId, eventName: "meeting_csv_commitments_staged", eventCategory: "memory",
      targetType: "ImportItem", targetId: importItemId, sourcePage: "/imports", metadata: JSON.stringify(counts) },
  });
  return { stage: "ready", ...counts } as const;
}
