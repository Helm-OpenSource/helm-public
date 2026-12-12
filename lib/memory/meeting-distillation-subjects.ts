import { type MemoryFact, type ObjectType } from "@prisma/client";

export type MeetingDistillationSubject = { objectType: ObjectType; objectId: string };
export type MeetingDistillationSourceFact = Pick<MemoryFact, "objectType" | "objectId" | "id" | "createdAt">;
export const meetingDistillationSubjectLimit = 8;

export function selectMeetingDistillationSubjects(facts: readonly MeetingDistillationSourceFact[]) {
  const ordered = [...facts].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id, "en-US"));
  const subjects = new Map<string, MeetingDistillationSubject>();
  for (const { objectType, objectId } of ordered) {
    if (!objectId) continue;
    const key = `${objectType}:${objectId}`;
    if (!subjects.has(key)) subjects.set(key, { objectType, objectId });
    if (subjects.size === meetingDistillationSubjectLimit) break;
  }
  return [...subjects.values()];
}
