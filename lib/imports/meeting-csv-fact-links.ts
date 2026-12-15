import "server-only";

import { ActorType, type Prisma } from "@prisma/client";
import { z } from "zod";
import { writeAuditLog } from "@/lib/audit";
import { createMissingMeetingFactLinks, meetingFactLinkLimit, meetingFactLinkVersionsMatch, type MeetingFactLinkVersion } from "@/lib/memory/meeting-fact-links";

export const meetingCsvFactLinksItemType = "meeting_fact_links";

export function meetingCsvFactLinksKey(jobId: string, rowNumber: number) {
  return { importJobId: jobId, externalType: meetingCsvFactLinksItemType, externalId: String(rowNumber) };
}

const phase = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("pending") }).strict(),
  z.object({ stage: z.literal("failed") }).strict(),
  z.object({ stage: z.literal("source_changed") }).strict(),
  z.object({ stage: z.literal("facts_changed") }).strict(),
  z.object({ stage: z.literal("selection_unproven") }).strict(),
  z.object({ stage: z.literal("ready"), created: z.number().int().min(0).max(meetingFactLinkLimit), preserved: z.number().int().min(0).max(meetingFactLinkLimit) }).strict(),
]);
const sourceFacts = z.array(z.object({ id: z.string().min(1), updatedAt: z.iso.datetime({ precision: 3 }) }).strict()).max(meetingFactLinkLimit + 1)
  .refine(facts => new Set(facts.map(fact => fact.id)).size === facts.length);
const receipt = z.object({ sourceFacts: sourceFacts.optional(), phase }).strict();
export type MeetingCsvFactLinksReceipt = z.infer<typeof receipt>;

export function readMeetingCsvFactLinksReceipt(value: string | null): MeetingCsvFactLinksReceipt | null {
  try {
    const parsed = receipt.safeParse(JSON.parse(value ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export async function stageMeetingCsvFactLinks(
  tx: Prisma.TransactionClient,
  meetingId: string,
  actor: { workspaceId: string; userId: string; name: string },
  importItemId: string,
  selected?: readonly MeetingFactLinkVersion[],
): Promise<MeetingCsvFactLinksReceipt["phase"]> {
  const { workspaceId, userId, name } = actor;
  if (!selected) return { stage: "selection_unproven" };
  if (selected.length > 1 && !await meetingFactLinkVersionsMatch(tx, workspaceId, meetingId, selected)) {
    return { stage: "facts_changed" };
  }
  const counts = await createMissingMeetingFactLinks(tx, workspaceId, selected.map(fact => fact.id));
  await writeAuditLog({
    workspaceId, userId, actor: name, actorType: ActorType.USER, actionType: "MEETING_CSV_FACT_LINKS_STAGED",
    targetType: "ImportItem", targetId: importItemId, summary: "Imported meeting fact links staged", payload: counts, sourcePage: "/imports",
  }, { client: tx });
  await tx.eventLog.create({
    data: { workspaceId, userId, eventName: "meeting_csv_fact_links_staged", eventCategory: "memory",
      targetType: "ImportItem", targetId: importItemId, sourcePage: "/imports", metadata: JSON.stringify(counts) },
  });
  return { stage: "ready", ...counts };
}
