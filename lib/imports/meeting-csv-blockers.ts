import "server-only";

import { ActorType, SourceType, type Prisma } from "@prisma/client";
import { z } from "zod";
import { writeAuditLog } from "@/lib/audit";
import { recordBlockerDelta } from "@/lib/evolution/delta-event.service";
import { type readMeetingCsvFactSource } from "@/lib/imports/meeting-csv-facts";
import { extractMeetingBlockerDrafts } from "@/lib/memory/blocker-extraction.service";
import { blockerData, blockerMemoryFactInput } from "@/lib/memory/blocker.service";
import { memoryFactData } from "@/lib/memory/memory-fact.service";

export const meetingCsvBlockerItemType = "meeting_blockers";

const blockerPhase = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("failed") }).strict(),
  z.object({ stage: z.literal("source_changed") }).strict(),
  z.object({ stage: z.literal("ready"), created: z.number().int().nonnegative(), duplicates: z.number().int().nonnegative() }).strict(),
]);
export type MeetingCsvBlockerPhase = z.infer<typeof blockerPhase>;

export function readMeetingCsvBlockerPhase(value: string | null): MeetingCsvBlockerPhase | null {
  try {
    const parsed = blockerPhase.safeParse(JSON.parse(value ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export async function stageMeetingCsvBlockers(
  tx: Prisma.TransactionClient,
  source: NonNullable<Awaited<ReturnType<typeof readMeetingCsvFactSource>>>,
  actor: { workspaceId: string; userId: string; name: string },
  importItemId: string,
) {
  const { workspaceId, userId, name } = actor;
  const attribution = { workspaceId, actorUserId: userId, actorName: name, actorType: ActorType.USER, sourcePage: "/imports" };
  const drafts = extractMeetingBlockerDrafts({ ...attribution, meeting: source.meeting });
  const existing = await tx.blocker.findMany({
    where: { workspaceId, sourceType: SourceType.MEETING_NOTE, sourceId: source.meeting.id },
    select: { blockerText: true },
  });
  const previous = new Set(existing.map(row => row.blockerText));
  const missing = drafts.filter(draft => !previous.has(draft.blockerText));
  for (const draft of missing) {
    const blocker = await tx.blocker.create({ data: blockerData(draft) });
    const fact = blockerMemoryFactInput(attribution, blocker);
    if (fact) await tx.memoryFact.create({ data: memoryFactData(fact) });
    await recordBlockerDelta({
      workspaceId, actorId: userId, actorType: ActorType.USER, blockerId: blocker.id,
      relatedOpportunityId: blocker.relatedOpportunityId, eventType: "blocker_created",
      blockerType: blocker.blockerType, severity: blocker.severity, title: "Imported meeting blocker",
    }, tx);
  }

  const counts = { created: missing.length, duplicates: drafts.length - missing.length };
  await writeAuditLog({
    workspaceId, userId, actor: name, actorType: ActorType.USER, actionType: "MEETING_CSV_BLOCKERS_STAGED",
    targetType: "ImportItem", targetId: importItemId, summary: "Imported meeting blockers staged", payload: counts, sourcePage: "/imports",
  }, { client: tx });
  await tx.eventLog.create({
    data: { workspaceId, userId, eventName: "meeting_csv_blockers_staged", eventCategory: "memory",
      targetType: "ImportItem", targetId: importItemId, sourcePage: "/imports", metadata: JSON.stringify(counts) },
  });
  return counts;
}
