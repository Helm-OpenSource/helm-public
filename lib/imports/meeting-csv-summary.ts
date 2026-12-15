import "server-only";

import { ActorType, type Prisma } from "@prisma/client";
import { z } from "zod";
import { writeAuditLog } from "@/lib/audit";
import { type readMeetingCsvFactSource } from "@/lib/imports/meeting-csv-facts";
import { meetingMemorySummary } from "@/lib/memory/meeting-timeline";

export const meetingCsvSummaryItemType = "meeting_summary";

export function meetingCsvSummaryKey(jobId: string, rowNumber: number) {
  return { importJobId: jobId, externalType: meetingCsvSummaryItemType, externalId: String(rowNumber) };
}

const phase = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("pending") }).strict(),
  z.object({ stage: z.literal("failed") }).strict(),
  z.object({ stage: z.literal("source_changed") }).strict(),
  z.object({ stage: z.literal("summary_unproven") }).strict(),
  z.object({ stage: z.literal("ready"), disposition: z.enum(["written", "preserved"]) }).strict(),
]);
const receipt = z.object({ initialMeetingUpdatedAt: z.iso.datetime({ precision: 3 }).optional(), phase }).strict();
export type MeetingCsvSummaryReceipt = z.infer<typeof receipt>;

export function readMeetingCsvSummaryReceipt(value: string | null): MeetingCsvSummaryReceipt | null {
  try {
    const parsed = receipt.safeParse(JSON.parse(value ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export async function stageMeetingCsvSummary(
  tx: Prisma.TransactionClient,
  source: NonNullable<Awaited<ReturnType<typeof readMeetingCsvFactSource>>>,
  actor: { workspaceId: string; userId: string; name: string },
  importItemId: string,
  initialMeetingUpdatedAt?: string,
): Promise<MeetingCsvSummaryReceipt["phase"]> {
  const { workspaceId, userId, name } = actor;
  const { meeting } = source;
  const meetingKey = { workspaceId, id: meeting.id };
  let disposition: "written" | "preserved" = "preserved";
  if (initialMeetingUpdatedAt) {
    // The base row registers its initial version while the summary is still null.
    // A later null could be a deliberate clear, so it needs that original witness.
    const update = await tx.meeting.updateMany({
      where: { ...meetingKey, updatedAt: new Date(initialMeetingUpdatedAt), postMeetingSummary: null },
      data: { postMeetingSummary: meetingMemorySummary(meeting.note.summary ?? meeting.note.keyDecisions ?? meeting.note.confirmations) },
    });
    if (update.count === 1) disposition = "written";
  }
  if (disposition === "preserved") {
    const existing = await tx.meeting.findFirst({
      where: { ...meetingKey, postMeetingSummary: { not: null } }, select: { id: true },
    });
    if (!existing) return { stage: "summary_unproven" };
  }

  const outcome = { disposition };
  await writeAuditLog({
    workspaceId, userId, actor: name, actorType: ActorType.USER, actionType: "MEETING_CSV_SUMMARY_STAGED",
    targetType: "ImportItem", targetId: importItemId, summary: "Imported meeting summary staged", payload: outcome, sourcePage: "/imports",
  }, { client: tx });
  await tx.eventLog.create({
    data: { workspaceId, userId, eventName: "meeting_csv_summary_staged", eventCategory: "memory",
      targetType: "ImportItem", targetId: importItemId, sourcePage: "/imports", metadata: JSON.stringify(outcome) },
  });
  return { stage: "ready", ...outcome };
}
