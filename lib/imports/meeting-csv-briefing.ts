import "server-only";

import { ActorType, ObjectType, type Prisma } from "@prisma/client";
import { z } from "zod";
import { writeAuditLog } from "@/lib/audit";
import { mergeBriefingOutput, ruleBriefingOutput } from "@/lib/memory/briefing-content";
import { readBriefingUsageReceipt } from "@/lib/memory/briefing-usage.service";
import { loadBriefingResource, readBriefingInputs } from "@/lib/memory/briefing.service";
import { serializeIds } from "@/lib/memory/shared";
import { jsonStringify } from "@/lib/utils";

export const meetingCsvBriefingItemType = "meeting_briefing";
export const meetingCsvBriefingClock = "clock";

export function meetingCsvBriefingKey(jobId: string, rowNumber: number | typeof meetingCsvBriefingClock) {
  return { importJobId: jobId, externalType: meetingCsvBriefingItemType, externalId: String(rowNumber) };
}

const phase = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("failed") }).strict(),
  z.object({ stage: z.literal("source_changed") }).strict(),
  z.object({ stage: z.literal("link_unproven") }).strict(),
  z.object({ stage: z.literal("ready"), disposition: z.enum(["created", "preserved"]), snapshotId: z.string().min(1) }).strict(),
]);
export type MeetingCsvBriefingPhase = z.infer<typeof phase>;

export function readMeetingCsvBriefingPhase(value: string | null): MeetingCsvBriefingPhase | null {
  try {
    const parsed = phase.safeParse(JSON.parse(value ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

export function readMeetingCsvBriefingClock(value: string | null): Date | null {
  const parsed = z.iso.datetime({ precision: 3 }).safeParse(value);
  return parsed.success ? new Date(parsed.data) : null;
}

export async function stageMeetingCsvBriefing(
  tx: Prisma.TransactionClient, meetingId: string, referenceTime: Date,
  actor: { workspaceId: string; userId: string; name: string }, importItemId: string,
): Promise<MeetingCsvBriefingPhase> {
  const { workspaceId, userId, name } = actor;
  const meetingKey = { workspaceId, id: meetingId };
  const scope = { workspaceId, objectType: ObjectType.MEETING, objectId: meetingId, snapshotType: "pre_meeting_brief" };
  const { briefingSnapshotId } = await tx.meeting.findUniqueOrThrow({ where: meetingKey, select: { briefingSnapshotId: true } });
  const pointed = briefingSnapshotId && await tx.briefingSnapshot.findFirst({
    where: { ...scope, id: briefingSnapshotId },
  });
  if (briefingSnapshotId && !pointed) return { stage: "link_unproven" };
  const open = await tx.briefingSnapshot.findMany({
    where: { ...scope, expiresAt: null }, take: 2,
  });
  if (open.length > 1) return { stage: "link_unproven" };
  const existing = pointed && pointed.expiresAt === null ? pointed : open[0];
  if (existing) {
    try {
      await readBriefingUsageReceipt(tx, existing);
    } catch (error) {
      if (error instanceof Error && error.message === "briefing_usage_binding_invalid") return { stage: "link_unproven" };
      throw error;
    }
  }
  let snapshotId = existing?.id;
  if (!snapshotId) {
    const resource = await loadBriefingResource(workspaceId, ObjectType.MEETING, meetingId, tx);
    const { facts, commitments, blockers, fallbackPayload } = await readBriefingInputs(workspaceId, resource, { client: tx, now: referenceTime });
    const content = {
      ...mergeBriefingOutput(fallbackPayload, ruleBriefingOutput(fallbackPayload)),
      generationMode: "fallback",
    };
    const latest = await tx.briefingSnapshot.findFirst({
      where: scope, orderBy: [{ version: "desc" }, { id: "desc" }], select: { version: true },
    });
    const snapshot = await tx.briefingSnapshot.create({ data: {
      ...scope, content: jsonStringify(content), sourceFactIds: serializeIds(facts),
      sourceCommitmentIds: serializeIds(commitments), sourceBlockerIds: serializeIds(blockers),
      version: (latest?.version ?? 0) + 1,
    }, select: { id: true } });
    snapshotId = snapshot.id;
  }
  if (snapshotId !== briefingSnapshotId) {
    await tx.meeting.update({ where: meetingKey, data: { briefingSnapshotId: snapshotId } });
  }
  const disposition = existing ? "preserved" : "created";
  const outcome = { disposition, snapshotId };
  await writeAuditLog({
    workspaceId, userId, actor: name, actorType: ActorType.USER, actionType: "MEETING_CSV_BRIEFING_STAGED",
    targetType: "ImportItem", targetId: importItemId, summary: "Imported meeting briefing staged", payload: outcome, sourcePage: "/imports",
  }, { client: tx });
  await tx.eventLog.create({
    data: { workspaceId, userId, eventName: "meeting_csv_briefing_staged", eventCategory: "memory", targetType: "ImportItem",
      targetId: importItemId, sourcePage: "/imports", metadata: JSON.stringify({ disposition }) },
  });
  return { stage: "ready", disposition, snapshotId };
}
