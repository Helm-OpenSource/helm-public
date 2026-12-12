import "server-only";

import { ActorType, MemoryEntityType, MemoryType, type Prisma } from "@prisma/client";
import { z } from "zod";
import { writeAuditLog } from "@/lib/audit";
import { type readMeetingCsvFactSource } from "@/lib/imports/meeting-csv-facts";
import { meetingMemorySummary, meetingTimelineEntries, meetingTimelineSource } from "@/lib/memory/meeting-timeline";

export const meetingCsvTimelineItemType = "meeting_timeline";

const timelinePhase = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("failed") }).strict(),
  z.object({ stage: z.literal("source_changed") }).strict(),
  z.object({ stage: z.literal("contact_unproven") }).strict(),
  z.object({ stage: z.literal("ready"), created: z.number().int().nonnegative(), preserved: z.number().int().nonnegative() }).strict(),
]);
export type MeetingCsvTimelinePhase = z.infer<typeof timelinePhase>;

export function readMeetingCsvTimelinePhase(value: string | null): MeetingCsvTimelinePhase | null {
  try {
    const parsed = timelinePhase.safeParse(JSON.parse(value ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

type TimelineSlot = Pick<Prisma.MemoryEntryUncheckedCreateInput, "entityType" | "memoryType" | "contactId" | "companyId" | "opportunityId">;

function slotKey(entry: TimelineSlot) {
  return JSON.stringify([entry.entityType, entry.memoryType, entry.contactId, entry.companyId, entry.opportunityId]);
}

function isContactSlot(entry: TimelineSlot) {
  return entry.entityType === MemoryEntityType.CONTACT && entry.memoryType === MemoryType.RELATIONSHIP;
}

export async function stageMeetingCsvTimeline(
  tx: Prisma.TransactionClient,
  source: NonNullable<Awaited<ReturnType<typeof readMeetingCsvFactSource>>>,
  actor: { workspaceId: string; userId: string; name: string },
  importItemId: string,
) {
  const { workspaceId, userId, name } = actor;
  const { meeting } = source;
  const summary = meetingMemorySummary(meeting.note.summary ?? meeting.note.keyDecisions ?? meeting.note.confirmations);
  const projected = meetingTimelineEntries(workspaceId, meeting, summary);
  // A previous projection, including a correction or soft deletion, owns its slot.
  const prior = await tx.memoryEntry.findMany({
    where: { workspaceId, meetingId: meeting.id, source: meetingTimelineSource },
    select: { entityType: true, memoryType: true, contactId: true, companyId: true, opportunityId: true },
  });
  const previousContacts = prior.filter(isContactSlot);
  if (previousContacts.length) {
    const boundContacts = new Set(meeting.contacts.map(contact => contact.id));
    const selectedContacts = new Set(previousContacts.map(entry => entry.contactId));
    // The previous web projection had one contact slot, but its relationship query had no explicit order.
    if (selectedContacts.size !== 1 || previousContacts.some(entry =>
      !entry.contactId || !boundContacts.has(entry.contactId)
      || entry.companyId !== meeting.companyId || entry.opportunityId !== meeting.opportunityId)) {
      return { stage: "contact_unproven" } as const;
    }
  }
  const occupied = new Set(prior.map(slotKey));
  const missing = projected.filter(entry => !(previousContacts.length && isContactSlot(entry)) && !occupied.has(slotKey(entry)));
  for (const data of missing) await tx.memoryEntry.create({ data });
  const counts = { created: missing.length, preserved: projected.length - missing.length };
  await writeAuditLog({
    workspaceId, userId, actor: name, actorType: ActorType.USER, actionType: "MEETING_CSV_TIMELINE_STAGED",
    targetType: "ImportItem", targetId: importItemId, summary: "Imported meeting timeline staged", payload: counts, sourcePage: "/imports",
  }, { client: tx });
  await tx.eventLog.create({
    data: { workspaceId, userId, eventName: "meeting_csv_timeline_staged", eventCategory: "memory",
      targetType: "ImportItem", targetId: importItemId, sourcePage: "/imports", metadata: JSON.stringify(counts) },
  });
  return { stage: "ready", ...counts } as const;
}
