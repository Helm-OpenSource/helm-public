import { MemoryRelationType, MemoryStatus, SourceType, type MemoryFact, type Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { runWithWriteConflictRetry } from "@/lib/db/conflict-aware-write";
import { lockWorkspaceMeeting } from "@/lib/memory/meeting-write-lock";

export const meetingFactLinkLimit = 5;
const meetingLinkableFactStatuses: MemoryStatus[] = [MemoryStatus.ACTIVE, MemoryStatus.OBSERVED];

export type MeetingFactLinkVersion = { id: string; updatedAt: string };

export function meetingFactLinkVersion(fact: { id: string; updatedAt: Date }): MeetingFactLinkVersion {
  return { id: fact.id, updatedAt: fact.updatedAt.toISOString() };
}

export function selectMeetingFactLinkVersions(facts: readonly Pick<MemoryFact, "id" | "createdAt" | "updatedAt" | "status">[]) {
  // Choose the same root and direction regardless of how either writer fetched the facts.
  return facts.filter(fact => meetingLinkableFactStatuses.includes(fact.status))
    .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime() || left.id.localeCompare(right.id, "en-US"))
    .slice(0, meetingFactLinkLimit + 1)
    .map(meetingFactLinkVersion);
}

export async function meetingFactLinkVersionsMatch(
  tx: Prisma.TransactionClient, workspaceId: string, meetingId: string, facts: readonly MeetingFactLinkVersion[],
) {
  const current = await tx.memoryFact.findMany({
    where: {
      workspaceId, sourceId: meetingId, sourceType: SourceType.MEETING_NOTE,
      id: { in: facts.map(fact => fact.id) }, status: { in: meetingLinkableFactStatuses },
    },
    select: { id: true, updatedAt: true },
  });
  const expected = new Map(facts.map(fact => [fact.id, fact.updatedAt]));
  return current.length === facts.length && current.every(fact => expected.get(fact.id) === fact.updatedAt.toISOString());
}

export async function createMissingMeetingFactLinks(
  tx: Prisma.TransactionClient, workspaceId: string, [toFactId, ...fromFactIds]: readonly string[],
) {
  if (!toFactId || !fromFactIds.length) return { created: 0, preserved: 0 };
  // Both meeting writers hold the meeting lock. The table permits historical duplicate tuples.
  const scope = { workspaceId, toFactId, relationType: MemoryRelationType.DERIVED_FROM };
  const existing = new Set((await tx.memoryLink.findMany({
    where: { ...scope, fromFactId: { in: fromFactIds } }, select: { fromFactId: true },
  })).map(link => link.fromFactId));
  const missing = fromFactIds.filter(fromFactId => !existing.has(fromFactId));
  if (missing.length) {
    await tx.memoryLink.createMany({ data: missing.map(fromFactId => ({ ...scope, fromFactId, weight: 60 })) });
  }
  return { created: missing.length, preserved: fromFactIds.length - missing.length };
}

export async function registerOrdinaryMeetingFactLink(input: {
  workspaceId: string; meetingId: string; fromFact: MeetingFactLinkVersion; toFact: MeetingFactLinkVersion;
}) {
  const { workspaceId, meetingId, fromFact, toFact } = input;
  await runWithWriteConflictRetry(() => db.$transaction(async tx => {
    if (!await lockWorkspaceMeeting(tx, workspaceId, meetingId)) return;
    if (!await meetingFactLinkVersionsMatch(tx, workspaceId, meetingId, [toFact, fromFact])) return;
    await createMissingMeetingFactLinks(tx, workspaceId, [toFact.id, fromFact.id]);
  }, { isolationLevel: "Serializable" }));
}
