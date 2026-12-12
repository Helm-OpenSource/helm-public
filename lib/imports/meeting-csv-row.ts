import "server-only";

import { addHours } from "date-fns";
import { ImportMatchStatus, type Prisma } from "@prisma/client";
import { externalScopeOf } from "@/lib/auth/external-member-scope";
import { createCsvCompany, generateMeetingActionTexts, parseDateValue } from "@/lib/imports";

export const meetingCsvErrors = [
  "missing_title", "invalid_date", "missing_notes", "value_too_long", "owner_unavailable", "contact_unavailable",
  "company_ambiguous", "company_unavailable", "opportunity_unavailable", "association_conflict", "row_failed",
] as const;
export type MeetingCsvIssue = typeof meetingCsvErrors[number];

export class InvalidMeetingCsvRow extends Error {
  constructor(readonly code: MeetingCsvIssue) { super(code); }
}

// The meeting, note and basic memory have committed. The separate memory
// pipeline has external and non-transactional steps and has not started.
export const meetingCsvMemoryPending = '{"memoryStage":"pending"}';

export function readMeetingCsvRow(mapped: Record<string, string>) {
  const { title, date, notes, actionItems, companyName, opportunityTitle, participantEmails } = mapped;
  if (!title) throw new InvalidMeetingCsvRow("missing_title");
  const startsAt = parseDateValue(date);
  if (!startsAt) throw new InvalidMeetingCsvRow("invalid_date");
  if (!notes) throw new InvalidMeetingCsvRow("missing_notes");

  const actionTexts = generateMeetingActionTexts(notes, actionItems);
  // MeetingNote and the ActionItem title use the existing MySQL VARCHAR(191).
  const strings = [title, companyName, opportunityTitle, notes, actionItems, ...actionTexts];
  if (strings.some(value => Array.from(value).length > 191)) throw new InvalidMeetingCsvRow("value_too_long");
  const emails = [...new Set(participantEmails.split(/[,;|\n]/).map(value => value.trim().toLowerCase()).filter(Boolean))];
  return { title, notes, actionItems, companyName, opportunityTitle, startsAt, actionTexts, emails };
}

export async function createMeetingCsvRow(
  tx: Prisma.TransactionClient, workspaceId: string, mapped: Record<string, string>,
) {
  const row = readMeetingCsvRow(mapped);
  const opportunities = row.opportunityTitle ? await tx.opportunity.findMany({
    where: { workspaceId, title: row.opportunityTitle }, take: 2,
    select: { id: true, companyId: true, ownerId: true, riskLevel: true },
  }) : [];
  if (row.opportunityTitle && opportunities.length !== 1) throw new InvalidMeetingCsvRow("opportunity_unavailable");
  const opportunity = opportunities[0];

  const ownerId = opportunity?.ownerId ?? null;
  if (ownerId) {
    const owner = await tx.membership.findUnique({
      where: { workspaceId_userId: { workspaceId, userId: ownerId } },
      select: { status: true, accessScope: true },
    });
    if (owner?.status !== "ACTIVE" || externalScopeOf(owner) !== null) throw new InvalidMeetingCsvRow("owner_unavailable");
  }

  const contacts = row.emails.length ? await tx.contact.findMany({
    where: { workspaceId, email: { in: row.emails } },
    select: { id: true, email: true, archivedAt: true, mergedIntoId: true },
  }) : [];
  const byEmail = new Map(contacts.map(contact => [contact.email?.toLowerCase(), contact]));
  const participants = row.emails.map(email => byEmail.get(email));
  if (contacts.length !== row.emails.length || participants.some(contact => !contact || contact.archivedAt || contact.mergedIntoId)) {
    throw new InvalidMeetingCsvRow("contact_unavailable");
  }

  const companies = row.companyName ? await tx.company.findMany({
    where: { workspaceId, name: row.companyName }, select: { id: true }, take: 2,
  }) : [];
  if (companies.length > 1) throw new InvalidMeetingCsvRow("company_ambiguous");
  const namedCompany = companies[0];
  if (row.companyName && opportunity?.companyId && namedCompany?.id !== opportunity.companyId) {
    throw new InvalidMeetingCsvRow("association_conflict");
  }
  const linkedCompany = namedCompany ?? (opportunity?.companyId ? await tx.company.findFirst({
    where: { workspaceId, id: opportunity.companyId }, select: { id: true },
  }) : null);
  if (opportunity?.companyId && !linkedCompany) throw new InvalidMeetingCsvRow("company_unavailable");
  const company = linkedCompany ?? (row.companyName ? await createCsvCompany(tx, workspaceId, row.companyName) : null);
  const companyId = company?.id ?? null;
  const opportunityId = opportunity?.id ?? null;
  const meeting = await tx.meeting.create({
    data: {
      workspaceId, companyId, opportunityId, ownerId, title: row.title, agenda: "由 CSV 会议纪要导入生成",
      startsAt: row.startsAt, endsAt: addHours(row.startsAt, 1), status: "COMPLETED",
      contacts: { connect: contacts.map(({ id }) => ({ id })) },
    },
    select: { id: true },
  });
  await tx.meetingNote.create({
    data: {
      workspaceId, meetingId: meeting.id, noteKind: "SUMMARY", summary: row.notes, liveTranscript: row.notes,
      confirmations: row.actionItems || "导入后请在会议页确认会后动作。",
      keyDecisions: row.notes.split(/[。！？]/).map(value => value.trim()).filter(Boolean).slice(0, 3).join("\n"),
    },
  });
  if (row.actionTexts.length) {
    await tx.actionItem.createMany({
      data: row.actionTexts.map(text => ({
        workspaceId, meetingId: meeting.id, opportunityId, contactId: participants[0]?.id, ownerId,
        actionType: "CREATE_TASK", title: text, description: text, aiReason: "从导入的会议纪要中提取出的后续动作。",
        sourceType: "CSV_IMPORT", sourceId: meeting.id, riskLevel: opportunity?.riskLevel ?? "MEDIUM",
        executionMode: "SUGGEST_ONLY", requiresApproval: false, status: "SUGGESTED", executionStatus: "suggested",
        policyName: "导入建议", policySnapshot: '{"source":"import"}', statusReason: "由导入会议纪要生成，等待人工确认。",
      })),
    });
  }
  await tx.memoryEntry.create({
    data: {
      workspaceId, meetingId: meeting.id, companyId, opportunityId, entityType: "MEETING", memoryType: "SUMMARY",
      title: "会议纪要已导入", content: row.notes, source: "CSV 导入",
    },
  });
  return {
    mappedObjectType: "meeting", mappedObjectId: meeting.id, matchStatus: ImportMatchStatus.CREATED,
    normalizedPayload: meetingCsvMemoryPending, errorMessage: null,
    warningMessage: company ? (linkedCompany ? "company_linked" : "company_created") : null,
  };
}
