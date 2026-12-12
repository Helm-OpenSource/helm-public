import "server-only";

import { ActorType, type Prisma } from "@prisma/client";
import { z } from "zod";
import { writeAuditLog } from "@/lib/audit";
import { type readMeetingCsvFactSource } from "@/lib/imports/meeting-csv-facts";
import { olderMeetingInteraction, olderMeetingProgress } from "@/lib/memory/meeting-activity-dates";

export const meetingCsvActivityItemType = "meeting_activity";

const disposition = z.enum(["advanced", "preserved", "unlinked"]);
const phase = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("failed") }).strict(),
  z.object({ stage: z.literal("source_changed") }).strict(),
  z.object({
    stage: z.literal("ready"), company: disposition, opportunity: disposition,
    contacts: z.object({ advanced: z.number().int().nonnegative(), preserved: z.number().int().nonnegative() }).strict(),
  }).strict(),
]);
export type MeetingCsvActivityPhase = z.infer<typeof phase>;

export function readMeetingCsvActivityPhase(value: string | null): MeetingCsvActivityPhase | null {
  try {
    const parsed = phase.safeParse(JSON.parse(value ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export async function stageMeetingCsvActivity(
  tx: Prisma.TransactionClient,
  source: NonNullable<Awaited<ReturnType<typeof readMeetingCsvFactSource>>>,
  actor: { workspaceId: string; userId: string; name: string },
  importItemId: string,
): Promise<MeetingCsvActivityPhase> {
  const { workspaceId, userId, name } = actor;
  const { companyId, opportunityId, contacts, startsAt } = source.meeting;
  const company = companyId ? await tx.company.updateMany({
    where: { workspaceId, id: companyId, ...olderMeetingInteraction(startsAt) },
    data: { lastInteractionAt: startsAt },
  }) : null;
  const contactUpdates = contacts.length ? await tx.contact.updateMany({
    where: {
      workspaceId, id: { in: contacts.map(contact => contact.id) },
      archivedAt: null, mergedIntoId: null, ...olderMeetingInteraction(startsAt),
    },
    data: { lastInteractionAt: startsAt },
  }) : { count: 0 };
  const opportunity = opportunityId ? await tx.opportunity.updateMany({
    where: { workspaceId, id: opportunityId, ...olderMeetingProgress(startsAt) },
    data: { lastProgressAt: startsAt },
  }) : null;

  const outcome = {
    company: updateDisposition(company),
    contacts: { advanced: contactUpdates.count, preserved: contacts.length - contactUpdates.count },
    opportunity: updateDisposition(opportunity),
  };
  await writeAuditLog({
    workspaceId, userId, actor: name, actorType: ActorType.USER, actionType: "MEETING_CSV_ACTIVITY_STAGED",
    targetType: "ImportItem", targetId: importItemId, summary: "Imported meeting activity dates staged", payload: outcome, sourcePage: "/imports",
  }, { client: tx });
  await tx.eventLog.create({
    data: { workspaceId, userId, eventName: "meeting_csv_activity_staged", eventCategory: "memory",
      targetType: "ImportItem", targetId: importItemId, sourcePage: "/imports", metadata: JSON.stringify(outcome) },
  });
  return { stage: "ready", ...outcome };
}

function updateDisposition(update: { count: number } | null): z.infer<typeof disposition> {
  if (!update) return "unlinked";
  return update.count === 1 ? "advanced" : "preserved";
}
