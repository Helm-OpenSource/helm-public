import { type ObjectType } from "@prisma/client";

export type MeetingDistillationSubject = { objectType: ObjectType; objectId: string };
export const meetingDistillationSubjectLimit = 8;

export function selectMeetingDistillationSubjects(facts: readonly { objectType: ObjectType; objectId: string | null }[]) {
  const subjects = new Map<string, MeetingDistillationSubject>();
  for (const { objectType, objectId } of facts) {
    if (!objectId) continue;
    const key = `${objectType}:${objectId}`;
    if (!subjects.has(key)) subjects.set(key, { objectType, objectId });
    if (subjects.size === meetingDistillationSubjectLimit) break;
  }
  return [...subjects.values()];
}
