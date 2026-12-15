import { MemoryEntityType, MemoryType, type Prisma } from "@prisma/client";

export const meetingTimelineSource = "记忆生成链路";

type TimelineMeeting = {
  id: string;
  companyId: string | null;
  opportunityId: string | null;
  company: { name: string } | null;
  opportunity: { title: string } | null;
  contacts: readonly { id: string; name: string }[];
};

export function meetingMemorySummary(input?: string | null) {
  return input?.trim() || "会议已处理为结构化工作记忆。";
}

function timelineTitle(name: string, suffix: string) {
  return Array.from(name).slice(0, 191 - suffix.length).join("") + suffix;
}

export function meetingTimelineEntries(
  workspaceId: string, meeting: TimelineMeeting, summary: string,
): Prisma.MemoryEntryUncheckedCreateInput[] {
  const context = {
    workspaceId, meetingId: meeting.id, companyId: meeting.companyId ?? undefined, opportunityId: meeting.opportunityId ?? undefined,
    content: summary, source: meetingTimelineSource,
  };
  const contact = meeting.contacts[0];
  return [
    {
      ...context, entityType: MemoryEntityType.MEETING, memoryType: MemoryType.SUMMARY, title: "会议记忆已更新",
    },
    ...(contact ? [{
      ...context, contactId: contact.id, entityType: MemoryEntityType.CONTACT, memoryType: MemoryType.RELATIONSHIP,
      title: timelineTitle(contact.name, " 相关会议记忆已更新"),
    }] : []),
    ...(meeting.companyId ? [{
      ...context, entityType: MemoryEntityType.COMPANY, memoryType: MemoryType.SUMMARY,
      title: timelineTitle(meeting.company?.name ?? "公司", " 会议记忆已更新"),
    }] : []),
    ...(meeting.opportunityId ? [{
      ...context, entityType: MemoryEntityType.OPPORTUNITY, memoryType: MemoryType.NEXT_STEP,
      title: timelineTitle(meeting.opportunity?.title ?? "机会", " 会议记忆已更新"),
    }] : []),
  ];
}
