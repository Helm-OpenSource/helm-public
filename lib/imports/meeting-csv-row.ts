import "server-only";

import { addHours } from "date-fns";
import { ImportMatchStatus, type Prisma } from "@prisma/client";
import { createCsvCompany, generateMeetingActionTexts } from "@/lib/imports";
import {
  canRetainMeetingCsvOwner, meetingCsvCommitmentKey, meetingCsvFollowupPlaceholder, type MeetingCsvCommitmentReceipt,
} from "@/lib/imports/meeting-csv-commitments";
import { readMeetingCsvFactSource } from "@/lib/imports/meeting-csv-facts";
import { meetingCsvSuggestionKey, type MeetingCsvSuggestionReceipt } from "@/lib/imports/meeting-csv-suggestions";
import { meetingCsvSummaryKey, type MeetingCsvSummaryReceipt } from "@/lib/imports/meeting-csv-summary";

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

export function readMeetingCsvRow(mapped: Record<string, string>, startsAt: Date | null) {
  const { title, notes, actionItems, companyName, opportunityTitle, participantEmails } = mapped;
  if (!title) throw new InvalidMeetingCsvRow("missing_title");
  if (!startsAt) throw new InvalidMeetingCsvRow("invalid_date");
  if (!notes) throw new InvalidMeetingCsvRow("missing_notes");

  const actionTexts = generateMeetingActionTexts(notes, actionItems);
  // MeetingNote and the ActionItem title use the existing MySQL VARCHAR(191).
  const strings = [title, companyName, opportunityTitle, notes, actionItems, ...actionTexts];
  if (strings.some(value => Array.from(value).length > 191)) throw new InvalidMeetingCsvRow("value_too_long");
  const emails = [...new Set(participantEmails.split(/[,;|\n]/).map(value => value.trim().toLowerCase()).filter(Boolean))];
  return {
    title, notes, companyName, opportunityTitle, startsAt, endsAt: addHours(startsAt, 1), actionTexts, emails,
    confirmations: actionItems || meetingCsvFollowupPlaceholder,
    confirmationsAuthored: Boolean(actionItems),
    keyDecisions: notes.split(/[。！？]/).map(value => value.trim()).filter(Boolean).slice(0, 3).join("\n"),
  };
}

export async function createMeetingCsvRow(
  tx: Prisma.TransactionClient, workspaceId: string, mapped: Record<string, string>, startsAt: Date | null,
  importRow: { jobId: string; rowNumber: number },
) {
  const row = readMeetingCsvRow(mapped, startsAt);
  const opportunities = row.opportunityTitle ? await tx.opportunity.findMany({
    where: { workspaceId, title: row.opportunityTitle }, take: 2,
    select: { id: true, companyId: true, ownerId: true, riskLevel: true, type: true },
  }) : [];
  if (row.opportunityTitle && opportunities.length !== 1) throw new InvalidMeetingCsvRow("opportunity_unavailable");
  const opportunity = opportunities[0];

  const ownerId = opportunity?.ownerId ?? null;
  if (!await canRetainMeetingCsvOwner(tx, workspaceId, ownerId)) throw new InvalidMeetingCsvRow("owner_unavailable");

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
      startsAt: row.startsAt, endsAt: row.endsAt, status: "COMPLETED",
      contacts: { connect: contacts.map(({ id }) => ({ id })) },
    },
    select: { id: true, updatedAt: true },
  });
  await tx.meetingNote.create({
    data: {
      workspaceId, meetingId: meeting.id, noteKind: "SUMMARY", summary: row.notes, liveTranscript: row.notes,
      confirmations: row.confirmations, keyDecisions: row.keyDecisions,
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
  const factSource = await readMeetingCsvFactSource(tx, workspaceId, meeting.id);
  if (!factSource) throw new InvalidMeetingCsvRow("row_failed");
  const ownership: MeetingCsvCommitmentReceipt = { ownerId, confirmationsAuthored: row.confirmationsAuthored, phase: { stage: "pending" } };
  await tx.importItem.create({
    data: {
      ...meetingCsvCommitmentKey(importRow.jobId, importRow.rowNumber), workspaceId,
      matchStatus: ImportMatchStatus.SKIPPED, normalizedPayload: JSON.stringify(ownership),
    },
  });
  const suggestions: MeetingCsvSuggestionReceipt = {
    origin: {
      originalActions: row.actionTexts.length, opportunityType: opportunity?.type ?? null,
      riskLevel: opportunity?.riskLevel ?? "MEDIUM", primaryContactId: participants[0]?.id ?? null,
    },
    phase: { stage: "pending" },
  };
  await tx.importItem.create({
    data: {
      ...meetingCsvSuggestionKey(importRow.jobId, importRow.rowNumber), workspaceId,
      matchStatus: ImportMatchStatus.SKIPPED, normalizedPayload: JSON.stringify(suggestions),
    },
  });
  const summary: MeetingCsvSummaryReceipt = {
    initialMeetingUpdatedAt: meeting.updatedAt.toISOString(), phase: { stage: "pending" },
  };
  await tx.importItem.create({
    data: {
      ...meetingCsvSummaryKey(importRow.jobId, importRow.rowNumber), workspaceId,
      matchStatus: ImportMatchStatus.SKIPPED, normalizedPayload: JSON.stringify(summary),
    },
  });
  return {
    mappedObjectType: "meeting", mappedObjectId: meeting.id, matchStatus: ImportMatchStatus.CREATED,
    normalizedPayload: JSON.stringify({ memoryStage: "pending", sourceRevision: factSource.revision }), errorMessage: null,
    warningMessage: company ? (linkedCompany ? "company_linked" : "company_created") : null,
  };
}
